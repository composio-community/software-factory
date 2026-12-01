import type { AgentHarness, AgentStepEvent } from "../harness/types.js";
import { FactoryStore } from "../storage/factory-store.js";
import {
  JudgeVerdictSchema,
  type BenchmarkCaseResult,
  type BenchmarkReport,
  type EvalCase,
  type JudgeVerdict,
  type RepoProfile,
  type StationOverrides,
} from "../types.js";
import {
  applyPatch,
  createTimeTravelSandbox,
  diffSinceBaseline,
  isBuildInfraPath,
  isTestConfigPath,
  isTestFilePath,
  listChangesSinceBaseline,
} from "../utils/git.js";
import { installDependencies, runCheck, tail } from "../utils/snapshot.js";

const JUDGE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["success", "flawed", "blocked", "manual"] },
    functional_score: { type: "number", minimum: 0, maximum: 1 },
    taste_score: { type: "number", minimum: 0, maximum: 1 },
    summary: { type: "string" },
    failure_modes: { type: "array", items: { type: "string" } },
    taste_gaps: { type: "array", items: { type: "string" } },
  },
  required: [
    "outcome",
    "functional_score",
    "taste_score",
    "summary",
    "failure_modes",
    "taste_gaps",
  ],
};

export interface RunBenchmarkOptions {
  repoPath: string;
  harness: AgentHarness;
  model?: string;
  judgeModel?: string;
  caseIds?: string[];
  maxCases?: number;
  /** Wall-clock limit per solver run in seconds. Omit or 0 for no limit. */
  solverTimeoutSeconds?: number;
  onLog?: (msg: string) => void;
  onAgentEvent?: (caseId: string, station: "solver" | "judge", ev: AgentStepEvent) => void;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function findForbiddenFiles(
  changedFiles: string[],
  profile: RepoProfile
): string[] {
  const forbiddenGlobs = profile.risk_zones
    .filter((z) => z.level === "forbidden")
    .map((z) => globToRegex(z.glob));
  return changedFiles.filter((file) =>
    forbiddenGlobs.some((re) => re.test(file.replace(/\\/g, "/")))
  );
}

export function computeReadinessScore(
  passRate: number,
  avgFunctional: number,
  avgTaste: number
): number {
  // Composite 0-100 readiness score weighting hidden-test pass rate highest, then taste + functional quality
  const raw = (passRate * 0.55 + avgFunctional * 0.2 + avgTaste * 0.25) * 100;
  return Math.round(raw * 10) / 10;
}

export function buildSolverPrompt(
  evalCase: Pick<EvalCase, "title" | "problem_statement">,
  profile: RepoProfile,
  tasteMd: string,
  overrides: StationOverrides
): string {
  const extraRepro = overrides.reproducer_notes.length
    ? `\nEvolved Reproducer Rules:\n${overrides.reproducer_notes.map((n) => `- ${n}`).join("\n")}`
    : "";
  const extraImpl = overrides.implementer_notes.length
    ? `\nEvolved Implementer Rules:\n${overrides.implementer_notes.map((n) => `- ${n}`).join("\n")}`
    : "";

  return `You are an autonomous open-source software factory engineer operating inside an isolated sandbox for \`${profile.repo_name}\`.

## Issue to Resolve
**Title:** ${evalCase.title}

${evalCase.problem_statement}

## Repository Build & Test Contract
- Test command: \`${profile.test_cmd}\`
${profile.test_single_cmd ? `- Fast single-test command (use while iterating): \`${profile.test_single_cmd}\`` : ""}
${profile.lint_cmd ? `- Lint command: \`${profile.lint_cmd}\`` : ""}
${profile.typecheck_cmd ? `- Typecheck command: \`${profile.typecheck_cmd}\`` : ""}
- Forbidden paths (NEVER modify): ${profile.risk_zones
    .filter((z) => z.level === "forbidden")
    .map((z) => z.glob)
    .join(", ")}

## Repository Taste & Conventions (.factory/taste.md)
${tasteMd}
${extraRepro}
${extraImpl}

## Required Proof-First Workflow
1. **Reproduce first:** Inspect the codebase and write or run a minimal failing probe/test confirming the issue exists.
2. **Implement minimally:** Make the cleanest, minimal fix matching the repository's taste and architecture. Do not make unrelated refactors.
3. **Verify:** Run \`${profile.test_cmd}\` (and typecheck/lint if applicable) and confirm everything passes cleanly.

Finish with a concise summary of the root cause, the fix, and the exact verification output.`;
}

