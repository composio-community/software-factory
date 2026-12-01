import { z } from "zod";
import type { AgentHarness } from "../harness/types.js";
import { FactoryStore } from "../storage/factory-store.js";
import type { EvalCase, EvalSuite, ProblemSource, RepoProfile } from "../types.js";
import {
  getGitHubSlug,
  resolveProblemSource,
  type FetchJson,
} from "./issue-source.js";
import { findSpecGaps } from "./spec-gap.js";
import {
  applyPatch,
  createTimeTravelSandbox,
  git,
  isBuildManifestPath,
  splitCodeAndTestPatch,
} from "../utils/git.js";
import {
  checkStatus,
  installDependencies,
  runCheck,
  tail,
  type CheckStatus,
} from "../utils/snapshot.js";

const PROBLEM_SYNTH_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    title: { type: "string" },
    problem_statement: { type: "string" },
  },
  required: ["title", "problem_statement"],
};

const ProblemSynthOutputSchema = z.object({
  title: z.string(),
  problem_statement: z.string(),
});

export interface MineOptions {
  repoPath: string;
  profile: RepoProfile;
  harness?: AgentHarness;
  model?: string;
  maxCases?: number;
  scanLimit?: number;
  verifyRepro?: boolean;
  /** Keep only cases whose task text is the real GitHub issue the PR closed. */
  issuesOnly?: boolean;
  /**
   * Have the model write the issue text from the hidden test diff instead of using real text.
   * Off by default: that text spells out the tests' expected outputs, which inflates scores.
   */
  synthesizeIssues?: boolean;
  /**
   * Keep cases whose held-back tests depend on a new name the task text never mentions.
   * Off by default: no fix can pass those, so they only add noise.
   */
  allowUnderspecified?: boolean;
  /** Test seam for the GitHub API. */
  fetchJson?: FetchJson;
  onLog?: (msg: string) => void;
}

interface RawCommitCandidate {
  sha: string;
  parentSha: string;
  subject: string;
  body: string;
}

async function listCommitCandidates(
  repoPath: string,
  scanLimit: number
): Promise<RawCommitCandidate[]> {
  // Inspect non-merge commits (single parent) so parentSha -> sha is a clean atomic diff
  const res = await git(
    [
      "log",
      "--no-merges",
      `-n`,
      String(scanLimit),
      "--pretty=format:%H%x1f%P%x1f%s%x1f%b%x1e",
    ],
    repoPath
  );
  if (res.exitCode !== 0) return [];

  const candidates: RawCommitCandidate[] = [];
  for (const record of res.stdout.split("\x1e")) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const [sha, parents, subject, body = ""] = trimmed.split("\x1f");
    const parentSha = (parents ?? "").trim().split(/\s+/)[0];
    if (!sha || !parentSha || !subject) continue;
    candidates.push({
      sha: sha.trim(),
      parentSha,
      subject: subject.trim(),
      body: body.trim(),
    });
  }
  return candidates;
}

function buildSynthesizeIssuePrompt(
  subject: string,
  body: string,
  testPatch: string,
  codeFiles: string[]
): string {
  return `You are creating a realistic open-source GitHub issue for a Time-Travel Benchmark.
Given a historical commit message and the test diff that verified the fix, write a clear, realistic bug report or feature request describing the OBSERVABLE problem or expected behavior.

CRITICAL ANTI-LEAK RULES:
- Describe WHAT is broken or missing and the expected behavior / API contract.
- Do NOT reveal the internal implementation details, exact line changes, or copy code from the solution.
- Mention relevant public module/function names if a real user reporting the issue would know them.

Commit subject: ${subject}
Commit body: ${body || "(none)"}
Affected areas (for context only, do not leak exact private internals): ${codeFiles.join(", ")}

Test diff (shows expected behavior):
\`\`\`diff
${testPatch.slice(0, 4000)}
\`\`\`

Return ONLY valid JSON with \`title\` and \`problem_statement\`.`;
}

/** Why a candidate commit was not turned into a case. Counted and saved with the suite. */
export type RejectReason =
  | "no_code_and_test_change"
  | "too_large"
  | "no_linked_issue"
  | "underspecified"
  | "install_failed"
  | "baseline_tests_fail"
  | "test_patch_conflict"
  | "tests_already_pass"
  | "fix_patch_conflict"
  | "fix_fails_tests"
  | "timeout";

const REJECT_LABELS: Record<RejectReason, string> = {
  no_code_and_test_change: "did not change both code and tests",
  too_large: "too large (over 10 code files or a 30KB patch)",
  no_linked_issue: "no linked GitHub issue",
  underspecified: "tests need a new name the task text never mentions",
  install_failed: "dependencies would not install at that commit",
  baseline_tests_fail: "the repo's own tests did not pass before the change",
  test_patch_conflict: "held-back tests did not apply to the parent commit",
  tests_already_pass: "held-back tests already pass without the fix",
  fix_patch_conflict: "the real fix did not apply cleanly",
  fix_fails_tests: "the real fix does not pass the tests in this environment",
  timeout: "a test command timed out",
};

