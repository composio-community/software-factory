#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import chalk from "chalk";
import { Command } from "commander";
import { getGitHubSlug } from "./benchmark/issue-source.js";
import { mineTimeTravelCases } from "./benchmark/miner.js";
import { runTimeTravelBenchmark } from "./benchmark/runner.js";
import { learnFromMaintainerDiff, runSelfEvolution } from "./evolve/evolve.js";
import {
  createComposioGateway,
  ensureGitHubConnection,
  isComposioConfigured,
} from "./github/composio.js";
import { composioFetchJson, resolveGitHubAccess } from "./github/provider.js";
import { AgyHarness, NEON_HELP } from "./harness/agy.js";
import { loadDotEnv } from "./harness/openrouter.js";
import { resolveBackend } from "./harness/resolve.js";
import type { AgentHarness, AgentStepEvent } from "./harness/types.js";
import { runAutoOnboard } from "./onboard/onboard.js";
import { createIssueCommenter, type IssueComment } from "./solve/comment.js";
import { describeExistingPr } from "./solve/existing-prs.js";
import {
  findLatestSolution,
  loadSolution,
  openPullRequest,
  planPullRequest,
  type OpenedPullRequest,
} from "./solve/open-pr.js";
import { solveIssue, type SolveResult } from "./solve/solve.js";
import { FactoryStore } from "./storage/factory-store.js";
import {
  renderEvolutionTrajectory,
  renderProfileCard,
  renderScorecard,
} from "./ui/render.js";
import { git, resolveRepoPath } from "./utils/git.js";
import { watchRepo } from "./watch/watch.js";

const nodeMajor = Number.parseInt(process.versions.node, 10);
if (nodeMajor < 22) {
  console.error(
    `Software Factory needs Node 22 or newer, and this is Node ${process.versions.node}. Install a newer Node and try again.`
  );
  process.exit(1);
}

await loadDotEnv(process.cwd());

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

const program = new Command();

program
  .name("software-factory")
  .description(
    "Test AI coding agents on a repo's own past issues, and work new issues into verified patches."
  )
  .version(version);

const HARNESS_HELP = "Agent backend: agy (default) or openrouter";
const NO_SANDBOX_HELP = "With the agy backend: do not pass its --sandbox flag";

/**
 * The agent backend. `agy` (the Antigravity CLI) is the default, and `openrouter` is the
 * other choice. Anything that implements `AgentHarness` can be added here.
 */
async function resolveHarness(
  opts: { harness?: string; model?: string; sandbox?: boolean },
  required = true
): Promise<{ harness: AgentHarness; model: string }> {
  const choice = await resolveBackend({ ...opts, required });
  for (const note of choice.notes) console.log(chalk.yellow(`! ${note}`));
  return choice;
}

interface MineFlags {
  cases?: string;
  scan?: string;
  issuesOnly?: boolean;
  synthesizeIssues?: boolean;
  allowUnderspecified?: boolean;
}

const ALLOW_UNDERSPECIFIED_HELP =
  "Keep cases whose tests need a new name the task text never mentions (no fix can pass those)";

const logDim = (m: string) => console.log(chalk.dim(m));

async function mineCases(
  repoPath: string,
  harness: AgentHarness,
  model: string,
  flags: MineFlags
) {
  const store = new FactoryStore(repoPath);
  const github = await resolveGitHubAccess();
  logDim(`GitHub lookups: ${github.label}.`);
  return mineTimeTravelCases({
    repoPath,
    fetchJson: github.fetchJson,
    profile: await store.loadProfile(),
    harness,
    model,
    maxCases: Number.parseInt(flags.cases ?? "", 10) || 5,
    scanLimit: Number.parseInt(flags.scan ?? "", 10) || undefined,
    issuesOnly: flags.issuesOnly,
    synthesizeIssues: flags.synthesizeIssues,
    allowUnderspecified: flags.allowUnderspecified,
    verifyRepro: true,
    onLog: logDim,
  });
}

