import { z } from "zod";

export const RiskLevelSchema = z.enum(["low", "medium", "high", "forbidden"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RiskZoneSchema = z.object({
  glob: z.string(),
  level: RiskLevelSchema,
  reason: z.string(),
});

export const RepoProfileSchema = z.object({
  schema_version: z.literal(1).default(1),
  repo_name: z.string(),
  languages: z.array(z.string()),
  package_manager: z.string().nullable(),
  install_cmd: z.string().nullable(),
  test_cmd: z.string(),
  test_single_cmd: z.string().nullable(),
  lint_cmd: z.string().nullable(),
  typecheck_cmd: z.string().nullable(),
  risk_zones: z.array(RiskZoneSchema),
  verified: z.boolean().default(false),
  verified_at: z.string().nullable().default(null),
  verification_notes: z.string().nullable().default(null),
  model: z.string().default("google/gemini-4-neon"),
});
export type RepoProfile = z.infer<typeof RepoProfileSchema>;

// Where a case's task text came from. "issue" is the only source written before the fix existed.
// "synthesized" means a model wrote it from the hidden test diff, which leaks expected outputs.
export const ProblemSourceSchema = z.enum(["issue", "pr", "commit", "synthesized"]);
export type ProblemSource = z.infer<typeof ProblemSourceSchema>;

export const SolverStatusSchema = z.enum(["SUCCESS", "ERROR", "TIMEOUT", "MAX_TURNS", "MAX_COST"]);
export type SolverStatus = z.infer<typeof SolverStatusSchema>;

export const EvalCaseSchema = z.object({
  id: z.string(),
  commit_sha: z.string(),
  parent_sha: z.string(),
  title: z.string(),
  problem_statement: z.string(),
  // Suites mined before this field existed used model-written issue text
  problem_source: ProblemSourceSchema.default("synthesized"),
  source_url: z.string().nullable().default(null),
  touched_code_files: z.array(z.string()),
  touched_test_files: z.array(z.string()),
  test_patch: z.string(),
  ground_truth_code_patch: z.string(),
  targeted_test_cmd: z.string().nullable().default(null),
  // True when the held-back tests fail on the parent commit
  repro_verified: z.boolean().default(false),
  // True when the parent's own tests passed in a fresh install before the held-back tests were added
  baseline_verified: z.boolean().default(false),
  // True when the maintainers' real fix makes every grading command pass
  gold_verified: z.boolean().default(false),
  // Commands the grader runs. Each one passes with the real fix; at least one fails without it.
  oracle_cmds: z.array(z.string()).default([]),
  // New names the held-back tests use that the task text never mentions
  spec_gaps: z.array(z.string()).default([]),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const MiningStatsSchema = z.object({
  commits_scanned: z.number().int(),
  // Why candidate commits were not turned into cases, by reason
  rejected: z.record(z.number().int()),
});
export type MiningStats = z.infer<typeof MiningStatsSchema>;

export const EvalSuiteSchema = z.object({
  schema_version: z.literal(1).default(1),
  generated_at: z.string(),
  cases: z.array(EvalCaseSchema),
  mining_stats: MiningStatsSchema.optional(),
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

export const OutcomeSchema = z.enum(["success", "flawed", "blocked", "manual"]);
export type Outcome = z.infer<typeof OutcomeSchema>;

export const JudgeVerdictSchema = z.object({
  outcome: OutcomeSchema,
  functional_score: z.number().min(0).max(1),
  taste_score: z.number().min(0).max(1),
  summary: z.string(),
  failure_modes: z.array(z.string()),
  taste_gaps: z.array(z.string()),
});
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

export const BenchmarkCaseResultSchema = z.object({
  case_id: z.string(),
  title: z.string(),
  outcome: OutcomeSchema,
  hidden_tests_passed: z.boolean(),
  agent_tests_passed: z.boolean(),
  functional_score: z.number().min(0).max(1),
  taste_score: z.number().min(0).max(1),
  duration_seconds: z.number(),
  total_tokens: z.number(),
  agent_diff: z.string(),
  hidden_test_output: z.string(),
  forbidden_files_touched: z.array(z.string()),
  summary: z.string(),
  failure_modes: z.array(z.string()),
  taste_gaps: z.array(z.string()),
  problem_source: ProblemSourceSchema.default("synthesized"),
  // Absent on reports saved before the harness reported running out of turns
  solver_status: SolverStatusSchema.optional(),
  // Real spend for the case when the provider reports it
  cost_usd: z.number().nullable().default(null),
  // Build or dependency manifests the agent changed. Allowed, but worth a reader's attention.
  touched_build_config: z.array(z.string()).default([]),
  // Test files and test-runner config the agent changed. These are dropped before grading.
  dropped_test_changes: z.array(z.string()).default([]),
});
export type BenchmarkCaseResult = z.infer<typeof BenchmarkCaseResultSchema>;

export const BenchmarkReportSchema = z.object({
  run_id: z.string(),
  repo_name: z.string(),
  generation: z.number().int().min(0),
  model: z.string(),
  harness: z.string().default("unknown"),
  started_at: z.string(),
  finished_at: z.string(),
  total_cases: z.number().int(),
  // Cases where the maintainers' held-back tests pass. Decided by tests alone.
  // (Reports saved before `judge_approved_cases` existed stored the judge's count here.)
  passed_cases: z.number().int(),
  // Cases a model judge also called a sound fix. An opinion, reported separately.
  judge_approved_cases: z.number().int().nullable().default(null),
  pass_rate: z.number(),
  avg_functional_score: z.number(),
  avg_taste_score: z.number(),
  readiness_score: z.number(),
  outcomes: z.object({
    success: z.number().int(),
    flawed: z.number().int(),
    blocked: z.number().int(),
    manual: z.number().int(),
  }),
  total_tokens: z.number(),
  total_cost_usd: z.number().nullable().default(null),
  total_duration_seconds: z.number(),
  results: z.array(BenchmarkCaseResultSchema),
});
export type BenchmarkReport = z.infer<typeof BenchmarkReportSchema>;

export const StationOverridesSchema = z.object({
  schema_version: z.literal(1).default(1),
  reproducer_notes: z.array(z.string()).default([]),
  implementer_notes: z.array(z.string()).default([]),
  reviewer_notes: z.array(z.string()).default([]),
});
export type StationOverrides = z.infer<typeof StationOverridesSchema>;

export const EvolutionProposalSchema = z.object({
  hypothesis: z.string(),
  target_failure_modes: z.array(z.string()),
  updated_taste_md: z.string().nullable(),
  updated_test_cmd: z.string().nullable(),
  updated_install_cmd: z.string().nullable(),
  add_implementer_notes: z.array(z.string()).default([]),
  add_reproducer_notes: z.array(z.string()).default([]),
});
export type EvolutionProposal = z.infer<typeof EvolutionProposalSchema>;

export const EvolutionLogEntrySchema = z.object({
  timestamp: z.string(),
  from_generation: z.number().int(),
  to_generation: z.number().int(),
  source: z.enum(["benchmark", "maintainer_diff"]),
  hypothesis: z.string(),
  accepted: z.boolean(),
  reason: z.string(),
  before_readiness: z.number().nullable(),
  after_readiness: z.number().nullable(),
  before_pass_rate: z.number().nullable(),
  after_pass_rate: z.number().nullable(),
  before_taste: z.number().nullable(),
  after_taste: z.number().nullable(),
  regressions: z.array(z.string()).default([]),
  improvements: z.array(z.string()).default([]),
});
export type EvolutionLogEntry = z.infer<typeof EvolutionLogEntrySchema>;
