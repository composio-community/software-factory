import { fetchGitHubJson, type FetchJson } from "../benchmark/issue-source.js";
import {
  createComposioGateway,
  isComposioConfigured,
  type ComposioGateway,
} from "./composio.js";

/**
 * Reads a GitHub REST path as the connected account, through Composio's proxy.
 * The reply is GitHub's own JSON, so callers do not care which route was used.
 */
export function composioFetchJson(gateway: ComposioGateway, accountId: string): FetchJson {
  return async (apiPath) => {
    try {
      const res = await gateway.githubRequest(accountId, "GET", apiPath);
      if (res.status < 200 || res.status >= 300) return null;
      return res.data ?? null;
    } catch {
      return null;
    }
  };
}

export interface GitHubAccess {
  fetchJson: FetchJson;
  /** Shown to the user so it is clear whose credentials are in use. */
  label: string;
}

/**
 * Picks how to talk to GitHub. With a Composio API key and a connected GitHub account,
 * calls go through that account. Any lookup Composio cannot answer falls back to GitHub's
 * public API (a token, the `gh` login, or anonymous access), so read-only work never stops
 * for want of setup.
 */
export async function resolveGitHubAccess(options?: {
  gateway?: ComposioGateway | null;
  fallback?: FetchJson;
}): Promise<GitHubAccess> {
  const fallback = options?.fallback ?? fetchGitHubJson;
  const publicOnly = (hint: string): GitHubAccess => ({
    fetchJson: fallback,
    label: `GitHub public API (${hint})`,
  });

  let gateway = options?.gateway;
  if (gateway === undefined) {
    if (!isComposioConfigured()) {
      return publicOnly("set COMPOSIO_API_KEY and run `software-factory connect` to use your own GitHub access");
    }
    gateway = createComposioGateway();
  }
  if (!gateway) return publicOnly("no Composio API key");

  let accountId: string | null = null;
  try {
    accountId = await gateway.findGitHubAccount();
  } catch {
    return publicOnly("Composio could not be reached");
  }
  if (!accountId) {
    return publicOnly("run `software-factory connect` to connect GitHub through Composio");
  }

  const viaComposio = composioFetchJson(gateway, accountId);
  return {
    fetchJson: async (apiPath) => (await viaComposio(apiPath)) ?? (await fallback(apiPath)),
    label: "your GitHub account, connected through Composio",
  };
}
