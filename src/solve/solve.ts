import fs from "node:fs/promises";
import path from "node:path";
import { buildSolverPrompt, findForbiddenFiles } from "../benchmark/runner.js";
import { cleanBody, getGitHubSlug, type FetchJson } from "../benchmark/issue-source.js";
import type { AgentHarness, AgentStepEvent } from "../harness/types.js";
import { FactoryStore } from "../storage/factory-store.js";
import type { RepoProfile } from "../types.js";
import {
  createTimeTravelSandbox,
  diffSinceBaseline,
  git,
  isBuildInfraPath,
  isTestConfigPath,
  isTestFilePath,
  listChangesSinceBaseline,
} from "../utils/git.js";
import { checkStatus, installDependencies, runCheck, tail } from "../utils/snapshot.js";
import {
  assessPr,
  describeExistingPr,
  findOpenLinkedPrs,
  MAX_PRS_CHECKED,
  type ExistingPr,
} from "./existing-prs.js";
import { findScopedTestCommand } from "./scope.js";
import { verifyChange } from "./verify.js";

/**
 * - verified: the repo's checks pass with the patch, and the tests the agent added fail without its fix
 * - unproven: the checks pass, but no added test shows the problem existed
 * - failed:   the checks do not pass with the patch, or the agent changed nothing
 * - blocked:  the environment could not be set up, so the agent was not run
 * - covered:  an open pull request already fixes the issue by the same checks, so the agent was not run
 */
export type SolveStatus = "verified" | "unproven" | "failed" | "blocked" | "covered";

export interface SolveResult {
  status: SolveStatus;
  issue: { number: number | null; title: string; url: string | null };
  base_sha: string;
  model: string;
  harness: string;
  reasons: string[];
  changed_files: string[];
  added_or_changed_tests: string[];
  forbidden_files_touched: string[];
  touched_build_config: string[];
  /**
   * The command that runs the tests the agent added, when the repo's own test command does
   * not run them (a repo with no test suite yet). Null when the repo's command covers them.
   */
  added_test_cmd: string | null;
  /**
   * False when the repo's full test command does not pass in a clean copy on this machine
   * (a monorepo that needs tools you lack, say). The fix is then checked only with the
   * narrower command in `added_test_cmd`, which the agent picks.
   */
  full_suite_usable: boolean;
  /** Open pull requests that refer to this issue, and how each did on the same checks. */
  existing_prs: ExistingPr[];
  solver_status: string;
  cost_usd: number | null;
  total_tokens: number;
  duration_seconds: number;
  output_dir: string | null;
}

export interface SolveOptions {
  repoPath: string;
  harness: AgentHarness;
  model?: string;
  /** Number of an open GitHub issue to read. */
  issueNumber?: number;
  /** Or the task given directly, for repos that are not on GitHub. */
  task?: { title: string; body: string };
  fetchJson?: FetchJson;
  /** Git ref to start from. Defaults to the remote's default branch, then HEAD. */
  baseRef?: string;
  /**
   * Check open pull requests for the issue before writing a fix. On by default. Turning it
   * off also means no pull request code is run on this machine.
   */
  checkOpenPrs?: boolean;
  /** Git remote that serves pull request code as `pull/<number>/head`. Defaults to `origin`. */
  prRemote?: string;
  solverTimeoutSeconds?: number;
  /** Called once the issue has been read and is about to be worked. */
  onIssueAccepted?: (issue: SolveResult["issue"]) => Promise<void> | void;
  onLog?: (msg: string) => void;
  onAgentEvent?: (ev: AgentStepEvent) => void;
}

interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state?: string;
  pull_request?: unknown;
}

async function resolveBaseSha(repoPath: string, baseRef?: string): Promise<string> {
  for (const ref of baseRef ? [baseRef] : ["origin/HEAD", "HEAD"]) {
    const res = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repoPath);
    if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  throw new Error(`Could not find a commit to start from${baseRef ? ` (${baseRef})` : ""}.`);
}

/**
 * Reads the line the agent uses to say how its new tests are run ("Test command: npm test"),
 * and returns the rest of its message without that line.
 */