interface ValidationResult {
  ok: boolean;
  reason?: RejectReason;
  detail?: string;
  oracleCmds: string[];
}

/**
 * Proves a candidate is a fair, runnable case in three steps, all in one fresh install:
 *   1. the parent commit's own tests pass,
 *   2. adding the held-back tests makes a grading command fail,
 *   3. adding the maintainers' real fix makes every grading command pass.
 * A commit that fails any step is rejected, so "the tests fail" can never mean
 * "the dependencies are missing" or "the suite was already broken".
 */
async function validateCandidate(params: {
  repoPath: string;
  profile: RepoProfile;
  parentSha: string;
  codeFiles: string[];
  codePatch: string;
  testPatch: string;
}): Promise<ValidationResult> {
  const { profile } = params;
  const reject = (reason: RejectReason, detail?: string): ValidationResult => ({
    ok: false,
    reason,
    detail,
    oracleCmds: [],
  });

  const checkCmds = [profile.test_cmd, profile.typecheck_cmd].filter(
    (cmd, idx, all): cmd is string => Boolean(cmd) && all.indexOf(cmd) === idx
  );

  const { sandboxDir, cleanup } = await createTimeTravelSandbox(
    params.repoPath,
    params.parentSha
  );
  try {
    const installRes = await installDependencies(profile, sandboxDir);
    if (installRes && installRes.exitCode !== 0) {
      return reject("install_failed", tail(installRes, 300));
    }

    const baseline = await runCheck(profile.test_cmd, sandboxDir);
    if (checkStatus(baseline) === "timeout") return reject("timeout");
    if (checkStatus(baseline) !== "pass") {
      return reject("baseline_tests_fail", tail(baseline, 300));
    }

    const testPatchRes = await applyPatch(sandboxDir, params.testPatch);
    if (testPatchRes.exitCode !== 0) return reject("test_patch_conflict");

    const withTests = new Map<string, CheckStatus>();
    for (const cmd of checkCmds) {
      const status = checkStatus(await runCheck(cmd, sandboxDir));
      if (status === "timeout") return reject("timeout");
      withTests.set(cmd, status);
    }
    if (![...withTests.values()].includes("fail")) return reject("tests_already_pass");

    const fixPatchRes = await applyPatch(sandboxDir, params.codePatch);
    if (fixPatchRes.exitCode !== 0) return reject("fix_patch_conflict");
    if (params.codeFiles.some(isBuildManifestPath)) {
      // The fix changed dependencies, so they have to be installed before it can pass
      const reinstall = await installDependencies(profile, sandboxDir);
      if (reinstall && reinstall.exitCode !== 0) {
        return reject("install_failed", tail(reinstall, 300));
      }
    }

    const withFix = new Map<string, CheckStatus>();
    for (const cmd of checkCmds) {
      const res = await runCheck(cmd, sandboxDir);
      const status = checkStatus(res);
      if (cmd === profile.test_cmd) {
        if (status === "timeout") return reject("timeout");
        if (status !== "pass") return reject("fix_fails_tests", tail(res, 300));
      }
      withFix.set(cmd, status);
    }

    // The grader runs the test command, plus any other check the fix turns from failing to passing
    const oracleCmds = checkCmds.filter(
      (cmd) =>
        withFix.get(cmd) === "pass" &&
        (cmd === profile.test_cmd || withTests.get(cmd) === "fail")
    );
    if (!oracleCmds.some((cmd) => withTests.get(cmd) === "fail")) {
      return reject("tests_already_pass");
    }
    return { ok: true, oracleCmds };
  } finally {
    await cleanup();
  }
}

