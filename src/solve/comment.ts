import fs from "node:fs/promises";
import path from "node:path";
import type { ComposioGateway } from "../github/composio.js";
import type { OpenedPullRequest } from "./open-pr.js";
import type { SolveResult } from "./solve.js";

const PROJECT_URL = "https://github.com/composio-community/software-factory";
const FOOTER = `<sub>Automated comment from an AI coding agent, run with [Software Factory](${PROJECT_URL}).</sub>`;

/** The comment this tool keeps on an issue. Saved in `report.json` so `pr` can update it later. */
export interface IssueComment {
  id: number;
  url: string;
}

export type CommentState =
  | { phase: "working" }
  | { phase: "done"; result: SolveResult; pullRequest?: OpenedPullRequest }
  | { phase: "stopped"; message: string };

/** The text of the comment for each stage of a run. One comment is posted and then edited. */
export function buildIssueComment(state: CommentState): string {
  const lines: string[] = [];
  if (state.phase === "working") {
    lines.push("Looking into this now. I'll update this comment with what I find.");
  } else if (state.phase === "stopped") {
    lines.push(`I started on this and had to stop: ${state.message}`);
  } else {
    const { result, pullRequest } = state;
    const files = result.changed_files.map((f) => `\`${f}\``).join(", ");
    switch (result.status) {
      case "verified":
        lines.push(
          "I have a fix for this. The repo's checks pass with it, and the tests it adds do not pass without it.",
          "",
          `Files changed: ${files}`
        );
        break;
      case "unproven":
        lines.push(
          "I have a possible fix for this. The repo's checks pass with it, but no test shows the problem existed, so please treat it as unproven.",
          "",
          `Files changed: ${files}`
        );
        break;
      case "covered": {
        const good = result.existing_prs.filter((pr) => pr.good_enough).map((pr) => `#${pr.number}`);
        lines.push(
          `${good.join(" and ")} already ${good.length === 1 ? "fixes" : "fix"} this by the checks I would run on my own fix: the repo's checks pass with ${good.length === 1 ? "it" : "each"}, and the tests ${good.length === 1 ? "it adds" : "they add"} do not pass without the change.`,
          "",
          "I did not write another fix."
        );
        break;
      }
      case "blocked":
        lines.push(
          "I could not work on this, because the repo could not be set up for testing.",
          "",
          result.reasons[0]?.split("\n")[0] ?? ""
        );
        break;
      default:
        lines.push("I worked on this and could not produce a fix that passes the repo's checks.");
    }
    if (pullRequest) {
      lines.push("", `Draft pull request: #${pullRequest.number}`);
    } else if (result.status === "verified" || result.status === "unproven") {
      lines.push("", "It has not been raised as a pull request.");
    }
  }
  return [...lines, "", FOOTER].join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * Keeps one comment on an issue up to date. Posting is a courtesy: if GitHub says no, the
 * run carries on and the problem is only logged.
 */
export function createIssueCommenter(params: {
  gateway: ComposioGateway;
  accountId: string;
  slug: string;
  issueNumber: number;
  /** A comment posted by an earlier run, to carry on editing it. */
  existing?: IssueComment;
  onLog?: (message: string) => void;
}) {
  let comment: IssueComment | null = params.existing ?? null;

  async function show(state: CommentState): Promise<IssueComment | null> {
    const body = buildIssueComment(state);
    try {
      const res = comment
        ? await params.gateway.githubRequest(
            params.accountId,
            "PATCH",
            `/repos/${params.slug}/issues/comments/${comment.id}`,
            { body }
          )
        : await params.gateway.githubRequest(
            params.accountId,
            "POST",
            `/repos/${params.slug}/issues/${params.issueNumber}/comments`,
            { body }
          );
      if (res.status < 200 || res.status >= 300) {
        const message = (res.data as { message?: string } | null)?.message ?? `status ${res.status}`;
        params.onLog?.(`Could not comment on #${params.issueNumber}: ${message}`);
        return comment;
      }
      const data = res.data as { id?: number; html_url?: string } | null;
      if (data?.id) comment = { id: data.id, url: data.html_url ?? "" };
      return comment;
    } catch (err) {
      params.onLog?.(
        `Could not comment on #${params.issueNumber}: ${err instanceof Error ? err.message : String(err)}`
      );
      return comment;
    }
  }

  return {
    /** Posts the "looking into this" comment. */
    working: () => show({ phase: "working" }),
    /** Replaces it with the result, and remembers the comment next to the saved fix. */
    async done(result: SolveResult, pullRequest?: OpenedPullRequest): Promise<void> {
      const shown = await show({ phase: "done", result, pullRequest });
      if (shown && result.output_dir) await rememberComment(result.output_dir, shown);
    },
    /** Replaces it with a note that the run ended early. Says nothing if no comment was posted yet. */
    stopped: (message: string) => (comment ? show({ phase: "stopped", message }) : Promise.resolve(null)),
  };
}

async function rememberComment(solutionDir: string, comment: IssueComment): Promise<void> {
  const file = path.join(solutionDir, "report.json");
  try {
    const report = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
    report.issue_comment = comment;
    await fs.writeFile(file, JSON.stringify(report, null, 2), "utf8");
  } catch {
    // The report is a convenience for later; the comment itself is already on the issue
  }
}