export function extractTestCommand(message: string): { command: string | null; text: string } {
  const lines = message.split("\n");
  const index = lines.findIndex((line) => /^\s*\**test command\**\s*:/i.test(line));
  if (index === -1) return { command: null, text: message };
  const command = lines[index]
    .replace(/^\s*\**test command\**\s*:\s*\**/i, "")
    .trim()
    .replace(/^`+|`+$/g, "")
    .trim();
  lines.splice(index, 1);
  return { command: command || null, text: lines.join("\n").trim() };
}

function buildPrBody(params: {
  issue: SolveResult["issue"];
  status: SolveStatus;
  agentSummary: string;
  reasons: string[];
  commands: string[];
  changedFiles: string[];
  existingPrs: ExistingPr[];
  model: string;
}): string {
  const closes = params.issue.number ? `Fixes #${params.issue.number}.\n\n` : "";
  const evidence =
    params.status === "verified"
      ? [
          `- ${params.commands.map((c) => `\`${c}\``).join(" and ")} pass in a clean checkout with this change applied.`,
          "- The tests added here do not pass on the base commit without the fix, and pass with it.",
          ...params.reasons.map((r) => `- ${r.split("\n")[0]}`),
        ]
      : params.reasons.map((r) => `- ${r}`);
  const related =
    params.existingPrs.length > 0
      ? [
          "## Related pull requests",
          "These open pull requests for the same issue were run through the same checks first:",
          ...params.existingPrs.map((pr) => `- ${describeExistingPr(pr)}`),
          "",
        ]
      : [];
  return [
    `${closes}${params.agentSummary.trim() || params.issue.title}`,
    "",
    "## Checked independently",
    ...evidence,
    "",
    ...related,
    "## Files changed",
    ...params.changedFiles.map((f) => `- \`${f}\``),
    "",
    `_Prepared by an AI agent (${params.model}) with software-factory. Please review it as you would any contribution._`,
    "",
  ].join("\n");
}

/**
 * Works one issue: reads it, lets the agent write a fix with a regression test in a clean
 * copy of the repo, then checks the result independently. Nothing is pushed or posted.
 * The output is a patch and a draft pull request description for a person to review.
 */
