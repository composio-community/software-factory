import { AgyHarness, NEON_HELP, pickAgyModel } from "./agy.js";
import { DEFAULT_OPENROUTER_MODEL, OpenRouterHarness } from "./openrouter.js";
import type { AgentHarness } from "./types.js";

export const AGY_INSTALL_URL = "https://antigravity.google/docs/getting-started/";

export interface BackendChoice {
  harness: AgentHarness;
  model: string;
  /** Things worth telling the user, such as a fallback that was taken for them. */
  notes: string[];
}

export interface ResolveBackendOptions {
  /** `--harness` from the command line. A flag is a firm choice; the environment is a preference. */
  harness?: string;
  /** `-m` from the command line. Used exactly as given. */
  model?: string;
  sandbox?: boolean;
  /**
   * False for commands that only need a backend for an optional step. They get a backend
   * back even when it is not usable yet, so they do not fail over something they never use.
   */
  required?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Stand-in for the Antigravity CLI, for tests. */
  agyProbe?: { listModels(): Promise<string[]>; isInstalled(): Promise<boolean> };
}

/**
 * Picks the agent backend and model so that a first run works with as little setup as possible.
 *
 * - `agy` (the Antigravity CLI) is the default. With no model chosen it uses Gemini 4 Neon
 *   when the sign-in offers it, and the best model on offer otherwise.
 * - `openrouter` is the other backend and needs only `OPENROUTER_API_KEY`.
 * - When the preferred backend cannot be used and the other one can, the other one is used
 *   and a note says so. A backend named with `--harness` is never swapped for another.
 * - A `FACTORY_MODEL` the backend does not offer is replaced with one it does, with a note.
 *   A model given with `-m` is passed through as it is.
 * - When nothing can work, the error says the step that fixes it.
 */
export async function resolveBackend(options: ResolveBackendOptions = {}): Promise<BackendChoice> {
  const env = options.env ?? process.env;
  const required = options.required !== false;
  const flag = options.harness?.trim().toLowerCase();
  const wanted = (flag || env.FACTORY_HARNESS?.trim() || "agy").toLowerCase();
  const notes: string[] = [];
  const hasOpenRouterKey = Boolean(env.OPENROUTER_API_KEY);

  if (wanted !== "openrouter" && wanted !== "agy" && wanted !== "antigravity") {
    throw new Error(`Unknown harness "${wanted}". Use agy or openrouter.`);
  }

  const useOpenRouter = (): BackendChoice => {
    // A model id written for agy means nothing to OpenRouter, whose ids look like "vendor/model"
    const fromEnv = env.FACTORY_MODEL?.includes("/") ? env.FACTORY_MODEL : undefined;
    const model = options.model ?? fromEnv ?? DEFAULT_OPENROUTER_MODEL;
    return { harness: new OpenRouterHarness({ defaultModel: model }), model, notes };
  };

  const probe = options.agyProbe ?? new AgyHarness();
  const useAgy = (offered: string[]): BackendChoice => {
    // A base id such as "gemini-4-neon" stands for the listed "gemini-4-neon-high" and its siblings
    const isOffered = (id: string) =>
      offered.length === 0 || offered.some((listed) => listed === id || listed.startsWith(`${id}-`));

    let model = options.model?.trim();
    if (model && !isOffered(model)) {
      // Asked for by name, so say no now instead of failing minutes into a run
      throw new Error(
        `The model "${model}" is not offered by agy for this sign-in. On offer: ${offered.join(", ")}.` +
          (/neon/i.test(model) ? `\n${NEON_HELP}` : "")
      );
    }
    if (!model) {
      // An OpenRouter id ("vendor/model") left in the settings means nothing to agy
      const fromEnv = env.FACTORY_MODEL?.trim();
      if (fromEnv && isOffered(fromEnv)) {
        model = fromEnv;
      } else {
        model = pickAgyModel(offered);
        if (fromEnv && !fromEnv.includes("/")) {
          notes.push(
            `FACTORY_MODEL=${fromEnv} is not offered by agy for this sign-in, so ${model} is used. Run \`agy models\` to see what is.`
          );
        }
      }
    }
    return {
      harness: new AgyHarness({ defaultModel: model, useSandbox: options.sandbox !== false }),
      model,
      notes,
    };
  };

  if (wanted === "openrouter") {
    if (hasOpenRouterKey || !required) return useOpenRouter();
    const keyHelp = "OPENROUTER_API_KEY is not set. Add it to .env (get one at https://openrouter.ai/keys).";
    if (flag) throw new Error(keyHelp);
    // No key, and OpenRouter was not insisted on: a signed-in Antigravity CLI will do
    const offered = await probe.listModels();
    if (offered.length > 0) {
      notes.push("OPENROUTER_API_KEY is not set, so the Antigravity CLI you are signed in to is used instead.");
      return useAgy(offered);
    }
    throw new Error(
      `${keyHelp} Or install the Antigravity CLI from ${AGY_INSTALL_URL}, sign in, and remove FACTORY_HARNESS from .env.`
    );
  }

  const offered = await probe.listModels();
  if (offered.length === 0 && required) {
    const installed = await probe.isInstalled();
    const problem = installed
      ? "The Antigravity CLI (agy) is installed but offered no models."
      : "The Antigravity CLI (agy) is not installed.";
    if (!flag && hasOpenRouterKey) {
      notes.push(`${problem} Using OpenRouter with your OPENROUTER_API_KEY instead.`);
      return useOpenRouter();
    }
    throw new Error(
      installed
        ? `${problem} Run \`agy\` once to sign in, then try again. Or add OPENROUTER_API_KEY to .env to use OpenRouter.`
        : `${problem} Install it from ${AGY_INSTALL_URL} and sign in. Or add OPENROUTER_API_KEY to .env to use OpenRouter.`
    );
  }
  return useAgy(offered);
}
