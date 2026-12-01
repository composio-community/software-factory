import { spawn } from "node:child_process";
import { Composio } from "@composio/core";

/**
 * GitHub access through the Composio developer platform.
 *
 * The only setup is a `COMPOSIO_API_KEY`. With it this module can connect a GitHub account
 * (a hosted Connect Link, no token ever touches this machine), make GitHub API calls as that
 * account, and receive an event whenever a new issue appears in a repo.
 */

export const NEW_ISSUE_TRIGGER = "GITHUB_ISSUE_CREATED_TRIGGER";

export function isComposioConfigured(): boolean {
  return Boolean(process.env.COMPOSIO_API_KEY);
}

/**
 * Connections in Composio belong to a user id. This tool acts for one person, the owner of
 * the API key, so one stable id is enough. Override it to keep several identities apart.
 */
export function composioUserId(): string {
  return process.env.COMPOSIO_USER_ID || "software-factory";
}

export interface GitHubResponse {
  status: number;
  data: unknown;
}

export interface NewIssueEvent {
  number: number;
  title: string;
  isPullRequest: boolean;
  labels: string[];
}

/** The few Composio operations this tool needs. Kept narrow so tests can stand in for it. */
export interface ComposioGateway {
  /** Id of an active GitHub connection for this user, or null if there is none yet. */
  findGitHubAccount(): Promise<string | null>;
  /** Starts a new GitHub connection and returns the link to open plus a way to wait for it. */
  startGitHubConnection(): Promise<{
    url: string;
    wait: (timeoutMs: number) => Promise<string>;
  }>;
  githubRequest(
    accountId: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    endpoint: string,
    body?: unknown
  ): Promise<GitHubResponse>;
  /** Creates (or reuses) the new-issue trigger for a repo and returns its id. */
  createNewIssueTrigger(config: {
    owner: string;
    repo: string;
    labels?: string;
  }): Promise<string>;
  /** Streams events for one trigger. Resolves to a function that stops the stream. */
  subscribeToNewIssues(
    triggerId: string,
    onEvent: (event: NewIssueEvent) => void,
    onError: (message: string) => void
  ): Promise<() => Promise<void>>;
  /** Deletes a trigger so it stops checking GitHub. */
  removeTrigger(triggerId: string): Promise<void>;
}

/** Turns a trigger payload into the fields we use, or null if it is not a usable issue event. */
export function parseNewIssuePayload(payload: unknown): NewIssueEvent | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  const number = Number(p.number);
  if (!Number.isInteger(number) || number <= 0) return null;
  const labels = Array.isArray(p.labels)
    ? p.labels
        .map((label) =>
          typeof label === "string" ? label : String((label as { name?: unknown })?.name ?? "")
        )
        .filter(Boolean)
    : [];
  return {
    number,
    title: typeof p.title === "string" ? p.title : "",
    isPullRequest: p.is_pull_request === true,
    labels,
  };
}

export function createComposioGateway(): ComposioGateway {
  if (!isComposioConfigured()) {
    throw new Error("COMPOSIO_API_KEY is not set. Add it to .env or your shell.");
  }
  // Usage analytics are off: this is a tool people run on their own machines
  const composio = new Composio({ allowTracking: false });
  const userId = composioUserId();

  return {
    async findGitHubAccount() {
      const res = await composio.connectedAccounts.list({
        userIds: [userId],
        toolkitSlugs: ["github"],
        statuses: ["ACTIVE"],
      });
      return res.items[0]?.id ?? null;
    },

    async startGitHubConnection() {
      const session = await composio.create(userId, { toolkits: ["github"] });
      const connection = await session.authorize("github");
      if (!connection.redirectUrl) {
        throw new Error("Composio did not return a link to connect GitHub.");
      }
      return {
        url: connection.redirectUrl,
        wait: async (timeoutMs) => (await connection.waitForConnection(timeoutMs)).id,
      };
    },

    async githubRequest(accountId, method, endpoint, body) {
      const res = await composio.tools.proxyExecute({
        userId,
        connectedAccountId: accountId,
        endpoint,
        method,
        ...(body === undefined ? {} : { body }),
      });
      return { status: Number(res.status), data: res.data };
    },

    async createNewIssueTrigger(config) {
      const created = await composio.triggers.create(userId, NEW_ISSUE_TRIGGER, {
        triggerConfig: {
          owner: config.owner,
          repo: config.repo,
          ...(config.labels ? { labels: config.labels } : {}),
        },
      });
      return created.triggerId;
    },

    async subscribeToNewIssues(triggerId, onEvent, onError) {
      await composio.triggers.subscribe(
        (data) => {
          const event = parseNewIssuePayload(data.payload);
          if (event) onEvent(event);
        },
        { triggerId },
        (error) => onError(JSON.stringify(error))
      );
      return () => composio.triggers.unsubscribe();
    },

    async removeTrigger(triggerId) {
      await composio.triggers.delete(triggerId);
    },
  };
}

function openInBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd as string, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The link is always printed as well, so a missing opener is not fatal
  }
}

/**
 * Makes sure this API key's user has a GitHub account connected. If one is already active
 * nothing happens; otherwise it prints a Connect Link, opens it, and waits for it to finish.
 */
export async function ensureGitHubConnection(options: {
  gateway: ComposioGateway;
  onLink?: (url: string) => void;
  openBrowser?: boolean;
  timeoutSeconds?: number;
}): Promise<{ accountId: string; alreadyConnected: boolean }> {
  const existing = await options.gateway.findGitHubAccount();
  if (existing) return { accountId: existing, alreadyConnected: true };

  const connection = await options.gateway.startGitHubConnection();
  options.onLink?.(connection.url);
  if (options.openBrowser !== false) openInBrowser(connection.url);
  const accountId = await connection.wait((options.timeoutSeconds ?? 300) * 1000);
  return { accountId, alreadyConnected: false };
}
