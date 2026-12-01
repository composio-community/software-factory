import fs from "node:fs/promises";
import path from "node:path";
import { execCmd, execFileCmd, registerSecretEnvKeys } from "../utils/git.js";
import { tryExtractJson } from "./json.js";
import type {
  AgentHarness,
  AgentRunOptions,
  AgentRunResult,
  AgentUsage,
  HarnessHealth,
  StationPolicy,
} from "./types.js";

export const DEFAULT_OPENROUTER_MODEL = "google/gemini-4-neon";

/**
 * A reminder for an agent that is using up its budget. An agent left alone can spend a whole
 * run reading and experimenting and never write the fix, so it is told once when a good
 * part of the budget is gone and once more near the end. Returns null when nothing is due.
 *
 * The budget is the spend limit when there is one. Turns stand in for it otherwise.
 */
export function budgetNudge(state: {
  spentUsd: number;
  limitUsd: number;
  turn: number;
  filesEdited: number;
  /** Which of the two reminders have gone out already. */
  sent: ReadonlySet<"early" | "late">;
}): { kind: "early" | "late"; text: string } | null {
  const used = state.limitUsd > 0 ? state.spentUsd / state.limitUsd : state.turn / 100;
  const percent = Math.round(used * 100);
  if (!state.sent.has("late") && used >= 0.75) {
    return {
      kind: "late",
      text:
        state.filesEdited === 0
          ? `[Budget notice: about ${percent}% of your budget is used and no file has changed. Make your best fix right now. A run that changes nothing counts as a failure.]`
          : `[Budget notice: about ${percent}% of your budget is used. Finish up: run the tests once more and give your final message.]`,
    };
  }
  if (!state.sent.has("early") && !state.sent.has("late") && used >= 0.4 && state.filesEdited === 0) {
    return {
      kind: "early",
      text: `[Budget notice: about ${percent}% of your budget is used and you have not changed any file. You have explored enough. Write the fix now, then run the tests.]`,
    };
  }
  return null;
}
const OPENROUTER_API_URL = "https://openrouter.ai/api/v1";
const HARD_TURN_CEILING = 400;
// One model call may think for a while, but a stalled connection must not hang the run
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

/** Most output tokens one model call may produce (answer plus any reasoning). */
function maxOutputTokens(): number {
  const parsed = Number.parseInt(process.env.FACTORY_MAX_OUTPUT_TOKENS ?? "", 10);
  return parsed > 0 ? parsed : 16384;
}

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

interface OpenRouterResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { message?: string; code?: number };
}

const READONLY_TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 file relative to the repository root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to file" },
          offset: { type: "integer", description: "1-indexed start line (optional)" },
          limit: { type: "integer", description: "Max lines to read (optional, default 250)" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in a directory relative to the repository root.",
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Relative directory path (default '.')" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search for a text or regex pattern across repository files.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Search pattern" },
          path: { type: "string", description: "Optional subdirectory to scope search" },
        },
        required: ["pattern"],
      },
    },
  },
];

const IMPLEMENT_TOOLS = [
  ...READONLY_TOOLS,
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace an exact unique string snippet in a file. Fails if old_string is not found or matches multiple times unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
          replace_all: { type: "boolean" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write or overwrite a file relative to the repository root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command inside the isolated repository sandbox (tests, builds, linters). Network exfiltration and git push are blocked.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
        },
        required: ["command"],
      },
    },
  },
];

const DENIED_COMMAND_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bgit\s+remote\b/i,
  /\bgh\s+(pr|issue|api)\b/i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\brm\s+-rf\s+\//i,
];

function resolveSafePath(cwd: string, relPath: string): string {
  const full = path.resolve(cwd, relPath);
  const root = path.resolve(cwd);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`Path escapes sandbox root: ${relPath}`);
  }
  return full;
}

function isForbiddenWritePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return norm.startsWith(".github/workflows/") || norm.startsWith(".git/");
}

