import fs from "node:fs/promises";
import path from "node:path";
import { getGitHubSlug } from "../benchmark/issue-source.js";
import type { ComposioGateway } from "../github/composio.js";
import { FactoryStore } from "../storage/factory-store.js";
import { applyPatch, createTimeTravelSandbox, git } from "../utils/git.js";
import type { SolveResult } from "./solve.js";

/** Where a saved fix ended up once it was raised as a pull request. Stored in `report.json`. */
export interface OpenedPullRequest {
  url: string;
  number: number;
  /** The repo the branch was pushed to: the repo itself, or the user's fork. */
  head_repo: string;
  branch: string;
}

export type SavedSolution = SolveResult & {
  pull_request?: OpenedPullRequest;
  /** The comment kept on the issue, when the run was asked to comment. */
  issue_comment?: { id: number; url: string };
};

interface PlannedFile {
  path: string;
  /** Git file mode. Only set for files that still exist after the change. */
  mode?: "100644" | "100755" | "120000";
  /** Base64 of the file's bytes, or of the link target for a symlink. Absent when deleted. */
  content?: string;
}

/** Everything needed to raise a saved fix as a pull request, worked out before anything is sent. */
export interface PullRequestPlan {
  slug: string;
  issueNumber: number | null;
  title: string;
  body: string;
  branch: string;
  baseSha: string;
  /** Branch the pull request targets. */
  baseBranch: string;
  /** GitHub login the pull request will be opened as. */
  login: string;
  /** True when the account can push to the repo, so no fork is needed. */
  canPush: boolean;
  /**
   * Set when the repo will not take a pull request from this account, with the reason.
   * Some repos only accept pull requests from collaborators.
   */
  blocked: string | null;
  files: PlannedFile[];
  solutionDir: string;
}

/** The newest saved solution for an issue that could be raised as a pull request. */
export async function findLatestSolution(
  repoPath: string,
  issueNumber: number
): Promise<string | null> {
  const root = path.join(new FactoryStore(repoPath).factoryDir, "solutions");
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const found: Array<{ dir: string; modified: number }> = [];
  for (const name of names) {
    if (!name.startsWith(`issue-${issueNumber}-`)) continue;
    const dir = path.join(root, name);
    const stat = await fs.stat(path.join(dir, "fix.patch")).catch(() => null);
    if (stat) found.push({ dir, modified: stat.mtimeMs });
  }
  found.sort((a, b) => b.modified - a.modified);
  return found[0]?.dir ?? null;
}

export async function loadSolution(solutionDir: string): Promise<SavedSolution> {
  return JSON.parse(await fs.readFile(path.join(solutionDir, "report.json"), "utf8")) as SavedSolution;
}

type GitHubMethod = "GET" | "POST" | "PATCH";
const succeeded = (status: number) => status >= 200 && status < 300;

function describeRefusal(method: string, endpoint: string, res: { status: number; data: unknown }): string {
  const data = res.data as { message?: unknown; errors?: unknown } | null;
  const detail = [data?.message, data?.errors ? JSON.stringify(data.errors) : ""].filter(Boolean).join(" ");
  return `GitHub said no to ${method} ${endpoint} (${res.status})${detail ? `: ${detail}` : ""}`;
}

async function call(
  gateway: ComposioGateway,
  accountId: string,
  method: GitHubMethod,
  endpoint: string,
  body?: unknown
): Promise<Record<string, any>> {
  const res = await gateway.githubRequest(accountId, method, endpoint, body);
  if (!succeeded(res.status)) throw new Error(describeRefusal(method, endpoint, res));
  return (res.data ?? {}) as Record<string, any>;
}

/**
 * Reads a saved solution and works out the pull request it would become. This only reads:
 * it looks up who the account is and what it may do, and nothing is created on GitHub.
 */
export async function planPullRequest(params: {
  repoPath: string;
  solutionDir: string;
  gateway: ComposioGateway;
  accountId: string;
  title?: string;
  baseBranch?: string;
}): Promise<PullRequestPlan> {
  const report = await loadSolution(params.solutionDir);
  if (report.pull_request) {
    throw new Error(`This fix was already raised as ${report.pull_request.url}.`);
  }
  if (report.status !== "verified" && report.status !== "unproven") {
    throw new Error(`This result is "${report.status}", so there is nothing sound to raise.`);
  }
  const slug = await getGitHubSlug(params.repoPath);
  if (!slug) throw new Error("This repo has no GitHub remote.");

  const patch = await fs.readFile(path.join(params.solutionDir, "fix.patch"), "utf8");
  const body = await fs.readFile(path.join(params.solutionDir, "PR_BODY.md"), "utf8");

  // The files as they are with the fix applied, read from a clean copy
  const files: PlannedFile[] = [];
  const { sandboxDir, cleanup } = await createTimeTravelSandbox(params.repoPath, report.base_sha);
  try {
    const applied = await applyPatch(sandboxDir, patch);
    if (applied.exitCode !== 0) {
      throw new Error(`The saved patch no longer applies: ${applied.stderr || applied.stdout}`);
    }
    for (const file of report.changed_files) {
      const full = path.join(sandboxDir, file);
      const stat = await fs.lstat(full).catch(() => null);
      if (!stat) {
        files.push({ path: file });
      } else if (stat.isSymbolicLink()) {
        files.push({
          path: file,
          mode: "120000",
          content: Buffer.from(await fs.readlink(full)).toString("base64"),
        });
      } else {
        files.push({
          path: file,
          mode: stat.mode & 0o111 ? "100755" : "100644",
          content: (await fs.readFile(full)).toString("base64"),
        });
      }
    }
  } finally {
    await cleanup();
  }

  const user = await call(params.gateway, params.accountId, "GET", "/user");
  const repo = await call(params.gateway, params.accountId, "GET", `/repos/${slug}`);
  return {
    slug,
    issueNumber: report.issue.number,
    title: params.title?.trim() || `Fix: ${report.issue.title}`,
    body,
    // The run id keeps the branch name unique, so an earlier attempt is never overwritten
    branch: `software-factory/${path.basename(params.solutionDir)}`,
    baseSha: report.base_sha,
    baseBranch: params.baseBranch || String(repo.default_branch ?? "main"),
    login: String(user.login),
    canPush: repo.permissions?.push === true,
    blocked:
      repo.pull_request_creation_policy === "collaborators_only" && repo.permissions?.push !== true
        ? `${slug} only takes pull requests from collaborators, and ${String(user.login)} does not have write access there. Ask a maintainer for access to raise this one.`
        : null,
    files,
    solutionDir: params.solutionDir,
  };
}