async function benchmarkRepo(
  repoPath: string,
  harness: AgentHarness,
  model: string,
  flags: { judgeModel?: string; cases?: string; case?: string; issuesOnly?: boolean }
) {
  const envTimeout = Number.parseInt(process.env.FACTORY_SOLVER_TIMEOUT_SECONDS ?? "", 10);
  const suite = await new FactoryStore(repoPath).loadEvals();
  if (suite.cases.some((c) => !c.gold_verified)) {
    console.log(
      chalk.yellow(
        "! Some saved cases were never validated against the real fix. Re-mine with `software-factory mine` before trusting the result."
      )
    );
  }
  const explicitIds = flags.case
    ? flags.case.split(",").map((id) => id.trim()).filter(Boolean)
    : undefined;
  // --issues-only applies to saved cases too, not just to a fresh mining pass
  const issueIds = flags.issuesOnly
    ? suite.cases.filter((c) => c.problem_source === "issue").map((c) => c.id)
    : undefined;
  if (issueIds && issueIds.length === 0) {
    throw new Error(
      "No saved case uses a real GitHub issue as its task text. Run `software-factory mine <repo> --issues-only` first."
    );
  }
  const caseIds =
    explicitIds && issueIds
      ? explicitIds.filter((id) => issueIds.includes(id))
      : (explicitIds ?? issueIds);
  const report = await runTimeTravelBenchmark({
    repoPath,
    harness,
    model,
    judgeModel: flags.judgeModel,
    maxCases: flags.cases ? Number.parseInt(flags.cases, 10) : undefined,
    caseIds,
    solverTimeoutSeconds: envTimeout > 0 ? envTimeout : undefined,
    onLog: logDim,
    onAgentEvent: (caseId, station, ev) => {
      if (ev.type === "tool" && ev.toolName) {
        const detail = ev.toolCommand ? ` (${ev.toolCommand.slice(0, 60)})` : "";
        console.log(chalk.gray(`    [${caseId}/${station}] ${ev.toolName}${detail}`));
      }
    },
  });
  console.log(renderScorecard(report));
  return report;
}

async function ensureOnboarded(
  repoPath: string,
  repoName: string,
  harness: AgentHarness,
  model: string,
  force = false,
  /**
   * The benchmark grades every case with the repo's full test command, so it needs that
   * command to pass. Working an issue does not: it can check a fix with a narrower command.
   */
  needsFullSuite = true
): Promise<void> {
  const store = new FactoryStore(repoPath);
  if (!force && (await store.exists())) return;
  const res = await runAutoOnboard({ repoPath, repoName, harness, model, onLog: logDim });
  console.log("\n" + renderProfileCard(res.profile));
  if (res.profile.verified) return;
  if (needsFullSuite) {
    throw new Error(
      `Could not get ${repoName}'s full test suite to pass in a clean copy, and the benchmark needs it. \`solve\` still works on this repo. To benchmark it, fix the test command in ${repoPath}/.factory/profile.json and run this again.`
    );
  }
  logDim(
    `${repoName}'s full test suite does not pass in a clean copy on this machine. That is common for large repos, and fixes will be checked with the tests for the code they touch.`
  );
}

function printSolveResult(issueNumber: number, result: SolveResult): void {
  const colour =
    result.status === "verified"
      ? chalk.bold.green
      : result.status === "covered"
        ? chalk.bold.cyan
        : result.status === "unproven"
          ? chalk.bold.yellow
          : chalk.bold.red;
  console.log(`\n${colour(result.status.toUpperCase())}  #${issueNumber} ${result.issue.title}`);
  for (const reason of result.reasons) console.log(`  - ${reason.split("\n")[0]}`);
  if (result.existing_prs.length > 0) {
    console.log("  Open pull requests for this issue, on the same checks:");
    for (const pr of result.existing_prs) {
      console.log(`    ${describeExistingPr(pr)}`);
      console.log(chalk.dim(`      ${pr.url}`));
    }
  }
  const spend =
    (result.cost_usd !== null ? ` · $${result.cost_usd.toFixed(2)}` : "") +
    ` · ${result.duration_seconds}s`;
  if (result.status === "covered") {
    console.log(chalk.dim(`  no fix written${spend}`));
    if (result.output_dir) console.log(`\nReport saved in ${result.output_dir}/report.json`);
    return;
  }
  console.log(
    chalk.dim(
      `  ${result.changed_files.length} file(s) changed · ${result.added_or_changed_tests.length} test file(s)${spend}`
    )
  );
  if (result.output_dir) {
    console.log(`\nSaved for review in ${result.output_dir}`);
    console.log(chalk.dim("  fix.patch     apply with `git apply fix.patch` in a checkout of the repo"));
    console.log(chalk.dim("  PR_BODY.md    draft pull request description"));
    console.log(chalk.dim("  report.json   what was checked and what it cost"));
    console.log(chalk.dim("Nothing has been pushed or posted."));
  }
}