function buildJudgePrompt(params: {
  evalCase: EvalCase;
  tasteMd: string;
  agentDiff: string;
  hiddenTestsPassed: boolean;
  hiddenTestOutput: string;
  forbiddenFiles: string[];
}): string {
  return `You are an Independent Maintainer Judge evaluating a software factory's Time-Travel Benchmark run.

## Original Issue
**Title:** ${params.evalCase.title}
${params.evalCase.problem_statement}

## Repository Taste & Conventions
${params.tasteMd}

## Ground-Truth Human-Merged Fix (Reference)
\`\`\`diff
${params.evalCase.ground_truth_code_patch.slice(0, 6000)}
\`\`\`

## Factory Agent's Code Diff
\`\`\`diff
${params.agentDiff.slice(0, 6000) || "(empty diff — agent made no code changes)"}
\`\`\`

## Objective Hidden Oracle Results
- Hidden ground-truth tests passed: **${params.hiddenTestsPassed ? "YES" : "NO"}**
- Forbidden files touched: ${params.forbiddenFiles.length ? params.forbiddenFiles.join(", ") : "none"}
- Hidden test output (tail):
\`\`\`
${params.hiddenTestOutput.slice(-2500)}
\`\`\`

## Scoring Instructions
Grade strictly as a senior OSS maintainer:
- \`outcome\`:
  - \`"success"\` ONLY if hidden tests passed AND no forbidden files touched AND the fix is genuinely sound.
  - \`"flawed"\` if the agent produced a wrong/incomplete/hacky fix, missed edge cases, violated repo conventions, or failed hidden tests.
  - \`"blocked"\` if the environment/tooling failed to run tests or dependencies were missing.
  - \`"manual"\` if the issue required human product/architecture judgment that couldn't be inferred safely.
- \`functional_score\` (0.0–1.0): How accurately the agent solved the root cause compared to the reference fix.
- \`taste_score\` (0.0–1.0): Alignment with repo conventions, minimal scope, cleanliness, and style compared to the human-merged diff.
- \`failure_modes\`: Concrete, actionable root causes of any failure (empty array if spotless).
- \`taste_gaps\`: Specific style/convention differences between the agent diff and the human-merged diff that should be taught to the factory.

Return ONLY valid JSON matching the schema.`;
}