async function executeTool(
  name: string,
  rawArgs: string,
  cwd: string,
  policy: StationPolicy
): Promise<{ output: string; commandSummary?: string }> {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    return { output: `Error parsing tool arguments: ${String(err)}` };
  }

  try {
    if (name === "read_file") {
      const rel = String(args.path ?? "");
      const full = resolveSafePath(cwd, rel);
      const content = await fs.readFile(full, "utf8");
      const lines = content.split("\n");
      const offset = Math.max(1, Number(args.offset ?? 1));
      const limit = Math.min(500, Math.max(1, Number(args.limit ?? 250)));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const numbered = slice.map((l, idx) => `${offset + idx}|${l}`).join("\n");
      const tail =
        offset - 1 + limit < lines.length
          ? `\n... [${lines.length - (offset - 1 + limit)} more lines]`
          : "";
      return { output: numbered + tail, commandSummary: rel };
    }

    if (name === "list_files") {
      const rel = String(args.dir ?? ".");
      const full = resolveSafePath(cwd, rel);
      const entries = await fs.readdir(full, { withFileTypes: true });
      const formatted = entries
        .filter((e) => e.name !== ".git" && e.name !== "node_modules")
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .join("\n");
      return { output: formatted || "(empty directory)", commandSummary: rel };
    }

    if (name === "search_files") {
      const pattern = String(args.pattern ?? "");
      const sub = args.path ? String(args.path) : ".";
      resolveSafePath(cwd, sub);
      // No shell here: the pattern and path come from the model, and through a shell a
      // pattern like $(...) would run as a command even under the read-only policy.
      const res = await execFileCmd(
        "grep",
        [
          "-rnI",
          "--exclude-dir=.git",
          "--exclude-dir=node_modules",
          "-e",
          pattern,
          "--",
          sub,
        ],
        { cwd, timeoutSeconds: 20, untrusted: true }
      );
      const matches = res.stdout.split("\n").slice(0, 80).join("\n").trim();
      return {
        output: (matches || "(no matches)").slice(0, 8000),
        commandSummary: pattern,
      };
    }

    if (policy !== "implement") {
      return { output: `Permission denied: tool "${name}" is not allowed under "${policy}" policy.` };
    }

    if (name === "edit_file") {
      const rel = String(args.path ?? "");
      if (isForbiddenWritePath(rel)) {
        return { output: `Permission denied: writing to "${rel}" is forbidden.` };
      }
      const full = resolveSafePath(cwd, rel);
      const oldStr = String(args.old_string ?? "");
      const newStr = String(args.new_string ?? "");
      const replaceAll = Boolean(args.replace_all);
      const content = await fs.readFile(full, "utf8");
      if (!content.includes(oldStr)) {
        return { output: `Error: old_string not found in ${rel}` };
      }
      if (!replaceAll) {
        const first = content.indexOf(oldStr);
        const second = content.indexOf(oldStr, first + oldStr.length);
        if (second !== -1) {
          return {
            output: `Error: old_string matched multiple locations in ${rel}. Provide more context or set replace_all: true.`,
          };
        }
        await fs.writeFile(
          full,
          content.slice(0, first) + newStr + content.slice(first + oldStr.length),
          "utf8"
        );
      } else {
        await fs.writeFile(full, content.split(oldStr).join(newStr), "utf8");
      }
      return { output: `Edited ${rel} successfully.`, commandSummary: rel };
    }

    if (name === "write_file") {
      const rel = String(args.path ?? "");
      if (isForbiddenWritePath(rel)) {
        return { output: `Permission denied: writing to "${rel}" is forbidden.` };
      }
      const full = resolveSafePath(cwd, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, String(args.content ?? ""), "utf8");
      return { output: `Wrote ${rel} successfully.`, commandSummary: rel };
    }

    if (name === "run_command") {
      const cmd = String(args.command ?? "");
      if (DENIED_COMMAND_PATTERNS.some((re) => re.test(cmd))) {
        return {
          output: `Permission denied: command "${cmd}" blocked by sandbox security policy.`,
          commandSummary: cmd,
        };
      }
      const res = await execCmd(cmd, {
        cwd,
        timeoutSeconds: 120,
        untrusted: true,
      });
      const combined = `exit_code=${res.exitCode}\n${res.stdout}\n${res.stderr}`.trim();
      return {
        output:
          combined.length > 10000
            ? combined.slice(0, 4000) + "\n... [truncated] ...\n" + combined.slice(-5000)
            : combined,
        commandSummary: cmd,
      };
    }

    return { output: `Unknown tool: ${name}` };
  } catch (err) {
    return { output: `Tool "${name}" failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function loadDotEnv(cwd: string): Promise<void> {
  const candidates = [
    path.join(cwd, ".env"),
    path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../.env"),
  ];
  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (!key) continue;
        // Everything in a .env file is treated as a secret: never passed to agent commands or repo tests
        registerSecretEnvKeys([key]);
        if (!(key in process.env)) {
          process.env[key] = val;
        }
      }
    } catch {
      // No .env at this location
    }
  }
}

export interface OpenRouterHarnessOptions {
  apiKey?: string;
  defaultModel?: string;
  /** Cap on tool-call turns per run. Omit for no cap. */
  maxTurns?: number;
  /** Spend guard per run in USD. Stops a runaway agent from draining the key. 0 disables it. */
  maxCostUsd?: number;
}

export class OpenRouterHarness implements AgentHarness {
  readonly name = "openrouter";
  readonly defaultModel: string;
  private readonly apiKey?: string;
  private readonly maxTurns: number;
  private readonly maxCostUsd: number;

  constructor(options?: OpenRouterHarnessOptions) {
    this.apiKey = options?.apiKey;
    this.defaultModel =
      options?.defaultModel ?? process.env.FACTORY_MODEL ?? DEFAULT_OPENROUTER_MODEL;
    // No turn cap by default: a fixed cap cut most real-issue runs short before they finished.
    // The spend guard below is what stops a runaway agent.
    const envTurns = Number.parseInt(process.env.FACTORY_MAX_TURNS ?? "", 10);
    this.maxTurns = options?.maxTurns ?? (envTurns > 0 ? envTurns : Number.POSITIVE_INFINITY);
    const envCost = Number.parseFloat(process.env.FACTORY_MAX_COST_USD ?? "");
    this.maxCostUsd =
      // $2 default: the longest real-issue runs that finished on their own cost about $1.25
      options?.maxCostUsd ?? (Number.isFinite(envCost) && envCost >= 0 ? envCost : 2);
  }

  private resolveKey(): string {
    const key = this.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!key) {
      throw new Error(
        "OPENROUTER_API_KEY is not set. Add it to .env or export OPENROUTER_API_KEY=..."
      );
    }
    return key;
  }

  async checkHealth(): Promise<HarnessHealth> {
    const key = this.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!key) {
      return {
        available: false,
        models: [],
        defaultModelAvailable: false,
        error: "OPENROUTER_API_KEY is not set.",
      };
    }

    try {
      const res = await fetch(`${OPENROUTER_API_URL}/models`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!res.ok) {
        return {
          available: false,
          models: [],
          defaultModelAvailable: false,
          error: `OpenRouter HTTP ${res.status}`,
        };
      }
      const body = (await res.json()) as { data?: Array<{ id: string }> };
      const allIds = (body.data ?? []).map((m) => m.id);
      const featured = allIds.filter((id) =>
        /^(google\/gemini|anthropic\/claude|openai\/gpt)/i.test(id)
      );
      return {
        available: true,
        version: "openrouter-v1",
        models: featured.slice(0, 15),
        defaultModelAvailable: allIds.includes(this.defaultModel),
      };
    } catch (err) {
      return {
        available: false,
        models: [],
        defaultModelAvailable: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async run<T = unknown>(options: AgentRunOptions): Promise<AgentRunResult<T>> {
    const start = Date.now();
    const model = options.model ?? this.defaultModel;
    const apiKey = this.resolveKey();
    const timeoutMs =
      options.timeoutSeconds && options.timeoutSeconds > 0
        ? options.timeoutSeconds * 1000
        : Number.POSITIVE_INFINITY;

    const usage: AgentUsage = {
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 0,
    };

    const isStructuredOnly = Boolean(options.jsonSchema) && options.policy !== "implement";
    const tools = isStructuredOnly
      ? undefined
      : options.policy === "implement"
        ? IMPLEMENT_TOOLS
        : READONLY_TOOLS;

    const systemPrompt = isStructuredOnly
      ? `You are a precise software engineering analysis model. Return ONLY valid JSON strictly conforming to this JSON Schema:\n${JSON.stringify(options.jsonSchema)}`
      : `You are an autonomous open-source software engineering agent working inside an isolated sandbox at ${options.cwd}. Use the provided tools to inspect files, reproduce issues, make minimal clean edits, and verify with tests. Never modify .github/workflows/ or run git push.`;

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: options.prompt },
    ];

    options.onEvent?.({ type: "init", message: `OpenRouter (${model})` });

    let lastText = "";
    let filesEdited = 0;
    const nudgesSent = new Set<"early" | "late">();

    // Even with no configured cap, stop a loop that could never end if the provider
    // does not report cost and so the spend guard has nothing to count.
    const turnLimit = Math.min(this.maxTurns, HARD_TURN_CEILING);
    for (let turn = 1; turn <= turnLimit; turn++) {
      if (Date.now() - start > timeoutMs) {
        return {
          status: "TIMEOUT",
          response: lastText,
          error: `OpenRouter run exceeded ${options.timeoutSeconds}s timeout`,
          durationSeconds: (Date.now() - start) / 1000,
          usage,
        };
      }
      if (this.maxCostUsd > 0 && (usage.cost_usd ?? 0) >= this.maxCostUsd) {
        options.onEvent?.({ type: "result", message: "MAX_COST" });
        return {
          status: "MAX_COST",
          response: lastText,
          error: `Agent spent $${(usage.cost_usd ?? 0).toFixed(2)}, over the $${this.maxCostUsd.toFixed(2)} spend guard, without finishing`,
          durationSeconds: (Date.now() - start) / 1000,
          usage,
        };
      }

      const payload: Record<string, unknown> = {
        model,
        messages,
        temperature: isStructuredOnly ? 0.1 : 0.2,
        // Ask OpenRouter to report what each call actually cost
        usage: { include: true },
        // Without a limit OpenRouter reserves the model's full output size against the
        // key's balance and refuses the call when the balance is lower than that.
        max_tokens: maxOutputTokens(),
      };
      if (tools) {
        payload.tools = tools;
        payload.tool_choice = "auto";
      }
      if (isStructuredOnly) {
        payload.response_format = { type: "json_object" };
      }

      const apiRes = await this.callWithRetry(apiKey, payload);
      if (!apiRes.ok) {
        return {
          status: "ERROR",
          response: lastText,
          error: apiRes.error,
          durationSeconds: (Date.now() - start) / 1000,
          usage,
        };
      }

      const data = apiRes.data;
      if (data.usage) {
        usage.input_tokens += data.usage.prompt_tokens ?? 0;
        usage.output_tokens += data.usage.completion_tokens ?? 0;
        usage.total_tokens +=
          data.usage.total_tokens ??
          (data.usage.prompt_tokens ?? 0) + (data.usage.completion_tokens ?? 0);
        usage.cache_read_tokens += data.usage.prompt_tokens_details?.cached_tokens ?? 0;
        usage.thinking_tokens += data.usage.completion_tokens_details?.reasoning_tokens ?? 0;
        if (typeof data.usage.cost === "number") {
          usage.cost_usd = (usage.cost_usd ?? 0) + data.usage.cost;
        }
      }

      const msg = data.choices?.[0]?.message;
      if (!msg) {
        return {
          status: "ERROR",
          response: lastText,
          error: "OpenRouter returned no message choices.",
          durationSeconds: (Date.now() - start) / 1000,
          usage,
        };
      }

      if (msg.content) {
        lastText = msg.content;
        options.onEvent?.({ type: "text", textDelta: msg.content });
      }

      const toolCalls = msg.tool_calls ?? [];
      if (toolCalls.length === 0) {
        let structuredOutput: T | undefined;
        if (options.jsonSchema) {
          structuredOutput = tryExtractJson<T>(lastText);
        }
        options.onEvent?.({ type: "result", message: "SUCCESS" });
        return {
          status: "SUCCESS",
          response: lastText,
          structuredOutput,
          durationSeconds: (Date.now() - start) / 1000,
          usage,
        };
      }

      messages.push({
        role: "assistant",
        content: msg.content ?? null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        const result = await executeTool(
          tc.function.name,
          tc.function.arguments,
          options.cwd,
          options.policy
        );
        if (
          (tc.function.name === "edit_file" || tc.function.name === "write_file") &&
          !result.output.startsWith("Permission denied")
        ) {
          filesEdited++;
        }
        options.onEvent?.({
          type: "tool",
          toolName: tc.function.name,
          toolCommand: result.commandSummary,
        });
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: result.output,
        });
      }

      if (options.policy === "implement") {
        const nudge = budgetNudge({
          spentUsd: usage.cost_usd ?? 0,
          limitUsd: this.maxCostUsd,
          turn,
          filesEdited,
          sent: nudgesSent,
        });
        if (nudge) {
          nudgesSent.add(nudge.kind);
          messages.push({ role: "user", content: nudge.text });
          options.onEvent?.({ type: "status", message: nudge.text });
        }
      }

      if (
        options.policy === "implement" &&
        Number.isFinite(this.maxTurns) &&
        turn === this.maxTurns - 4
      ) {
        messages.push({
          role: "user",
          content:
            "[Turn budget notice: 4 turns remaining. Finish applying your minimal code fix and run the test command now.]",
        });
      }
    }

    // The loop ended because the turn budget ran out, not because the agent finished.
    options.onEvent?.({ type: "result", message: "MAX_TURNS" });
    return {
      status: "MAX_TURNS",
      response: lastText,
      error: `Agent used all ${turnLimit} turns without finishing`,
      structuredOutput: options.jsonSchema ? tryExtractJson<T>(lastText) : undefined,
      durationSeconds: (Date.now() - start) / 1000,
      usage,
    };
  }

  private async callWithRetry(
    apiKey: string,
    payload: Record<string, unknown>
  ): Promise<{ ok: true; data: OpenRouterResponse } | { ok: false; error: string }> {
    let lastError = "Unknown OpenRouter error";
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(`${OPENROUTER_API_URL}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://github.com/software-factory",
            "X-Title": "Software Factory",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await res.text();
        let data: OpenRouterResponse = {};
        try {
          data = JSON.parse(text) as OpenRouterResponse;
        } catch {
          // Non-JSON error body
        }

        if (res.ok && !data.error) {
          return { ok: true, data };
        }

        lastError = data.error?.message ?? `OpenRouter HTTP ${res.status}: ${text.slice(0, 300)}`;
        if (res.status === 429 || res.status >= 500) {
          await new Promise((r) => setTimeout(r, attempt * 1500));
          continue;
        }
        return { ok: false, error: lastError };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
    return { ok: false, error: lastError };
  }
}