/** Asks a yes or no question in the terminal. Anything other than y or yes counts as no. */
async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes)$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/**
 * Shows what raising a saved fix as a pull request would do, asks the user, and only then
 * opens it. Without a terminal to ask in, nothing is opened unless `assumeYes` was given.
 */
async function offerPullRequest(params: {
  repoArg: string;
  repoPath: string;
  issueNumber: number;
  solutionDir: string;
  title?: string;
  baseBranch?: string;
  assumeYes?: boolean;
}): Promise<OpenedPullRequest | null> {
  const later = `software-factory pr ${params.repoArg} --issue ${params.issueNumber}`;
  if (!isComposioConfigured()) {
    logDim(
      "To raise fixes as pull requests from here, add COMPOSIO_API_KEY and run `software-factory connect`."
    );
    return null;
  }
  const gateway = createComposioGateway();
  const accountId = await gateway.findGitHubAccount();
  if (!accountId) {
    logDim(`To raise this as a pull request, run \`software-factory connect\`, then \`${later}\`.`);
    return null;
  }

  const plan = await planPullRequest({
    repoPath: params.repoPath,
    solutionDir: params.solutionDir,
    gateway,
    accountId,
    title: params.title,
    baseBranch: params.baseBranch,
  });
  const from = plan.canPush
    ? `${plan.slug}, branch ${plan.branch}`
    : `your fork of ${plan.slug} (created under ${plan.login} if you have none), branch ${plan.branch}`;
  console.log(chalk.bold(`\nRaise this as a draft pull request on ${plan.slug}?`));
  console.log(`  Title:   ${plan.title}`);
  console.log(`  Into:    ${plan.baseBranch}`);
  console.log(`  From:    ${from}`);
  console.log(`  Files:   ${plan.files.map((f) => f.path).join(", ")}`);
  console.log(`  Text:    ${path.join(plan.solutionDir, "PR_BODY.md")}`);
  if (plan.aiPolicyMentions.length > 0) {
    console.log(chalk.yellow("  This repo's contribution docs mention AI. Read them before you say yes:"));
    for (const line of plan.aiPolicyMentions) console.log(chalk.yellow(`    ${line}`));
  }

  if (!params.assumeYes) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      logDim(`Nothing was opened, as there is no terminal to ask in. To raise it later: ${later}`);
      return null;
    }
    const yes = await confirm(
      `It will be public, opened as ${plan.login}, and say it was prepared by an AI agent. Open it? [y/N] `
    );
    if (!yes) {
      logDim(`Nothing was opened. To raise it later: ${later}`);
      return null;
    }
  }

  const opened = await openPullRequest({ gateway, accountId, plan });
  console.log(chalk.green(`✓ Draft pull request opened: ${opened.url}`));
  logDim("It is a draft. Mark it ready for review on GitHub when you have read it through.");
  return opened;
}

/**
 * The comment this tool keeps on an issue, for runs started with `--comment`. Null, with a
 * line saying why, when GitHub is not connected.
 */
async function commenterFor(repoPath: string, issueNumber: number, existing?: IssueComment) {
  const slug = await getGitHubSlug(repoPath);
  const accountId = isComposioConfigured()
    ? await createComposioGateway().findGitHubAccount()
    : null;
  if (!slug || !accountId) {
    logDim(
      "Not commenting on the issue: that needs COMPOSIO_API_KEY and `software-factory connect`."
    );
    return null;
  }
  return createIssueCommenter({
    gateway: createComposioGateway(),
    accountId,
    slug,
    issueNumber,
    existing,
    onLog: logDim,
  });
}

const logAgentTool = (ev: AgentStepEvent) => {
  if (ev.type === "tool" && ev.toolName) {
    const detail = ev.toolCommand ? ` (${ev.toolCommand.slice(0, 60)})` : "";
    console.log(chalk.gray(`    [agent] ${ev.toolName}${detail}`));
  }
};