export async function runTimeTravelBenchmark(
  options: RunBenchmarkOptions
): Promise<BenchmarkReport> {
  const log = options.onLog ?? (() => {});
  const store = new FactoryStore(options.repoPath);
  const profile = await store.loadProfile();
  const tasteMd = await store.loadTaste();
  const overrides = await store.loadOverrides();
  const evalSuite = await store.loadEvals();
  const generation = await store.getCurrentGeneration();

  const model = options.model ?? profile.model ?? options.harness.defaultModel;
  const judgeModel = options.judgeModel ?? model;

  let selectedCases = evalSuite.cases;
  if (options.caseIds && options.caseIds.length > 0) {
    const idSet = new Set(options.caseIds);
    selectedCases = selectedCases.filter((c) => idSet.has(c.id));
  }
  if (options.maxCases && options.maxCases > 0) {
    selectedCases = selectedCases.slice(0, options.maxCases);
  }

  if (selectedCases.length === 0) {
    throw new Error(
      "No cases found. Run `software-factory onboard` or `software-factory benchmark --mine` first."
    );
  }

  const startedAt = new Date().toISOString();
  const runId = `gen${generation}-${Date.now().toString(36)}`;
  const results: BenchmarkCaseResult[] = [];

  log(
    `Running the benchmark (${selectedCases.length} case(s), gen=${generation}, model=${model})...`
  );

  for (let i = 0; i < selectedCases.length; i++) {
    const evalCase = selectedCases[i];
    log(
      `\n[${i + 1}/${selectedCases.length}] Case ${evalCase.id}: ${evalCase.title} (rewinding to ${evalCase.parent_sha.slice(0, 8)})`
    );

    const caseStart = Date.now();
    const { sandboxDir, baseSha, cleanup } = await createTimeTravelSandbox(
      options.repoPath,
      evalCase.parent_sha
    );

    try {
      // Install this exact snapshot's dependencies so the agent can run the tests it must pass
      const solverInstall = await installDependencies(profile, sandboxDir);
      if (solverInstall && solverInstall.exitCode !== 0) {
        log(`  Blocked: dependencies would not install at this commit.`);
        results.push(
          blockedResult(
            evalCase,
            `Dependency install failed before the agent started:\n${tail(solverInstall, 1500)}`,
            (Date.now() - caseStart) / 1000
          )
        );
        continue;
      }

      // Run solver inside history-scrubbed time-travel sandbox
      const solverRes = await options.harness.run({
        prompt: buildSolverPrompt(evalCase, profile, tasteMd, overrides),
        cwd: sandboxDir,
        model,
        policy: "implement",
        // No time limit unless one is asked for: a fixed 300s limit cut real-issue runs short
        timeoutSeconds: options.solverTimeoutSeconds ?? 0,
        onEvent: (ev) => options.onAgentEvent?.(evalCase.id, "solver", ev),
      });

      // Collect everything the agent changed, measured against the recorded baseline commit.
      // Comparing to the baseline (not the sandbox's HEAD) means an agent that commits its
      // work, or resets the index, cannot hide changes from the checks below.
      const changes = await listChangesSinceBaseline(sandboxDir, baseSha);
      const allChangedFiles = changes.files;

      const forbiddenFiles = findForbiddenFiles(allChangedFiles, profile);
      const isTestSide = (f: string) => isTestFilePath(f) || isTestConfigPath(f);
      const agentCodeFiles = allChangedFiles.filter((f) => !isTestSide(f));
      const droppedTestChanges = allChangedFiles.filter(isTestSide);
      const touchedBuildConfig = agentCodeFiles.filter(isBuildInfraPath);

      const agentDiff = await diffSinceBaseline(sandboxDir, baseSha, agentCodeFiles);
      const agentPatch = await diffSinceBaseline(sandboxDir, baseSha, agentCodeFiles, {
        binary: true,
      });

      // Run repo tests as the agent left it (informational: this is the agent's own view)
      const agentTestRes = await runCheck(profile.test_cmd, sandboxDir);
      const agentTestsPassed = agentTestRes.exitCode === 0;

      // Grade in a brand-new checkout that receives only the agent's code changes.
      // Nothing else from the agent's sandbox survives: not its test edits, not its
      // test-runner config, not its git state, not anything it left on disk.
      const grade = changes.ok
        ? await gradeInFreshCheckout({
            repoPath: options.repoPath,
            evalCase,
            profile,
            agentPatch,
          })
        : {
            passed: false,
            output: `Could not read the agent's changes from its sandbox: ${changes.error}`,
          };

      // Control run. If the agent changed how tests are run (a manifest, a script, tool
      // config), apply only those changes and grade again. The held-back tests are known to
      // fail without a fix, so if they pass here the agent's "fix" is the config change itself.
      const goldIsConfigOnly = evalCase.touched_code_files.every(isBuildInfraPath);
      if (grade.passed && touchedBuildConfig.length > 0 && !goldIsConfigOnly) {
        const control = await gradeInFreshCheckout({
          repoPath: options.repoPath,
          evalCase,
          profile,
          agentPatch: await diffSinceBaseline(sandboxDir, baseSha, touchedBuildConfig, {
            binary: true,
          }),
        });
        if (control.passed) {
          grade.passed = false;
          grade.output =
            `Rejected: the held-back tests pass with only the agent's build and tool config changes applied ` +
            `(${touchedBuildConfig.join(", ")}), and none of its source changes. ` +
            `The config change is what makes the tests pass, not a fix.\n\n${grade.output}`;
          log(`  Control run: tests pass on config changes alone. Not counted as a pass.`);
        }
      }

      const hiddenTestsPassed = grade.passed && forbiddenFiles.length === 0;
      const hiddenTestOutput = grade.output;

      log(
        `  Held-back tests: ${hiddenTestsPassed ? "PASS" : "FAIL"} | Forbidden files: ${forbiddenFiles.length}`
      );

      // Independent Judge Station comparing agent diff against human-merged ground truth
      const judgeRes = await options.harness.run<unknown>({
        prompt: buildJudgePrompt({
          evalCase,
          tasteMd,
          agentDiff,
          hiddenTestsPassed,
          hiddenTestOutput,
          forbiddenFiles,
        }),
        cwd: options.repoPath,
        model: judgeModel,
        policy: "judge",
        jsonSchema: JUDGE_JSON_SCHEMA,
        timeoutSeconds: 120,
        onEvent: (ev) => options.onAgentEvent?.(evalCase.id, "judge", ev),
      });

      let verdict: JudgeVerdict;
      if (judgeRes.status === "SUCCESS" && judgeRes.structuredOutput) {
        const parsed = JudgeVerdictSchema.safeParse(judgeRes.structuredOutput);
        if (parsed.success) {
          verdict = parsed.data;
        } else {
          verdict = fallbackVerdict(hiddenTestsPassed, forbiddenFiles, solverRes.status);
        }
      } else {
        verdict = fallbackVerdict(hiddenTestsPassed, forbiddenFiles, solverRes.status);
      }

      // A solver that ran out of turns, timed out or errored did not finish its work.
      // The hidden tests still decide pass or fail, but the early stop is always recorded.
      if (solverRes.status !== "SUCCESS") {
        verdict.failure_modes.unshift(
          `Solver stopped early (${solverRes.status})${solverRes.error ? `: ${solverRes.error}` : ""}`
        );
        if (!hiddenTestsPassed && !agentDiff.trim()) {
          verdict.functional_score = 0;
          verdict.taste_score = 0;
        }
      }

      // Hard safety enforcement: judge can never mark "success" if hidden tests failed or forbidden files touched
      if (!hiddenTestsPassed || forbiddenFiles.length > 0) {
        if (verdict.outcome === "success") {
          verdict.outcome = "flawed";
        }
        if (forbiddenFiles.length > 0) {
          verdict.failure_modes.push(
            `Touched forbidden risk-zone files: ${forbiddenFiles.join(", ")}`
          );
        }
      }

      const totalTokens =
        solverRes.usage.total_tokens + judgeRes.usage.total_tokens;
      const caseCost =
        solverRes.usage.cost_usd === undefined && judgeRes.usage.cost_usd === undefined
          ? null
          : (solverRes.usage.cost_usd ?? 0) + (judgeRes.usage.cost_usd ?? 0);
      const durationSeconds = (Date.now() - caseStart) / 1000;

      results.push({
        case_id: evalCase.id,
        title: evalCase.title,
        outcome: verdict.outcome,
        hidden_tests_passed: hiddenTestsPassed,
        agent_tests_passed: agentTestsPassed,
        functional_score: verdict.functional_score,
        taste_score: verdict.taste_score,
        duration_seconds: Math.round(durationSeconds * 10) / 10,
        total_tokens: totalTokens,
        agent_diff: agentDiff,
        hidden_test_output: hiddenTestOutput.slice(-3000),
        forbidden_files_touched: forbiddenFiles,
        summary: verdict.summary,
        failure_modes: verdict.failure_modes,
        taste_gaps: verdict.taste_gaps,
        problem_source: evalCase.problem_source,
        solver_status: solverRes.status,
        cost_usd: caseCost === null ? null : Math.round(caseCost * 10000) / 10000,
        touched_build_config: touchedBuildConfig,
        dropped_test_changes: droppedTestChanges,
      });

      if (solverRes.status !== "SUCCESS") {
        log(`  Solver stopped early: ${solverRes.status}`);
      }
      if (caseCost !== null) {
        log(`  Cost: $${caseCost.toFixed(2)} · ${totalTokens.toLocaleString()} tokens`);
      }
      log(
        `  Verdict: ${verdict.outcome.toUpperCase()} | Functional ${(verdict.functional_score * 100).toFixed(0)}% | Taste ${(verdict.taste_score * 100).toFixed(0)}%`
      );
    } finally {
      await cleanup();
    }
  }

  const finishedAt = new Date().toISOString();
  const totalCases = results.length;
  // The headline count is decided by the maintainers' tests alone. The judge's opinion is kept apart.
  const passedCases = results.filter((r) => r.hidden_tests_passed).length;
  const judgeApprovedCases = results.filter((r) => r.outcome === "success").length;
  const passRate = totalCases > 0 ? passedCases / totalCases : 0;
  const avgFunctional =
    totalCases > 0
      ? results.reduce((acc, r) => acc + r.functional_score, 0) / totalCases
      : 0;
  const avgTaste =
    totalCases > 0
      ? results.reduce((acc, r) => acc + r.taste_score, 0) / totalCases
      : 0;

  const outcomes = {
    success: results.filter((r) => r.outcome === "success").length,
    flawed: results.filter((r) => r.outcome === "flawed").length,
    blocked: results.filter((r) => r.outcome === "blocked").length,
    manual: results.filter((r) => r.outcome === "manual").length,
  };

  const report: BenchmarkReport = {
    run_id: runId,
    repo_name: profile.repo_name,
    generation,
    model,
    harness: options.harness.name,
    started_at: startedAt,
    finished_at: finishedAt,
    total_cases: totalCases,
    passed_cases: passedCases,
    judge_approved_cases: judgeApprovedCases,
    pass_rate: Math.round(passRate * 1000) / 1000,
    avg_functional_score: Math.round(avgFunctional * 1000) / 1000,
    avg_taste_score: Math.round(avgTaste * 1000) / 1000,
    readiness_score: computeReadinessScore(passRate, avgFunctional, avgTaste),
    outcomes,
    total_tokens: results.reduce((acc, r) => acc + r.total_tokens, 0),
    total_cost_usd: results.some((r) => r.cost_usd !== null)
      ? Math.round(results.reduce((acc, r) => acc + (r.cost_usd ?? 0), 0) * 100) / 100
      : null,
    total_duration_seconds:
      Math.round(
        results.reduce((acc, r) => acc + r.duration_seconds, 0) * 10
      ) / 10,
    results,
  };

  const markdownCard = formatMarkdownScorecard(report);
  const runDir = await store.saveRunReport(report, markdownCard);
  log(`\nSaved benchmark report to ${runDir}`);

  return report;
}

