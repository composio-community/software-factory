export type StationPolicy = "readonly" | "implement" | "judge";

export interface AgentUsage {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  /** Actual spend in USD when the provider reports it (OpenRouter does). */
  cost_usd?: number;
}

export interface AgentStepEvent {
  type: "init" | "tool" | "text" | "status" | "result";
  toolName?: string;
  toolCommand?: string;
  textDelta?: string;
  message?: string;
}

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  policy: StationPolicy;
  jsonSchema?: Record<string, unknown>;
  /** Wall-clock limit for the whole agent run. Omit or pass 0 for no limit. */
  timeoutSeconds?: number;
  onEvent?: (event: AgentStepEvent) => void;
}

export interface AgentRunResult<T = unknown> {
  // MAX_TURNS: the agent used its whole turn budget without finishing. Not a success.
  // MAX_COST: the run hit the spend guard. Like MAX_TURNS, the agent did not finish.
  status: "SUCCESS" | "ERROR" | "TIMEOUT" | "MAX_TURNS" | "MAX_COST";
  response: string;
  structuredOutput?: T;
  error?: string;
  durationSeconds: number;
  usage: AgentUsage;
  conversationId?: string;
}

export interface HarnessHealth {
  available: boolean;
  version?: string;
  models: string[];
  defaultModelAvailable: boolean;
  error?: string;
}

export interface AgentHarness {
  readonly name: string;
  readonly defaultModel: string;
  checkHealth(): Promise<HarnessHealth>;
  run<T = unknown>(options: AgentRunOptions): Promise<AgentRunResult<T>>;
}
