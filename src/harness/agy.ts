import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSensitiveEnvKey } from "../utils/git.js";
import { tryExtractJson } from "./json.js";
import type {
  AgentHarness,
  AgentRunOptions,
  AgentRunResult,
  AgentUsage,
  HarnessHealth,
  StationPolicy,
} from "./types.js";

/** Offered to every Antigravity sign-in, so it is the safe fallback. */
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-high";

/**
 * Models tried in order when the user has not chosen one. Gemini 4 Neon is only offered to
 * some sign-ins, so it is used where the CLI lists it and Hydrogen is used everywhere else.
 */
export const AGY_MODEL_PREFERENCE = ["gemini-4-neon-high", DEFAULT_AGY_MODEL];

export const NEON_HELP =
  "Gemini 4 Neon is offered when agy is signed in with a paid Google AI Pro or Ultra plan or Gemini Enterprise, " +
  "or when GEMINI_API_KEY (or AGY_ADC_AUTH=true) is set in .env. Run `agy models` to see what your sign-in offers.";

/** The model to use when none was chosen, given what `agy models` lists for this sign-in. */
export function pickAgyModel(offered: string[]): string {
  return (
    AGY_MODEL_PREFERENCE.find((model) => offered.includes(model)) ?? offered[0] ?? DEFAULT_AGY_MODEL
  );
}

/** Adds how to get Neon to the CLI's own message when it turns a Neon model down. */
export function explainAgyError(model: string, message: string): string {
  const turnedDown = /available models|not recognized as a known model|unknown model|unavailable/i.test(message);
  return turnedDown && /neon/i.test(model) ? `${message.trim()}\n${NEON_HELP}` : message;
}

/**
 * The environment the Antigravity CLI is started with. The agent's shell commands inherit
 * it, so every key and token is removed (other providers' keys, GitHub tokens, everything
 * from `.env`). The CLI's own sign-in variables are the one thing kept, since it cannot
 * run without them.
 */
export function agyEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const ownSignIn = /^(GEMINI_|GOOGLE_|ANTIGRAVITY_|AGY_)/.test(key);
    if (isSensitiveEnvKey(key) && !ownSignIn) continue;
    env[key] = value;
  }
  return env;
}

interface AgyStreamInit {
  event: "init";
  conversation_id?: string;
  init?: Record<string, unknown>;
}

interface AgyStreamStepUpdate {
  event: "step_update";
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    tool_info?: {
      name?: string;
      parameters?: Record<string, unknown>;
      output?: string;
      error?: { type?: string; message?: string };
    };
  };
}

interface AgyStreamResult {
  event: "result";
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    structured_output?: unknown;
    usage?: Partial<AgentUsage>;
  };
}

type AgyStreamEvent = AgyStreamInit | AgyStreamStepUpdate | AgyStreamResult;

function buildSettingsForPolicy(policy: StationPolicy): Record<string, unknown> {
  // Per-station least-privilege settings passed ephemerally via `agy --settings`.
  // Never persists to user's ~/.gemini/antigravity-cli/settings.json.
  if (policy === "readonly" || policy === "judge") {
    return {
      permissions: {
        allow: [
          "view_file(*)",
          "list_dir(*)",
          "find_by_name(*)",
          "grep_search(*)",
        ],
        deny: [
          "write_to_file(*)",
          "replace_file_content(*)",
          "multi_replace_file_content(*)",
          "run_command(git push*)",
          "run_command(rm -rf*)",
          "run_command(curl*)",
          "run_command(wget*)",
        ],
      },
    };
  }

  // "implement" station: may inspect, edit workspace files, and run repo build/test commands,
  // but is explicitly blocked from pushing, mutating CI workflows, or exfiltrating via curl/wget.
  return {
    permissions: {
      allow: [
        "view_file(*)",
        "list_dir(*)",
        "find_by_name(*)",
        "grep_search(*)",
        "write_to_file(*)",
        "replace_file_content(*)",
        "multi_replace_file_content(*)",
        "run_command(*)",
      ],
      deny: [
        "run_command(git push*)",
        "run_command(git remote*)",
        "run_command(gh pr*)",
        "run_command(gh issue*)",
        "run_command(curl*)",
        "run_command(wget*)",
        "write_to_file(.github/workflows/*)",
        "replace_file_content(.github/workflows/*)",
      ],
    },
  };
}