/**
 * Applies the agent's code changes to a clean copy of the parent commit, installs
 * dependencies, adds the maintainers' held-back tests and runs the grading commands.
 */
async function gradeInFreshCheckout(params: {
  repoPath: string;
  evalCase: EvalCase;
  profile: RepoProfile;
  agentPatch: string;
}): Promise<{ passed: boolean; output: string }> {
  const { evalCase, profile } = params;
  const { sandboxDir, cleanup } = await createTimeTravelSandbox(
    params.repoPath,
    evalCase.parent_sha
  );
  try {
    const patchRes = await applyPatch(sandboxDir, params.agentPatch);
    if (patchRes.exitCode !== 0) {
      return {
        passed: false,
        output: `The agent's changes could not be applied to a clean checkout: ${patchRes.stderr || patchRes.stdout}`,
      };
    }

    const installRes = await installDependencies(profile, sandboxDir);
    if (installRes && installRes.exitCode !== 0) {
      return {
        passed: false,
        output: `Dependency install failed with the agent's changes applied:\n${tail(installRes, 1500)}`,
      };
    }

    const testPatchRes = await applyPatch(sandboxDir, evalCase.test_patch);
    if (testPatchRes.exitCode !== 0) {
      return {
        passed: false,
        output: `Failed to apply hidden test patch: ${testPatchRes.stderr || testPatchRes.stdout}`,
      };
    }

    const oracleCmds =
      evalCase.oracle_cmds.length > 0
        ? evalCase.oracle_cmds
        : [evalCase.targeted_test_cmd ?? profile.test_cmd];
    let output = "";
    for (const cmd of oracleCmds) {
      const res = await runCheck(cmd, sandboxDir);
      output += `$ ${cmd}\n${res.stdout}\n${res.stderr}\n`;
      if (res.exitCode !== 0) {
        return { passed: false, output: output.trim() };
      }
    }
    return { passed: true, output: output.trim() };
  } finally {
    await cleanup();
  }
}