program
  .command("connect")
  .description(
    "Connect your GitHub account through Composio (needs COMPOSIO_API_KEY)"
  )
  .action(async () => {
    const gateway = createComposioGateway();
    const { alreadyConnected } = await ensureGitHubConnection({
      gateway,
      onLink: (url) => {
        console.log(chalk.cyan("Opening the GitHub connection page in your browser..."));
        console.log(chalk.dim(`If it did not open, visit:\n${url}\n`));
      },
    });
    console.log(
      chalk.green(
        alreadyConnected
          ? "✓ GitHub is already connected through Composio."
          : "✓ GitHub connected. Lookups now run as your account through Composio."
      )
    );
  });

program
  .command("watch <repo>")
  .description(
    "Work each new issue as it arrives and save the patches (needs COMPOSIO_API_KEY)"
  )
  .option("-l, --label <name>", "Only work issues that carry this label (default: every new issue)")
  .option("--limit <number>", "Stop after working this many issues", "5")
  .option("--base <ref>", "Git ref to start each fix from (default: the remote's default branch)")
  .option(
    "--skip-open-prs",
    "Do not check open pull requests for an issue first (their code is then never run here)"
  )
  .option("--comment", "Keep one comment on the issue, updated with progress and the result")
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model to use (the default depends on the backend)")
  .action(
    async (
      repo: string,
      opts: {
        label?: string;
        limit: string;
        base?: string;
        skipOpenPrs?: boolean;
        comment?: boolean;
        model?: string;
      }
    ) => {
      const { repoPath, repoName } = await resolveRepoPath(repo);
      const slug = await getGitHubSlug(repoPath);
      if (!slug) throw new Error(`${repoName} has no GitHub remote, so there are no issues to watch.`);
      const { harness, model } = await resolveHarness(opts);
      await ensureOnboarded(repoPath, repoName, harness, model, false, false);

      const gateway = createComposioGateway();
      const { accountId } = await ensureGitHubConnection({
        gateway,
        onLink: (url) => console.log(chalk.cyan(`Connect GitHub to continue:\n${url}\n`)),
      });
      const fetchJson = composioFetchJson(gateway, accountId);
      const limit = Number.parseInt(opts.limit, 10) || 5;
      console.log(
        chalk.dim(
          `This watch stops after ${limit} issue(s). Change that with --limit, or press Ctrl+C to stop sooner.`
        )
      );

      const stopper = new AbortController();
      process.once("SIGINT", () => {
        console.log(chalk.dim("\nStopping after the current issue..."));
        stopper.abort();
      });
      const envTimeout = Number.parseInt(process.env.FACTORY_SOLVER_TIMEOUT_SECONDS ?? "", 10);

      const summary = await watchRepo({
        slug,
        label: opts.label,
        limit,
        gateway,
        signal: stopper.signal,
        onLog: logDim,
        onResult: (issueNumber, result) => {
          printSolveResult(issueNumber, result);
          // Nobody may be at the keyboard while watching, so the question waits for them
          if (result.status === "verified") {
            logDim(`To raise it as a draft pull request: software-factory pr ${repo} --issue ${issueNumber}`);
          }
        },
        solve: async (issueNumber) => {
          // Pick up commits that landed since the last issue, so each fix starts from current code
          await resolveRepoPath(repo);
          const commenter = opts.comment
            ? createIssueCommenter({ gateway, accountId, slug, issueNumber, onLog: logDim })
            : null;
          try {
            const result = await solveIssue({
              repoPath,
              harness,
              model,
              issueNumber,
              fetchJson,
              baseRef: opts.base,
              checkOpenPrs: !opts.skipOpenPrs,
              solverTimeoutSeconds: envTimeout > 0 ? envTimeout : undefined,
              onIssueAccepted: async () => {
                await commenter?.working();
              },
              onLog: logDim,
              onAgentEvent: logAgentTool,
            });
            await commenter?.done(result);
            return result;
          } catch (err) {
            await commenter?.stopped("the run ended with an error.");
            throw err;
          }
        },
      });

      console.log(
        `\nWorked ${summary.handled.length} issue(s): ${
          summary.handled.map((h) => `#${h.issue} ${h.status}`).join(", ") || "none"
        }.`
      );
      // The trigger stream can keep the process alive after it is closed
      process.exit(0);
    }
  );

program
  .command("solve <repo>")
  .description(
    "Work one open issue into a checked patch, then ask whether to raise it as a draft pull request"
  )
  .requiredOption("-i, --issue <number>", "Number of the GitHub issue to work on")
  .option("--base <ref>", "Git ref to start from (default: the remote's default branch)")
  .option(
    "--skip-open-prs",
    "Do not check open pull requests for the issue first (their code is then never run here)"
  )
  .option("--comment", "Keep one comment on the issue, updated with progress and the result")
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model to use (the default depends on the backend)")
  .action(
    async (
      repo: string,
      opts: {
        issue: string;
        base?: string;
        skipOpenPrs?: boolean;
        comment?: boolean;
        model?: string;
      }
    ) => {
      const issueNumber = Number.parseInt(opts.issue.replace(/^#/, ""), 10);
      if (!(issueNumber > 0)) throw new Error(`"${opts.issue}" is not an issue number.`);

      const { harness, model } = await resolveHarness(opts);
      const { repoPath, repoName } = await resolveRepoPath(repo);
      await ensureOnboarded(repoPath, repoName, harness, model, false, false);

      const github = await resolveGitHubAccess();
      logDim(`GitHub lookups: ${github.label}.`);
      const envTimeout = Number.parseInt(process.env.FACTORY_SOLVER_TIMEOUT_SECONDS ?? "", 10);
      const commenter = opts.comment ? await commenterFor(repoPath, issueNumber) : null;
      let result: SolveResult;
      try {
        result = await solveIssue({
          repoPath,
          harness,
          model,
          issueNumber,
          fetchJson: github.fetchJson,
          baseRef: opts.base,
          checkOpenPrs: !opts.skipOpenPrs,
          solverTimeoutSeconds: envTimeout > 0 ? envTimeout : undefined,
          onIssueAccepted: async () => {
            await commenter?.working();
          },
          onLog: logDim,
          onAgentEvent: logAgentTool,
        });
      } catch (err) {
        await commenter?.stopped("the run ended with an error.");
        throw err;
      }

      printSolveResult(issueNumber, result);
      await commenter?.done(result);
      if (result.status === "failed" || result.status === "blocked") process.exitCode = 1;
      if (result.status === "verified" && result.output_dir) {
        const opened = await offerPullRequest({
          repoArg: repo,
          repoPath,
          issueNumber,
          solutionDir: result.output_dir,
        });
        // The comment already says a fix is ready; now it can point at the pull request
        if (opened) await commenter?.done(result, opened);
      }
    }
  );

program
  .command("pr <repo>")
  .description(
    "Raise a saved fix as a draft pull request, after asking you (needs COMPOSIO_API_KEY)"
  )
  .requiredOption("-i, --issue <number>", "Number of the issue whose saved fix to raise")
  .option("--title <text>", "Pull request title (default: \"Fix: <issue title>\")")
  .option("--base <branch>", "Branch to open it against (default: the repo's default branch)")
  .option("-y, --yes", "Open it without asking")
  .action(
    async (
      repo: string,
      opts: { issue: string; title?: string; base?: string; yes?: boolean }
    ) => {
      const issueNumber = Number.parseInt(opts.issue.replace(/^#/, ""), 10);
      if (!(issueNumber > 0)) throw new Error(`"${opts.issue}" is not an issue number.`);
      if (!isComposioConfigured()) {
        throw new Error("COMPOSIO_API_KEY is not set. Add it to .env, then run `software-factory connect`.");
      }
      const { repoPath } = await resolveRepoPath(repo);
      const solutionDir = await findLatestSolution(repoPath, issueNumber);
      if (!solutionDir) {
        throw new Error(
          `No saved fix for issue #${issueNumber}. Run \`software-factory solve ${repo} --issue ${issueNumber}\` first.`
        );
      }
      const opened = await offerPullRequest({
        repoArg: repo,
        repoPath,
        issueNumber,
        solutionDir,
        title: opts.title,
        baseBranch: opts.base,
        assumeYes: opts.yes,
      });
      // If the run that made this fix left a comment on the issue, point it at the pull request
      const report = await loadSolution(solutionDir);
      if (opened && report.issue_comment) {
        const commenter = await commenterFor(repoPath, issueNumber, report.issue_comment);
        await commenter?.done(report, opened);
      }
    }
  );

