import type { ComposioGateway, NewIssueEvent } from "../github/composio.js";
import type { SolveResult } from "../solve/solve.js";

export interface WatchOptions {
  /** `owner/repo` on GitHub. */
  slug: string;
  /**
   * Only issues carrying this label are worked. Leave it out to work every new issue, for
   * repos that do not use labels.
   */
  label?: string;
  /** Stop after this many issues have been worked, so an open-ended watch has a spend ceiling. */
  limit: number;
  gateway: ComposioGateway;
  solve: (issueNumber: number) => Promise<SolveResult>;
  onLog?: (msg: string) => void;
  onResult?: (issueNumber: number, result: SolveResult) => void;
  /** Lets a caller (Ctrl+C, or a test) end the watch early. */
  signal?: AbortSignal;
}

export interface WatchSummary {
  handled: Array<{ issue: number; status: SolveResult["status"] | "error" }>;
  skipped: number;
}

/**
 * Waits for new issues in a repo and works each one with `solve`, one at a time. With a
 * label, only issues that carry it are worked.
 *
 * The event comes from a Composio trigger that checks GitHub on a schedule, so a new issue
 * is picked up within a couple of minutes. Issues are never worked twice in one watch,
 * pull requests are ignored, and the label is checked again here in case the trigger's
 * own filter is ever loosened.
 */
export async function watchRepo(options: WatchOptions): Promise<WatchSummary> {
  const log = options.onLog ?? (() => {});
  const [owner, repo] = options.slug.split("/");
  if (!owner || !repo) throw new Error(`"${options.slug}" is not an owner/repo name.`);
  const label = options.label?.trim() || undefined;

  const summary: WatchSummary = { handled: [], skipped: 0 };
  const seen = new Set<number>();
  const queue: NewIssueEvent[] = [];
  let wake: () => void = () => {};
  const wanted = label?.toLowerCase();

  const triggerId = await options.gateway.createNewIssueTrigger({
    owner,
    repo,
    ...(label ? { labels: label } : {}),
  });
  log(
    `Watching ${options.slug} for ${label ? `new issues labelled "${label}"` : "every new issue"} (trigger ${triggerId}).`
  );

  const stop = await options.gateway.subscribeToNewIssues(
    triggerId,
    (event) => {
      const hasLabel = !wanted || event.labels.some((l) => l.toLowerCase() === wanted);
      if (event.isPullRequest || !hasLabel || seen.has(event.number)) {
        summary.skipped++;
        return;
      }
      seen.add(event.number);
      queue.push(event);
      wake();
    },
    (message) => log(`Trigger stream problem: ${message}`)
  );

  const aborted = () => options.signal?.aborted === true;
  const onAbort = () => wake();
  options.signal?.addEventListener("abort", onAbort);

  try {
    while (summary.handled.length < options.limit && !aborted()) {
      const next = queue.shift();
      if (!next) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      log(`\nNew issue #${next.number}: ${next.title}`);
      try {
        const result = await options.solve(next.number);
        summary.handled.push({ issue: next.number, status: result.status });
        options.onResult?.(next.number, result);
      } catch (err) {
        summary.handled.push({ issue: next.number, status: "error" });
        log(`  Could not work #${next.number}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (summary.handled.length >= options.limit) {
      log(`\nReached the limit of ${options.limit} issue(s). Stopping.`);
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await stop().catch(() => {});
    // Nothing listens once the watch ends, so the trigger would only keep checking GitHub for no one
    await options.gateway.removeTrigger(triggerId).catch(() => {});
  }
  return summary;
}