export async function solveIssue(options: SolveOptions): Promise<SolveResult> {
  const log = options.onLog ?? (() => {});
  const started = Date.now();
  const store = new FactoryStore(options.repoPath);
  const profile = await store.loadProfile();
  const model = options.model ?? profile.model ?? options.harness.defaultModel;

  // 1. The task
  let issue: SolveResult["issue"];
  let problemStatement: string;
  let slug: string | null = null;
  if (options.task) {
    issue = { number: null, title: options.task.title, url: null };
    problemStatement = options.task.body;
  } else {
    if (!options.issueNumber) throw new Error("Give an issue number or a task.");
    slug = await getGitHubSlug(options.repoPath);
    if (!slug) throw new Error("This repo has no GitHub remote, so the issue cannot be looked up.");
    if (!options.fetchJson) throw new Error("No GitHub access was provided.");
    const fetched = (await options.fetchJson(
      `/repos/${slug}/issues/${options.issueNumber}`
    )) as GitHubIssue | null;
    if (!fetched?.title) {
      throw new Error(`Could not read issue #${options.issueNumber} from ${slug}.`);
    }
    if (fetched.pull_request) {
      throw new Error(`#${options.issueNumber} is a pull request, not an issue.`);
    }
    if (fetched.state && fetched.state !== "open") {
      log(`Note: issue #${fetched.number} is ${fetched.state}.`);
    }
    issue = { number: fetched.number, title: fetched.title, url: fetched.html_url };
    problemStatement = cleanBody(fetched.body) || fetched.title;
  }
  log(`Issue: ${issue.title}${issue.url ? ` (${issue.url})` : ""}`);

  const baseSha = await resolveBaseSha(options.repoPath, options.baseRef);
  await options.onIssueAccepted?.(issue);
  const commands = [profile.test_cmd, profile.typecheck_cmd].filter(
    (cmd, idx, all): cmd is string => Boolean(cmd) && all.indexOf(cmd) === idx
  );

  const result: SolveResult = {
    status: "blocked",
    issue,
    base_sha: baseSha,
    model,
    harness: options.harness.name,
    reasons: [],
    changed_files: [],
    added_or_changed_tests: [],
    forbidden_files_touched: [],
    touched_build_config: [],
    added_test_cmd: null,
    full_suite_usable: true,
    existing_prs: [],
    solver_status: "ERROR",
    cost_usd: null,
    total_tokens: 0,
    duration_seconds: 0,
    output_dir: null,
  };
  const finish = (status: SolveStatus, reason?: string): SolveResult => {
    result.status = status;
    if (reason) result.reasons.push(reason);
    result.duration_seconds = Math.round((Date.now() - started) / 100) / 10;
    return result;
  };
  /** The commands a change must pass: the repo's own when usable, plus any the agent named. */
  const checkCommands = (): string[] => [
    ...(result.full_suite_usable ? commands : []),
    ...(result.added_test_cmd ? [result.added_test_cmd] : []),
  ];
  const newOutputDir = async (): Promise<string> => {
    const runId = `issue-${issue.number ?? "task"}-${Date.now().toString(36)}`;
    const dir = path.join(store.factoryDir, "solutions", runId);
    await fs.mkdir(dir, { recursive: true });
    result.output_dir = dir;
    return dir;
  };
  const saveReport = async (dir: string, finished: SolveResult): Promise<SolveResult> => {
    await fs.writeFile(path.join(dir, "report.json"), JSON.stringify(finished, null, 2), "utf8");
    return finished;
  };

  // 2. A clean copy with dependencies installed and a green starting point
  const { sandboxDir, baseSha: sandboxBase, cleanup } = await createTimeTravelSandbox(
    options.repoPath,
    baseSha
  );
  let agentSummary = "";
  let fullPatch = "";
  let testOnlyPatch = "";
  let baselineSeconds = 0;
  /** A narrower test command already seen to pass on clean code, found while checking a pull request. */
  let knownScopedCommand: string | null = null;
  try {
    log(`Preparing a clean copy at ${baseSha.slice(0, 8)}...`);
    const installRes = await installDependencies(profile, sandboxDir);
    if (installRes && installRes.exitCode !== 0) {
      return finish("blocked", `Dependencies would not install: ${tail(installRes, 300)}`);
    }
    // Many real repos cannot run their whole suite on a given machine: a monorepo that needs
    // extra tools, a suite with tests tied to its own CI. That is no reason to give up. The
    // fix is then checked with the tests for the code it touches, which the agent names.
    if (profile.verified) {
      const baseline = await runCheck(profile.test_cmd, sandboxDir);
      result.full_suite_usable = checkStatus(baseline) === "pass";
      baselineSeconds = baseline.durationSeconds;
    } else {
      // Onboarding already tried and could not get it to pass, so do not spend the time again
      result.full_suite_usable = false;
    }
    if (!result.full_suite_usable) {
      log(
        `The repo's full test command (\`${profile.test_cmd}\`) does not pass in a clean copy here. The fix will be checked with the tests for the code it touches.`
      );
    }

    // 3. Open pull requests that already claim to fix the issue, held to the same checks
    let priorAttempts = "";
    if (options.checkOpenPrs !== false && slug && issue.number && options.fetchJson) {
      const linked = await findOpenLinkedPrs(slug, issue.number, options.fetchJson);
      if (linked.length > 0) {
        log(
          `${linked.length} open pull request(s) refer to this issue: ${linked.map((pr) => `#${pr.number}`).join(", ")}.`
        );
      }
      if (linked.length > MAX_PRS_CHECKED) {
        log(`Checking the ${MAX_PRS_CHECKED} newest.`);
      }
      // With no usable full suite, each pull request is checked with the tests of the
      // package it touches. A model proposes that command and it must pass on clean code.
      const scopedCommandFor = result.full_suite_usable
        ? undefined
        : async (files: string[]): Promise<string | null> => {
            const found = await findScopedTestCommand({
              cleanCopyDir: sandboxDir,
              files,
              profile,
              harness: options.harness,
              model,
            });
            result.cost_usd = (result.cost_usd ?? 0) + found.costUsd;
            result.total_tokens += found.tokens;
            if (found.command) {
              knownScopedCommand ??= found.command;
              baselineSeconds = Math.max(baselineSeconds, found.seconds);
            }
            return found.command;
          };
      for (const pr of linked.slice(0, MAX_PRS_CHECKED)) {
        log(`Checking #${pr.number} (${pr.title})...`);
        const { assessment, costUsd, tokens } = await assessPr({
          repoPath: options.repoPath,
          baseSha,
          profile,
          commands,
          baselineSeconds,
          pr,
          issue: { title: issue.title, body: problemStatement },
          harness: options.harness,
          prRemote: options.prRemote,
          model,
          scopedCommandFor,
        });
        result.existing_prs.push(assessment);
        result.cost_usd = (result.cost_usd ?? 0) + costUsd;
        result.total_tokens += tokens;
        log(`  ${describeExistingPr(assessment)}`);
      }
      const good = result.existing_prs.filter((pr) => pr.good_enough);
      if (good.length > 0) {
        result.solver_status = "NOT_RUN";
        const dir = await newOutputDir();
        return saveReport(
          dir,
          finish(
            "covered",
            good.length === 1
              ? `Open pull request #${good[0].number} already fixes this: the repo's checks pass with it, and its tests do not pass without its fix. No new fix was written.`
              : `Open pull requests ${good.map((pr) => `#${pr.number}`).join(" and ")} already fix this: the repo's checks pass with each, and their tests do not pass without their fix. No new fix was written.`
          )
        );
      }
      if (result.existing_prs.length > 0) {
        priorAttempts =
          "\n\nOpen pull requests already attempt this issue. Each was checked and none was good enough:\n" +
          result.existing_prs.map((pr) => `- ${describeExistingPr(pr)}`).join("\n") +
          "\nMake sure your change does not fall short in the same ways.";
      }
    }

    // 4. The agent
    log(`Running the agent (${model})...`);
    const solverRes = await options.harness.run({
      prompt:
        buildSolverPrompt(
          { title: issue.title, problem_statement: problemStatement },
          profile,
          await store.loadTaste(),
          await store.loadOverrides()
        ) +
        "\n\nAdd or update a test that fails before your fix and passes after it. A test for a hang or deadlock must fail quickly on the unfixed code: give it its own short timeout, and do not let its cleanup wait on the thing that is stuck. The change will be proposed to the maintainers, so keep it small and match the repository's style." +
        "\n\nStay on the issue: reproduce the problem, write the fix and its test, check them, and stop. Do not explore edge cases the issue does not ask about." +
        (result.full_suite_usable
          ? `\n\nYour tests will be checked by running \`${profile.test_cmd}\`. If that command does not run the tests you add, for example because the repository has no test suite yet, set up the smallest standard way to run them and put this on the last line of your final message: \`Test command: <the command>\`. Leave that line out when the command above already runs them.`
          : `\n\nThe repository's full test command (\`${profile.test_cmd}\`) does not pass in a clean checkout on this machine, so it cannot be used to check your work. Find the narrowest standard command that runs the whole test suite of the package or module you change, for example that package's own test script. Confirm it passes before you change anything, put your new test where it will run, and put this on the last line of your final message: \`Test command: <the command>\`. Without that line your fix cannot be verified.${knownScopedCommand ? ` One command known to pass here is \`${knownScopedCommand}\`; use it if it covers the code you change.` : ""}`) +
        "\n\nYour final message becomes the pull request description. Write two short paragraphs in plain prose: what was wrong, and what you changed. Leave out headings, the list of commands you ran and their results; verification is added separately." +
        priorAttempts,
      cwd: sandboxDir,
      model,
      policy: "implement",
      timeoutSeconds: options.solverTimeoutSeconds ?? 0,
      onEvent: options.onAgentEvent,
    });
    const declared = extractTestCommand(solverRes.response);
    agentSummary = declared.text;
    if (declared.command && (declared.command !== profile.test_cmd || !result.full_suite_usable)) {
      result.added_test_cmd = declared.command;
    } else if (!result.full_suite_usable && knownScopedCommand) {
      // The agent named no command (it may have been cut short), but one is already known to work
      result.added_test_cmd = knownScopedCommand;
    }
    result.solver_status = solverRes.status;
    if (solverRes.usage.cost_usd !== undefined || result.cost_usd !== null) {
      result.cost_usd = (result.cost_usd ?? 0) + (solverRes.usage.cost_usd ?? 0);
    }
    result.total_tokens += solverRes.usage.total_tokens;
    if (solverRes.status !== "SUCCESS") {
      result.reasons.push(
        `The agent stopped early (${solverRes.status})${solverRes.error ? `: ${solverRes.error}` : ""}.`
      );
    }

    // 5. What it changed, measured against the starting commit
    const changes = await listChangesSinceBaseline(sandboxDir, sandboxBase);
    if (!changes.ok) {
      return finish("failed", `Could not read the agent's changes: ${changes.error}`);
    }
    // Edits to test-runner config are not proposed: they change how tests run, not the code.
    // The one exception is a new config file that comes with a new way to run tests, which
    // a repo with no test suite needs before it can have any.
    const proposed: string[] = [];
    const newTestSetup: string[] = [];
    for (const file of changes.files) {
      if (!isTestConfigPath(file)) {
        proposed.push(file);
        continue;
      }
      const existed =
        (await git(["cat-file", "-e", `${sandboxBase}:${file}`], sandboxDir)).exitCode === 0;
      if (result.added_test_cmd && !existed) {
        proposed.push(file);
        newTestSetup.push(file);
      }
    }
    result.changed_files = proposed;
    result.added_or_changed_tests = proposed.filter(isTestFilePath);
    result.forbidden_files_touched = findForbiddenFiles(proposed, profile);
    result.touched_build_config = proposed.filter(isBuildInfraPath);
    if (proposed.length === 0) return finish("failed", "The agent made no changes.");

    fullPatch = await diffSinceBaseline(sandboxDir, sandboxBase, proposed, { binary: true });
    // When the agent had to add a way to run its tests (a script in the manifest, say), that
    // wiring goes along with the tests, so they can be run on the unfixed code too
    testOnlyPatch = await diffSinceBaseline(
      sandboxDir,
      sandboxBase,
      result.added_test_cmd
        ? [
            ...new Set([
              ...result.added_or_changed_tests,
              ...result.touched_build_config,
              ...newTestSetup,
            ]),
          ]
        : result.added_or_changed_tests,
      { binary: true }
    );
  } finally {
    await cleanup();
  }

  // 6. Independent checks, each in its own clean checkout
  log("Checking the result in a clean checkout...");
  let status: SolveStatus;
  if (result.forbidden_files_touched.length > 0) {
    status = "failed";
    result.reasons.push(
      `The change touches paths marked off-limits for this repo: ${result.forbidden_files_touched.join(", ")}.`
    );
  } else if (!result.full_suite_usable && !result.added_test_cmd) {
    status = "unproven";
    result.reasons.push(
      `The repo's full test command (\`${profile.test_cmd}\`) does not pass in a clean copy here, and the agent named no narrower command, so nothing could be run to check the change.`
    );
  } else {
    const checked = await verifyChange({
      repoPath: options.repoPath,
      baseSha,
      profile,
      commands: checkCommands(),
      fullPatch,
      testOnlyPatch: result.added_or_changed_tests.length > 0 ? testOnlyPatch : "",
      testCommand: result.added_test_cmd ?? undefined,
      baselineSeconds,
    });
    status = checked.verdict;
    result.reasons.push(...checked.reasons);
    if (!result.full_suite_usable) {
      result.reasons.push(
        `The repo's full test command (\`${profile.test_cmd}\`) does not pass in a clean copy on this machine, so this was checked with \`${result.added_test_cmd}\`, a narrower command the agent picked.`
      );
    } else if (result.added_test_cmd) {
      result.reasons.push(
        `The added tests are run with \`${result.added_test_cmd}\`, which this change sets up. The repo's own check (\`${profile.test_cmd}\`) does not run them.`
      );
    }
    // No point putting an equal attempt next to one that is already waiting for review
    const matched = result.existing_prs.filter((pr) => pr.verdict === status);
    if (status === "unproven" && matched.length > 0) {
      result.reasons.push(
        `Open pull request ${matched.map((pr) => `#${pr.number}`).join(" and ")} got the same result on these checks. Reviewing it may be a better use of time than raising this one.`
      );
    }
  }
  if (result.touched_build_config.length > 0) {
    result.reasons.push(
      `Review with care: the change edits build or tool config (${result.touched_build_config.join(", ")}).`
    );
  }

  // 7. Hand-off files for a person to review
  const outputDir = await newOutputDir();
  await fs.writeFile(path.join(outputDir, "fix.patch"), fullPatch, "utf8");
  await fs.writeFile(
    path.join(outputDir, "PR_BODY.md"),
    buildPrBody({
      issue,
      status,
      agentSummary,
      reasons: result.reasons,
      commands: checkCommands(),
      changedFiles: result.changed_files,
      existingPrs: result.existing_prs,
      model,
    }),
    "utf8"
  );
  return saveReport(outputDir, finish(status));
}