/**
 * Raises the planned pull request, as a draft, from the connected GitHub account.
 *
 * Everything goes through GitHub's API, so no git credentials are needed on this machine.
 * The branch goes to the repo itself when the account may push there, and otherwise to the
 * account's fork, which is created if it does not exist. Only call this after the user has
 * said yes: it is the one place in this tool that publishes anything.
 */
export async function openPullRequest(params: {
  gateway: ComposioGateway;
  accountId: string;
  plan: PullRequestPlan;
  /** Pause between checks while GitHub prepares a new fork. */
  pollDelayMs?: number;
}): Promise<OpenedPullRequest> {
  const { gateway, accountId, plan } = params;
  const send = (method: GitHubMethod, endpoint: string, body?: unknown) =>
    gateway.githubRequest(accountId, method, endpoint, body);
  const api = async (method: GitHubMethod, endpoint: string, body?: unknown) => {
    const res = await send(method, endpoint, body);
    if (!succeeded(res.status)) throw new Error(describeRefusal(method, endpoint, res));
    return (res.data ?? {}) as Record<string, any>;
  };

  let headRepo = plan.slug;
  if (!plan.canPush) {
    // Returns the existing fork if the account already has one
    const fork = await api("POST", `/repos/${plan.slug}/forks`, {});
    headRepo = String(fork.full_name);
    // A new fork takes a moment to fill, and an old one may be behind the repo
    let ready = false;
    for (let attempt = 0; attempt < 20 && !ready; attempt++) {
      const seen = await gateway.githubRequest(
        accountId,
        "GET",
        `/repos/${headRepo}/git/commits/${plan.baseSha}`
      );
      ready = seen.status >= 200 && seen.status < 300;
      if (!ready) await new Promise((r) => setTimeout(r, params.pollDelayMs ?? 3000));
    }
    if (!ready) {
      throw new Error(
        `Your fork ${headRepo} does not have the commit this fix starts from. Sync the fork with ${plan.slug} on GitHub and run this again.`
      );
    }
  }

  const tree: Array<Record<string, unknown>> = [];
  for (const file of plan.files) {
    if (file.content === undefined) {
      tree.push({ path: file.path, mode: "100644", type: "blob", sha: null });
      continue;
    }
    const blob = await api("POST", `/repos/${headRepo}/git/blobs`, {
      content: file.content,
      encoding: "base64",
    });
    tree.push({ path: file.path, mode: file.mode, type: "blob", sha: blob.sha });
  }
  const base = await api("GET", `/repos/${headRepo}/git/commits/${plan.baseSha}`);
  const newTree = await api("POST", `/repos/${headRepo}/git/trees`, {
    base_tree: base.tree.sha,
    tree,
  });
  const closes = plan.issueNumber ? `\n\nFixes #${plan.issueNumber}.` : "";
  const commit = await api("POST", `/repos/${headRepo}/git/commits`, {
    message: `${plan.title}${closes}`,
    tree: newTree.sha,
    parents: [plan.baseSha],
  });
  const newBranch = await send("POST", `/repos/${headRepo}/git/refs`, {
    ref: `refs/heads/${plan.branch}`,
    sha: commit.sha,
  });
  if (newBranch.status === 422) {
    // The branch is there from an earlier try that did not get as far as the pull request
    await api("PATCH", `/repos/${headRepo}/git/refs/heads/${plan.branch}`, {
      sha: commit.sha,
      force: true,
    });
  } else if (!succeeded(newBranch.status)) {
    throw new Error(describeRefusal("POST", `/repos/${headRepo}/git/refs`, newBranch));
  }

  // A fork can live under an organisation, so the owner comes from the fork's own name
  const head = headRepo === plan.slug ? plan.branch : `${headRepo.split("/")[0]}:${plan.branch}`;
  const created = await send("POST", `/repos/${plan.slug}/pulls`, {
    title: plan.title,
    body: plan.body,
    head,
    base: plan.baseBranch,
    draft: true,
    maintainer_can_modify: true,
  });
  if (!succeeded(created.status)) {
    throw new Error(
      `${describeRefusal("POST", `/repos/${plan.slug}/pulls`, created)}\n` +
        `The branch is pushed to ${headRepo}, so the work is not lost. If ${plan.slug} takes pull requests from you, open it here: ` +
        `https://github.com/${plan.slug}/compare/${plan.baseBranch}...${head}?expand=1`
    );
  }
  const pr = (created.data ?? {}) as Record<string, any>;

  const opened: OpenedPullRequest = {
    url: String(pr.html_url),
    number: Number(pr.number),
    head_repo: headRepo,
    branch: plan.branch,
  };
  // Remember it, so the same fix is not raised twice
  const report = await loadSolution(plan.solutionDir);
  report.pull_request = opened;
  await fs.writeFile(
    path.join(plan.solutionDir, "report.json"),
    JSON.stringify(report, null, 2),
    "utf8"
  );
  return opened;
}