program
  .command("run <repo>")
  .description(
    "Benchmark in one go: onboard the repo, mine cases from its history, and print the scorecard"
  )
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model to use (the default depends on the backend)")
  .option("--judge-model <slug>", "Independent judge model slug (defaults to solver model)")
  .option("-n, --cases <number>", "Number of cases to mine and run", "5")
  .option("--fresh", "Re-onboard and re-mine even if the repo is already set up")
  .option("--issues-only", "Only keep cases whose task text is the real GitHub issue the PR closed")
  .option("--allow-underspecified", ALLOW_UNDERSPECIFIED_HELP)
  .option("--scan <number>", "How many recent commits to scan for cases (default 80, or 400 with --issues-only)")
  .option(
    "--synthesize-issues",
    "Have the model write issue text from the hidden tests (not recommended: leaks expected outputs)"
  )
  .action(
    async (
      repo: string,
      opts: MineFlags & {
        model?: string;
        judgeModel?: string;
        fresh?: boolean;
      }
    ) => {
      const { harness, model } = await resolveHarness(opts);
      const { repoPath, repoName } = await resolveRepoPath(repo);
      const store = new FactoryStore(repoPath);

      await ensureOnboarded(repoPath, repoName, harness, model, opts.fresh);

      // evals.json does not exist until the first mining pass
      const existing = await store
        .loadEvals()
        .then((suite) => suite.cases)
        .catch(() => []);
      // Saved cases are only reused if they meet what this run asks for
      const staleReason =
        existing.length === 0
          ? "no cases mined yet"
          : existing.some((c) => !c.gold_verified)
            ? "saved cases were mined before cases were validated against the real fix"
            : opts.issuesOnly && existing.some((c) => c.problem_source !== "issue")
              ? "saved cases include task text that is not a real GitHub issue"
              : !opts.allowUnderspecified && existing.some((c) => c.spec_gaps.length > 0)
                ? "saved cases include tests that need names the task text never mentions"
                : null;
      if (opts.fresh || staleReason) {
        if (staleReason && existing.length > 0) {
          logDim(`Re-mining cases: ${staleReason}.`);
        }
        const suite = await mineCases(repoPath, harness, model, opts);
        if (suite.cases.length === 0) {
          throw new Error(
            `No usable cases found in ${repoName}'s recent history. Try a larger --scan${opts.issuesOnly ? " or drop --issues-only" : ""}.`
          );
        }
      }

      await benchmarkRepo(repoPath, harness, model, opts);
    }
  );

