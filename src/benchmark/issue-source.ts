import { execCmd, git } from "../utils/git.js";
import type { ProblemSource } from "../types.js";

/**
 * Where the task text for a benchmark case comes from.
 *
 * - "issue":  the GitHub issue the merged PR closed. Written by a user before the fix existed,
 *             so it is the only source that does not describe the solution.
 * - "pr":     the merged PR's own title and description. Real text, but written by the author
 *             of the fix, so it often explains (or contains) the solution.
 * - "commit": the commit message. Used when the repo is not on GitHub or the lookup fails.
 */
export interface ResolvedProblem {
  source: ProblemSource;
  title: string;
  problem_statement: string;
  url: string | null;
}

export type FetchJson = (apiPath: string) => Promise<unknown | null>;

const MAX_BODY_CHARS = 8000;

const CLOSING_KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s+(?:https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)|#(\d+))/gi;

export function parseGitHubSlug(remoteUrl: string): string | null {
  const match = remoteUrl
    .trim()
    .match(/github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return match ? `${match[1]}/${match[2]}` : null;
}

export async function getGitHubSlug(repoPath: string): Promise<string | null> {
  const res = await git(["remote", "get-url", "origin"], repoPath);
  if (res.exitCode !== 0) return null;
  return parseGitHubSlug(res.stdout);
}

/** Issue numbers a PR or commit message says it closes, in the order they appear. */
export function findClosingIssueNumbers(text: string, slug: string): number[] {
  const found: number[] = [];
  for (const m of text.matchAll(CLOSING_KEYWORD_RE)) {
    const [, owner, repo, urlNumber, hashNumber] = m;
    if (urlNumber) {
      // Ignore issues that live in a different repository
      if (`${owner}/${repo}`.toLowerCase() !== slug.toLowerCase()) continue;
      found.push(Number(urlNumber));
    } else if (hashNumber) {
      found.push(Number(hashNumber));
    }
  }
  return [...new Set(found)];
}

export function cleanBody(body: string | null | undefined): string {
  const stripped = (body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
  return stripped.length > MAX_BODY_CHARS
    ? `${stripped.slice(0, MAX_BODY_CHARS)}\n... [truncated]`
    : stripped;
}

let cachedToken: string | null | undefined;

async function getGitHubToken(): Promise<string | null> {
  if (cachedToken !== undefined) return cachedToken;
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (fromEnv) {
    cachedToken = fromEnv;
    return cachedToken;
  }
  // Fall back to the GitHub CLI's login if it is installed. Without any token the
  // public API still works, but only for about 60 requests an hour.
  const res = await execCmd("gh auth token", { cwd: process.cwd(), timeoutSeconds: 10 });
  cachedToken = res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : null;
  return cachedToken;
}

export const fetchGitHubJson: FetchJson = async (apiPath) => {
  const token = await getGitHubToken();
  try {
    const res = await fetch(`https://api.github.com${apiPath}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "software-factory",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
};

interface GitHubPull {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  merged_at: string | null;
}

interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  pull_request?: unknown;
}

function commitProblem(subject: string, body: string): ResolvedProblem {
  return {
    source: "commit",
    title: subject,
    problem_statement: [subject, body].filter(Boolean).join("\n\n"),
    url: null,
  };
}

/**
 * Finds the real, human-written task text for a historical commit.
 * Prefers the issue the PR closed, then the PR description, then the commit message.
 */
export async function resolveProblemSource(params: {
  slug: string | null;
  sha: string;
  subject: string;
  body: string;
  fetchJson?: FetchJson;
}): Promise<ResolvedProblem> {
  const { slug, sha, subject, body } = params;
  const fetchJson = params.fetchJson ?? fetchGitHubJson;
  if (!slug) return commitProblem(subject, body);

  const pulls = (await fetchJson(`/repos/${slug}/commits/${sha}/pulls`)) as
    | GitHubPull[]
    | null;
  const pull = Array.isArray(pulls)
    ? (pulls.find((p) => p.merged_at) ?? pulls[0])
    : undefined;

  const linkText = [pull?.body ?? "", subject, body].join("\n");
  for (const issueNumber of findClosingIssueNumbers(linkText, slug)) {
    if (pull && issueNumber === pull.number) continue;
    const issue = (await fetchJson(`/repos/${slug}/issues/${issueNumber}`)) as
      | GitHubIssue
      | null;
    // The issues endpoint also returns pull requests; those are not user-written issues
    if (!issue || issue.pull_request || !issue.title) continue;
    return {
      source: "issue",
      title: issue.title,
      problem_statement: cleanBody(issue.body) || issue.title,
      url: issue.html_url,
    };
  }

  if (pull?.title) {
    return {
      source: "pr",
      title: pull.title,
      problem_statement: cleanBody(pull.body) || pull.title,
      url: pull.html_url,
    };
  }

  return commitProblem(subject, body);
}