export async function mineTimeTravelCases(options: MineOptions): Promise<EvalSuite> {
  const log = options.onLog ?? (() => {});
  const maxCases = options.maxCases ?? 5;
  // Commits that close a real issue are rarer, so look further back for them
  const scanLimit = options.scanLimit ?? (options.issuesOnly ? 400 : 80);
  const verifyRepro = options.verifyRepro ?? true;
  const synthesize = Boolean(options.synthesizeIssues && options.harness);
  const slug = synthesize ? null : await getGitHubSlug(options.repoPath);

  log(`Mining git history (last ${scanLimit} commits) for cases...`);
  if (!synthesize) {
    log(
      slug
        ? `  Task text: real GitHub issues and PR descriptions from ${slug}.`
        : `  Task text: commit messages (no GitHub remote found).`
    );
  }
  const candidates = await listCommitCandidates(options.repoPath, scanLimit);
  const cases: EvalCase[] = [];
  const rejected: Record<string, number> = {};
  let scanned = 0;
  const reject = (reason: RejectReason, sha?: string, detail?: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
    if (sha) {
      log(`    Skipped ${sha.slice(0, 8)}: ${REJECT_LABELS[reason]}${detail ? ` (${detail})` : ""}.`);
    }
  };

  for (const cand of candidates) {
    if (cases.length >= maxCases) break;
    scanned++;

    const split = await splitCodeAndTestPatch(
      options.repoPath,
      cand.parentSha,
      cand.sha
    );

    // Require BOTH code changes and test changes so we have an objective hidden test oracle!
    if (split.codeFiles.length === 0 || split.testFiles.length === 0) {
      reject("no_code_and_test_change");
      continue;
    }
    // Skip massive refactor commits (>10 code files or huge patches)
    if (split.codeFiles.length > 10 || split.codePatch.length > 30000) {
      reject("too_large");
      continue;
    }

    // Look up the real task text before the slow sandbox check so unusable commits are skipped cheaply
    let title = cand.subject;
    let problemStatement = [cand.subject, cand.body].filter(Boolean).join("\n\n");
    let problemSource: ProblemSource = "commit";
    let sourceUrl: string | null = null;
    let specGaps: string[] = [];

    if (!synthesize) {
      const resolved = await resolveProblemSource({
        slug,
        sha: cand.sha,
        subject: cand.subject,
        body: cand.body,
        fetchJson: options.fetchJson,
      });
      title = resolved.title;
      problemStatement = resolved.problem_statement;
      problemSource = resolved.source;
      sourceUrl = resolved.url;
      if (options.issuesOnly && problemSource !== "issue") {
        reject("no_linked_issue");
        continue;
      }

      specGaps = await findSpecGaps({
        repoPath: options.repoPath,
        parentSha: cand.parentSha,
        codePatch: split.codePatch,
        testPatch: split.testPatch,
        taskText: `${title}\n${problemStatement}`,
      });
      if (specGaps.length > 0 && !options.allowUnderspecified) {
        reject("underspecified", cand.sha, specGaps.slice(0, 4).join(", "));
        continue;
      }
    }

    let validated = false;
    let oracleCmds: string[] = [];
    if (verifyRepro) {
      log(
        `  Checking historical commit ${cand.sha.slice(0, 8)} ("${cand.subject.slice(0, 55)}")...`
      );
      const validation = await validateCandidate({
        repoPath: options.repoPath,
        profile: options.profile,
        parentSha: cand.parentSha,
        codeFiles: split.codeFiles,
        codePatch: split.codePatch,
        testPatch: split.testPatch,
      });
      if (!validation.ok) {
        reject(validation.reason ?? "fix_fails_tests", cand.sha);
        continue;
      }
      validated = true;
      oracleCmds = validation.oracleCmds;
      log(
        `    Valid case: parent passes, held-back tests fail without the fix and pass with it.`
      );
    }

    if (synthesize && options.harness) {
      const synthRes = await options.harness.run<unknown>({
        prompt: buildSynthesizeIssuePrompt(
          cand.subject,
          cand.body,
          split.testPatch,
          split.codeFiles
        ),
        cwd: options.repoPath,
        model: options.model ?? options.harness.defaultModel,
        policy: "readonly",
        jsonSchema: PROBLEM_SYNTH_SCHEMA,
        timeoutSeconds: 90,
      });
      if (synthRes.status === "SUCCESS" && synthRes.structuredOutput) {
        const parsed = ProblemSynthOutputSchema.safeParse(synthRes.structuredOutput);
        if (parsed.success) {
          title = parsed.data.title;
          problemStatement = parsed.data.problem_statement;
          problemSource = "synthesized";
        }
      }
    }

    cases.push({
      id: `tt-${cand.sha.slice(0, 8)}`,
      commit_sha: cand.sha,
      parent_sha: cand.parentSha,
      title,
      problem_statement: problemStatement,
      problem_source: problemSource,
      source_url: sourceUrl,
      touched_code_files: split.codeFiles,
      touched_test_files: split.testFiles,
      test_patch: split.testPatch,
      ground_truth_code_patch: split.codePatch,
      targeted_test_cmd: null,
      repro_verified: validated,
      baseline_verified: validated,
      gold_verified: validated,
      oracle_cmds: oracleCmds,
      spec_gaps: specGaps,
    });
  }

  const suite: EvalSuite = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    cases,
    mining_stats: { commits_scanned: scanned, rejected },
  };

  const store = new FactoryStore(options.repoPath);
  await store.saveEvals(suite);
  const bySource = cases.reduce<Record<string, number>>((acc, c) => {
    acc[c.problem_source] = (acc[c.problem_source] ?? 0) + 1;
    return acc;
  }, {});
  const sourceSummary = Object.entries(bySource)
    .map(([source, count]) => `${count} ${source}`)
    .join(", ");
  log(
    `Saved ${cases.length} case(s) to .factory/evals.json${sourceSummary ? ` (task text: ${sourceSummary})` : ""}.`
  );
  const rejectSummary = (Object.entries(rejected) as Array<[RejectReason, number]>)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${count} ${REJECT_LABELS[reason]}`)
    .join("; ");
  log(
    `  Looked at ${scanned} commit(s). Not used: ${rejectSummary || "none"}.`
  );
  if (cases.length < maxCases) {
    log(
      `  Found ${cases.length} of the ${maxCases} requested cases in the last ${scanLimit} commits. Raise --scan to look further back.`
    );
  }

  return suite;
}