program
  .command("doctor")
  .description("Check that the agent backend works, the model is available, and how GitHub is reached")
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model slug to verify")
  .action(async (opts: { model?: string }) => {
    let ready = true;
    const problem = (message: string) => {
      ready = false;
      console.log(chalk.red(`✗ ${message}`));
    };

    const gitVersion = await git(["--version"], process.cwd());
    if (gitVersion.exitCode === 0) {
      console.log(chalk.green(`✓ Node ${process.versions.node} and ${gitVersion.stdout.trim()}`));
    } else {
      problem("git is not installed. Install git and try again.");
    }

    let backend: { harness: AgentHarness; model: string } | null = null;
    try {
      backend = await resolveHarness(opts);
    } catch (err) {
      problem(err instanceof Error ? err.message : String(err));
    }
    if (backend) {
      const { harness, model } = backend;
      const health = await harness.checkHealth();
      if (!health.available) {
        problem(`The ${harness.name} backend cannot be used: ${health.error}`);
      } else {
        console.log(chalk.green(`✓ Agent backend: ${harness.name} (${health.version ?? "ready"})`));
        if (health.defaultModelAvailable) {
          console.log(chalk.green(`✓ Model: ${model}`));
        } else {
          problem(
            `The model "${model}" is not offered to you. On offer: ${health.models.slice(0, 8).join(", ") || "none listed"}.`
          );
        }
        if (harness instanceof AgyHarness && !health.models.some((m) => m.includes("neon"))) {
          logDim(`  ${NEON_HELP}`);
        }
      }
    }

    console.log(
      isComposioConfigured()
        ? chalk.green(`✓ GitHub access: ${(await resolveGitHubAccess()).label}.`)
        : chalk.dim(
            "  GitHub access: public API. Set COMPOSIO_API_KEY and run `software-factory connect` to raise pull requests and use `watch`."
          )
    );

    if (ready) {
      console.log(
        chalk.bold("\nReady. Try: ") + "software-factory solve <owner/repo> --issue <number>"
      );
    } else {
      console.log(chalk.bold("\nFix the lines marked ✗ and run `software-factory doctor` again."));
      process.exitCode = 1;
    }
  });