function emptyUsage(): AgentUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  };
}

export interface AgyHarnessOptions {
  binary?: string;
  defaultModel?: string;
  useSandbox?: boolean;
  /**
   * When true, passes --dangerously-skip-permissions for automated headless runs
   * inside isolated worktrees/sandboxes (still bounded by our time-travel sandbox + forbidden path gate).
   */
  autoApproveInSandbox?: boolean;
}

export class AgyHarness implements AgentHarness {
  readonly name = "antigravity";
  readonly defaultModel: string;
  private readonly binary: string;
  private readonly useSandbox: boolean;
  private readonly autoApproveInSandbox: boolean;

  constructor(options?: AgyHarnessOptions) {
    this.binary = options?.binary ?? process.env.AGY_BIN ?? "agy";
    this.defaultModel =
      options?.defaultModel ?? process.env.FACTORY_MODEL ?? DEFAULT_AGY_MODEL;
    this.useSandbox = options?.useSandbox ?? true;
    this.autoApproveInSandbox = options?.autoApproveInSandbox ?? true;
  }

  async checkHealth(): Promise<HarnessHealth> {
    const versionRes = await this.execSimple(["--version"], 15);
    if (versionRes.exitCode !== 0) {
      return {
        available: false,
        models: [],
        defaultModelAvailable: false,
        error:
          versionRes.stderr.trim() ||
          `Could not execute "${this.binary}". Install Antigravity CLI: https://antigravity.google/docs/getting-started/`,
      };
    }

    const version = versionRes.stdout.trim().split("\n")[0];
    const models = await this.listModels();

    const defaultModelAvailable =
      models.length === 0 ||
      models.includes(this.defaultModel) ||
      Boolean(process.env.GEMINI_API_KEY);

    return {
      available: true,
      version,
      models,
      defaultModelAvailable,
    };
  }

  /** True when the CLI can be started at all. */
  async isInstalled(): Promise<boolean> {
    return (await this.execSimple(["--version"], 15)).exitCode === 0;
  }