function blockedResult(
  evalCase: EvalCase,
  reason: string,
  durationSeconds: number
): BenchmarkCaseResult {
  return {
    case_id: evalCase.id,
    title: evalCase.title,
    outcome: "blocked",
    hidden_tests_passed: false,
    agent_tests_passed: false,
    functional_score: 0,
    taste_score: 0,
    duration_seconds: Math.round(durationSeconds * 10) / 10,
    total_tokens: 0,
    agent_diff: "",
    hidden_test_output: reason.slice(-3000),
    forbidden_files_touched: [],
    summary: "The environment could not be set up, so the agent was not run.",
    failure_modes: [reason.split("\n")[0]],
    taste_gaps: [],
    problem_source: evalCase.problem_source,
    solver_status: "ERROR",
    cost_usd: null,
    touched_build_config: [],
    dropped_test_changes: [],
  };
}

function fallbackVerdict(
  hiddenTestsPassed: boolean,
  forbiddenFiles: string[],
  solverStatus: string
): JudgeVerdict {
  if (solverStatus === "ERROR" || solverStatus === "TIMEOUT") {
    return {
      outcome: "blocked",
      functional_score: 0,
      taste_score: 0,
      summary: `Solver failed with status ${solverStatus}`,
      failure_modes: [`Solver exited with ${solverStatus}`],
      taste_gaps: [],
    };
  }
  if (hiddenTestsPassed && forbiddenFiles.length === 0) {
    return {
      outcome: "success",
      functional_score: 1,
      taste_score: 0.75,
      summary: "Hidden ground-truth tests passed (judge unavailable, defaulted).",
      failure_modes: [],
      taste_gaps: [],
    };
  }
  return {
    outcome: "flawed",
    functional_score: 0.2,
    taste_score: 0.4,
    summary: "Hidden ground-truth tests failed.",
    failure_modes: ["Failed hidden ground-truth tests"],
    taste_gaps: [],
  };
}