program
  .command("onboard <repo>")
  .description(
    "Work out how to install and test a repo, prove it in a clean copy, and mine cases"
  )
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model to use (the default depends on the backend)")
  .option("-n, --cases <number>", "Number of cases to mine from the repo's history", "5")
  .option("--skip-verify", "Do not prove the test command in a clean copy first")
  .option("--skip-mine", "Skip mining cases from the repo's history")
  .option("--issues-only", "Only keep cases whose task text is the real GitHub issue the PR closed")
  .option("--allow-underspecified", ALLOW_UNDERSPECIFIED_HELP)
  .option("--scan <number>", "How many recent commits to scan for cases (default 80, or 400 with --issues-only)")
  .option(
    "--synthesize-issues",
    "Have the model write issue text from the hidden tests (not recommended: leaks expected outputs)"
  )
  .action(
    async (
      repo: string,
      opts: MineFlags & {
        model?: string;
        cases: string;
        skipVerify?: boolean;
        skipMine?: boolean;
      }
    ) => {
      const { harness, model } = await resolveHarness(opts);
      const { repoPath, repoName } = await resolveRepoPath(repo);

      const res = await runAutoOnboard({
        repoPath,
        repoName,
        harness,
        model,
        skipVerify: opts.skipVerify,
        onLog: (m) => console.log(chalk.dim(m)),
      });

      console.log("\n" + renderProfileCard(res.profile));

      if (!opts.skipMine && res.profile.verified) {
        const suite = await mineCases(repoPath, harness, model, opts);
        console.log(
          chalk.green(
            `\n✓ Onboarded ${repoName} with ${suite.cases.length} validated case(s).`
          )
        );
        console.log(
          chalk.dim(`Next: run \`software-factory benchmark ${repo}\` to get the scorecard.`)
        );
      } else if (!res.profile.verified) {
        console.log(
          chalk.yellow(
            `\n! The test command could not be proven. Fix .factory/profile.json or install the missing tools, then run this again.`
          )
        );
      }
    }
  );

program
  .command("mine <repo>")
  .description(
    "Mine cases from an onboarded repo's history without running them (no model cost)"
  )
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model slug (only used with --synthesize-issues)")
  .option("-n, --cases <number>", "Number of cases to mine", "5")
  .option("--issues-only", "Only keep cases whose task text is the real GitHub issue the PR closed")
  .option("--allow-underspecified", ALLOW_UNDERSPECIFIED_HELP)
  .option("--scan <number>", "How many recent commits to scan (default 80, or 400 with --issues-only)")
  .option(
    "--synthesize-issues",
    "Have the model write issue text from the hidden tests (not recommended: leaks expected outputs)"
  )
  .action(
    async (
      repo: string,
      opts: MineFlags & { model?: string }
    ) => {
      const { repoPath } = await resolveRepoPath(repo);
      // Mining calls a model only when asked to write issue text, so a missing backend is fine
      const { harness, model } = await resolveHarness(opts, Boolean(opts.synthesizeIssues));
      if (!(await new FactoryStore(repoPath).exists())) {
        throw new Error(
          `Repository "${repo}" is not onboarded yet. Run \`software-factory onboard ${repo}\` first.`
        );
      }
      const suite = await mineCases(repoPath, harness, model, opts);
      for (const c of suite.cases) {
        console.log(
          `  ${c.id}  ${chalk.cyan(c.problem_source.padEnd(6))}  ${c.title.slice(0, 70)}${c.source_url ? chalk.dim(`  ${c.source_url}`) : ""}`
        );
      }
    }
  );