  /** Model ids the CLI offers to the current sign-in. Empty if the CLI cannot be run. */
  async listModels(): Promise<string[]> {
    const res = await this.execSimple(["models"], 30);
    const models: string[] = [];
    for (const line of res.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("Fetching ")) continue;
      const slug = trimmed.split(/\s+/)[0];
      if (slug && /^[a-z0-9._-]+$/i.test(slug) && slug.includes("-")) {
        models.push(slug);
      }
    }
    return models;
  }

  async run<T = unknown>(options: AgentRunOptions): Promise<AgentRunResult<T>> {
    const start = Date.now();
    const model = options.model ?? this.defaultModel;
    // 0 means no limit
    const timeoutSeconds = options.timeoutSeconds ?? 0;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "software-factory-agy-"));

    const settingsPath = path.join(tmpDir, "settings.json");
    const logPath = path.join(tmpDir, "agy.log");
    const schemaPath = options.jsonSchema
      ? path.join(tmpDir, "schema.json")
      : null;

    try {
      await fs.writeFile(
        settingsPath,
        JSON.stringify(buildSettingsForPolicy(options.policy), null, 2),
        "utf8"
      );
      if (schemaPath && options.jsonSchema) {
        await fs.writeFile(
          schemaPath,
          JSON.stringify(options.jsonSchema, null, 2),
          "utf8"
        );
      }

      const args: string[] = [
        "-p",
        options.prompt,
        "--model",
        model,
        "--output-format",
        "stream-json",
        "--settings",
        settingsPath,
        "--log-file",
        logPath,
        "--disable-slash-commands",
      ];

      if (options.effort) {
        args.push("--effort", options.effort);
      }
      if (schemaPath) {
        args.push("--json-schema", schemaPath);
      }
      if (this.useSandbox) {
        args.push("--sandbox");
      }
      if (timeoutSeconds > 0) {
        args.push("--print-timeout", `${timeoutSeconds}s`);
      }

      if (options.policy === "implement") {
        if (this.autoApproveInSandbox) {
          args.push("--dangerously-skip-permissions");
        } else {
          args.push("--mode", "auto");
        }
      } else {
        args.push("--mode", "plan");
      }

      return await this.spawnAndParseStream<T>(args, options, start, timeoutSeconds);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  private spawnAndParseStream<T>(
    args: string[],
    options: AgentRunOptions,
    startMs: number,
    timeoutSeconds: number
  ): Promise<AgentRunResult<T>> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, args, {
        cwd: options.cwd,
        env: agyEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let stderrBuf = "";
      let timedOut = false;
      let finalResult: AgyStreamResult["result"] | undefined;

      const hardTimer =
        timeoutSeconds > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGKILL");
            }, (timeoutSeconds + 15) * 1000)
          : undefined;

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const parsed = JSON.parse(trimmed) as AgyStreamEvent;
          if (parsed.event === "init") {
            options.onEvent?.({
              type: "init",
              message: `Antigravity session ${parsed.conversation_id ?? ""}`.trim(),
            });
          } else if (parsed.event === "step_update" && parsed.step_update) {
            const su = parsed.step_update;
            if (su.step_type === "tool" && su.tool_name) {
              const cmd =
                typeof su.tool_info?.parameters?.CommandLine === "string"
                  ? su.tool_info.parameters.CommandLine
                  : undefined;
              options.onEvent?.({
                type: "tool",
                toolName: su.tool_name,
                toolCommand: cmd,
              });
            } else if (su.text_delta) {
              options.onEvent?.({
                type: "text",
                textDelta: su.text_delta,
              });
            }
          } else if (parsed.event === "result" && parsed.result) {
            finalResult = parsed.result;
            options.onEvent?.({
              type: "result",
              message: parsed.result.status,
            });
          }
        } catch {
          // Ignore non-JSON diagnostic lines if any slip into stdout
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        let nlIdx = stdoutBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx);
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          processLine(line);
          nlIdx = stdoutBuf.indexOf("\n");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        clearTimeout(hardTimer);
        resolve({
          status: "ERROR",
          response: "",
          error: `Failed to spawn ${this.binary}: ${err.message}`,
          durationSeconds: (Date.now() - startMs) / 1000,
          usage: emptyUsage(),
        });
      });

      child.on("close", (code) => {
        clearTimeout(hardTimer);
        if (stdoutBuf.trim()) {
          processLine(stdoutBuf);
        }

        const durationSeconds =
          finalResult?.duration_seconds ?? (Date.now() - startMs) / 1000;
        const usage: AgentUsage = {
          input_tokens: finalResult?.usage?.input_tokens ?? 0,
          output_tokens: finalResult?.usage?.output_tokens ?? 0,
          thinking_tokens: finalResult?.usage?.thinking_tokens ?? 0,
          cache_read_tokens: finalResult?.usage?.cache_read_tokens ?? 0,
          total_tokens: finalResult?.usage?.total_tokens ?? 0,
        };

        if (timedOut) {
          resolve({
            status: "TIMEOUT",
            response: finalResult?.response ?? "",
            error: `Antigravity run exceeded ${timeoutSeconds}s timeout`,
            durationSeconds,
            usage,
            conversationId: finalResult?.conversation_id,
          });
          return;
        }

        if (!finalResult) {
          resolve({
            status: "ERROR",
            response: "",
            error: explainAgyError(
              options.model ?? this.defaultModel,
              stderrBuf.trim() ||
                `Antigravity exited with code ${code ?? 1} without emitting a result event.`
            ),
            durationSeconds,
            usage,
          });
          return;
        }

        const isOk = finalResult.status === "SUCCESS" && code === 0;
        let structuredOutput = finalResult.structured_output as T | undefined;
        if (
          structuredOutput === undefined &&
          options.jsonSchema &&
          finalResult.response
        ) {
          structuredOutput = tryExtractJson<T>(finalResult.response);
        }

        resolve({
          status: isOk ? "SUCCESS" : "ERROR",
          response: finalResult.response ?? "",
          structuredOutput,
          error: isOk
            ? finalResult.error
            : explainAgyError(
                options.model ?? this.defaultModel,
                finalResult.error ?? stderrBuf.trim()
              ),
          durationSeconds,
          usage,
          conversationId: finalResult.conversation_id,
        });
      });
    });
  }

  private execSimple(
    args: string[],
    timeoutSeconds: number
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, args, {
        env: agyEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutSeconds * 1000);
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  }
}