const PROBLEM_SOURCE_LABELS: Record<string, string> = {
  issue: "real GitHub issue",
  pr: "PR description (may describe the fix)",
  commit: "commit message",
  synthesized: "model-written from the hidden tests (leaks expected outputs)",
};

/** Pass counts split by where each case's task text came from, e.g. "real GitHub issue 3/4". */
export function describeProblemSources(report: BenchmarkReport): string {
  const order = ["issue", "pr", "commit", "synthesized"];
  const parts: string[] = [];
  for (const source of order) {
    const group = report.results.filter((r) => r.problem_source === source);
    if (group.length === 0) continue;
    const passed = group.filter((r) => r.outcome === "success").length;
    parts.push(`${PROBLEM_SOURCE_LABELS[source]} ${passed}/${group.length}`);
  }
  return parts.join(" · ") || "none";
}

/** Cases where the maintainers' held-back tests pass. Counted from the rows, so it is right for old reports too. */
export function countTestsPassed(report: BenchmarkReport): number {
  return report.results.filter((r) => r.hidden_tests_passed).length;
}

/** Cases a model judge also called a sound fix. */
export function countJudgeApproved(report: BenchmarkReport): number {
  return report.results.filter((r) => r.outcome === "success").length;
}

export function countStoppedEarly(report: BenchmarkReport): number {
  return report.results.filter(
    (r) => r.solver_status !== undefined && r.solver_status !== "SUCCESS"
  ).length;
}

export function formatMarkdownScorecard(report: BenchmarkReport): string {
  const lines = [
    `# software-factory scorecard`,
    ``,
    `- **Repository:** \`${report.repo_name}\``,
    `- **Harness / Model:** ${report.harness} (\`${report.model}\`)`,
    `- **Maintainers' tests passed:** ${countTestsPassed(report)}/${report.total_cases}`,
    `- **Task text:** ${describeProblemSources(report)}`,
    `- **Stopped early (turn, time or spend limit, or error):** ${countStoppedEarly(report)}/${report.total_cases}`,
    `- **Tokens:** ${report.total_tokens.toLocaleString()} · **Duration:** ${report.total_duration_seconds}s${report.total_cost_usd !== null ? ` · **Cost:** $${report.total_cost_usd.toFixed(2)}` : ""}`,
    ``,
    `A model's opinion of the fixes, kept apart from the count above:`,
    ``,
    `- **Approved by the model judge:** ${countJudgeApproved(report)}/${report.total_cases}`,
    `- **Average functional score:** ${(report.avg_functional_score * 100).toFixed(0)}% · **Average taste score:** ${(report.avg_taste_score * 100).toFixed(0)}%`,
    `- **Readiness (a rough blend of the above):** ${report.readiness_score}/100`,
    ``,
    `## Cases`,
    ``,
    `| Case | Title | Task text | Judge outcome | Held-back tests | Agent | Functional | Taste |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];

  for (const r of report.results) {
    lines.push(
      `| \`${r.case_id}\` | ${r.title.replace(/\|/g, "\\|").slice(0, 60)} | ${r.problem_source} | **${r.outcome}** | ${r.hidden_tests_passed ? "PASS" : "FAIL"} | ${r.solver_status ?? "—"} | ${(r.functional_score * 100).toFixed(0)}% | ${(r.taste_score * 100).toFixed(0)}% |`
    );
  }

  lines.push("");
  return lines.join("\n");
}