program
  .command("benchmark <repo>")
  .description(
    "Run the agent on the mined cases and grade each fix against the maintainers' held-back tests"
  )
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Solver model slug")
  .option("--judge-model <slug>", "Independent judge model slug (defaults to solver model)")
  .option("-n, --cases <number>", "Max number of cases to run")
  .option("--case <ids>", "Only run these case ids (comma-separated, e.g. tt-7996a89c,tt-90a2973f)")
  .option("--mine", "Re-mine cases from the repo's history first")
  .option("--issues-only", "Only use cases whose task text is the real GitHub issue the PR closed")
  .option("--allow-underspecified", `With --mine: ${ALLOW_UNDERSPECIFIED_HELP}`)
  .option("--scan <number>", "With --mine: how many recent commits to scan (default 80, or 400 with --issues-only)")
  .option(
    "--synthesize-issues",
    "With --mine: have the model write issue text from the hidden tests (not recommended)"
  )
  .action(
    async (
      repo: string,
      opts: MineFlags & {
        model?: string;
        judgeModel?: string;
        case?: string;
        mine?: boolean;
      }
    ) => {
      const { harness, model } = await resolveHarness(opts);
      const { repoPath } = await resolveRepoPath(repo);
      const store = new FactoryStore(repoPath);

      if (!(await store.exists())) {
        throw new Error(
          `Repository "${repo}" is not onboarded yet. Run \`software-factory onboard ${repo}\` first.`
        );
      }

      if (opts.mine) {
        await mineCases(repoPath, harness, model, opts);
      }

      await benchmarkRepo(repoPath, harness, model, opts);
    }
  );

program
  .command("evolve <repo>")
  .description(
    "Experimental: edit .factory/taste.md from failed cases and keep an edit only if the score goes up"
  )
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model slug")
  .option("-g, --generations <number>", "How many rounds of edits to try", "2")
  .option("-n, --cases <number>", "Use at most this many cases")
  .option("--min-improvement <number>", "Smallest score gain that counts as an improvement", "0.5")
  .action(
    async (
      repo: string,
      opts: {
        model?: string;
        generations: string;
        cases?: string;
        minImprovement: string;
      }
    ) => {
      const { harness, model } = await resolveHarness(opts);
      const { repoPath } = await resolveRepoPath(repo);

      const res = await runSelfEvolution({
        repoPath,
        harness,
        model,
        generations: Number.parseInt(opts.generations, 10) || 2,
        maxCases: opts.cases ? Number.parseInt(opts.cases, 10) : undefined,
        minImprovement: Number.parseFloat(opts.minImprovement) || 0.5,
        onLog: (m) => console.log(m),
      });

      console.log(renderScorecard(res.finalReport));
      const store = new FactoryStore(repoPath);
      const trajectory = renderEvolutionTrajectory(await store.loadEvolutionLog());
      if (trajectory) console.log(trajectory);
    }
  );

program
  .command("learn <repo>")
  .description(
    "Experimental: learn conventions from what maintainers changed in an agent's draft before merging"
  )
  .requiredOption("--agent-ref <sha>", "Git ref of the agent's draft")
  .requiredOption("--merged-ref <sha>", "Git ref of the version the maintainers merged")
  .option("--harness <name>", HARNESS_HELP)
  .option("--no-sandbox", NO_SANDBOX_HELP)
  .option("-m, --model <slug>", "Model slug")
  .action(
    async (
      repo: string,
      opts: {
        agentRef: string;
        mergedRef: string;
        model?: string;
      }
    ) => {
      const { harness, model } = await resolveHarness(opts);
      const { repoPath } = await resolveRepoPath(repo);

      const res = await learnFromMaintainerDiff({
        repoPath,
        agentRef: opts.agentRef,
        mergedRef: opts.mergedRef,
        harness,
        model,
        onLog: (m) => console.log(chalk.dim(m)),
      });

      console.log(chalk.green(`\n✓ Learned, now at gen-${res.generation}: ${res.summary}`));
      for (const rule of res.extractedRules) {
        console.log(chalk.cyan(`  + ${rule}`));
      }
    }
  );

program
  .command("status <repo>")
  .description("Show a repo's saved profile and its latest scorecard")
  .action(async (repo: string) => {
    const { repoPath } = await resolveRepoPath(repo);
    const store = new FactoryStore(repoPath);
    if (!(await store.exists())) {
      console.log(chalk.yellow(`No .factory/ found in ${repoPath}. Run \`software-factory onboard ${repo}\`.`));
      return;
    }
    const profile = await store.loadProfile();
    console.log(renderProfileCard(profile));
    const latest = await store.loadLatestReport();
    if (latest) {
      console.log(renderScorecard(latest));
    }
    const trajectory = renderEvolutionTrajectory(await store.loadEvolutionLog());
    if (trajectory) console.log(trajectory);
  });

program
  .parseAsync(process.argv)
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(chalk.red(`\nError: ${msg}`));
    process.exitCode = 1;
  });
