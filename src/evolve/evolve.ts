import { z } from "zod";
import { runTimeTravelBenchmark } from "../benchmark/runner.js";
import type { AgentHarness, AgentStepEvent } from "../harness/types.js";
import { FactoryStore } from "../storage/factory-store.js";
import {
  EvolutionProposalSchema,
  type BenchmarkReport,
  type EvolutionLogEntry,
  type EvolutionProposal,
  type RepoProfile,
  type StationOverrides,
} from "../types.js";
import { git } from "../utils/git.js";

const MAX_TASTE_LINES = 80;

const EVOLUTION_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    hypothesis: { type: "string" },
    target_failure_modes: { type: "array", items: { type: "string" } },
    updated_taste_md: { type: ["string", "null"] },
    updated_test_cmd: { type: ["string", "null"] },
    updated_install_cmd: { type: ["string", "null"] },
    add_implementer_notes: { type: "array", items: { type: "string" } },
    add_reproducer_notes: { type: "array", items: { type: "string" } },
  },
  required: [
    "hypothesis",
    "target_failure_modes",
    "updated_taste_md",
    "updated_test_cmd",
    "updated_install_cmd",
    "add_implementer_notes",
    "add_reproducer_notes",
  ],
};

const LEARN_DIFF_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    extracted_rules: { type: "array", items: { type: "string" } },
    updated_taste_md: { type: "string" },
  },
  required: ["summary", "extracted_rules", "updated_taste_md"],
};

const LearnDiffOutputSchema = z.object({
  summary: z.string(),
  extracted_rules: z.array(z.string()),
  updated_taste_md: z.string(),
});

export interface EvolveOptions {
  repoPath: string;
  harness: AgentHarness;
  model?: string;
  generations?: number;
  maxCases?: number;
  minImprovement?: number;
  onLog?: (msg: string) => void;
  onAgentEvent?: (ev: AgentStepEvent) => void;
}

export interface EvolveGenerationSummary {
  fromGeneration: number;
  toGeneration: number;
  accepted: boolean;
  hypothesis: string;
  reason: string;
  beforeReport: BenchmarkReport;
  afterReport: BenchmarkReport;
  improvements: string[];
  regressions: string[];
}

export interface EvolveResult {
  initialReport: BenchmarkReport;
  finalReport: BenchmarkReport;
  generations: EvolveGenerationSummary[];
}

export interface AcceptanceDecision {
  accepted: boolean;
  reason: string;
  improvements: string[];
  regressions: string[];
}

export function evaluateEvolutionAcceptance(
  before: BenchmarkReport,
  after: BenchmarkReport,
  minImprovement = 0.5
): AcceptanceDecision {
  const beforeMap = new Map(before.results.map((r) => [r.case_id, r]));
  const improvements: string[] = [];
  const regressions: string[] = [];

  for (const afterCase of after.results) {
    const prev = beforeMap.get(afterCase.case_id);
    if (!prev) continue;
    const prevPass = prev.outcome === "success";
    const nextPass = afterCase.outcome === "success";
    if (!prevPass && nextPass) {
      improvements.push(`${afterCase.case_id}: ${prev.outcome} -> success`);
    } else if (prevPass && !nextPass) {
      regressions.push(`${afterCase.case_id}: success -> ${afterCase.outcome}`);
    } else if (afterCase.taste_score - prev.taste_score >= 0.1) {
      improvements.push(
        `${afterCase.case_id}: taste ${(prev.taste_score * 100).toFixed(0)}% -> ${(afterCase.taste_score * 100).toFixed(0)}%`
      );
    } else if (prev.taste_score - afterCase.taste_score >= 0.15) {
      regressions.push(
        `${afterCase.case_id}: taste ${(prev.taste_score * 100).toFixed(0)}% -> ${(afterCase.taste_score * 100).toFixed(0)}%`
      );
    }
  }

  const delta = Math.round((after.readiness_score - before.readiness_score) * 10) / 10;
  const hardRegressions = regressions.filter((r) => r.includes("success ->"));

  // Strict regression guard: never accept pass->fail regressions unless net readiness jumps substantially
  if (hardRegressions.length > 0 && delta < 5.0) {
    return {
      accepted: false,
      reason: `Rejected: introduced ${hardRegressions.length} hard regression(s) (${hardRegressions.join("; ")}) with net readiness delta ${delta >= 0 ? "+" : ""}${delta}.`,
      improvements,
      regressions,
    };
  }

  if (delta >= minImprovement) {
    return {
      accepted: true,
      reason: `Accepted: Readiness Score improved ${before.readiness_score} -> ${after.readiness_score} (+${delta}).`,
      improvements,
      regressions,
    };
  }

  return {
    accepted: false,
    reason: `Rejected: Readiness Score delta ${delta >= 0 ? "+" : ""}${delta} did not meet +${minImprovement} threshold (${before.readiness_score} -> ${after.readiness_score}).`,
    improvements,
    regressions,
  };
}

function buildEvolutionPrompt(params: {
  profile: RepoProfile;
  tasteMd: string;
  overrides: StationOverrides;
  report: BenchmarkReport;
  pastRejected: EvolutionLogEntry[];
}): string {
  const actionableCases = params.report.results.filter(
    (r) => r.outcome !== "success" || r.taste_score < 0.85
  );

  const failureDigest = actionableCases
    .map((c) => {
      return [
        `### Case ${c.case_id}: ${c.title}`,
        `- Outcome: ${c.outcome} | Hidden Tests: ${c.hidden_tests_passed ? "PASS" : "FAIL"} | Functional: ${(c.functional_score * 100).toFixed(0)}% | Taste: ${(c.taste_score * 100).toFixed(0)}%`,
        `- Summary: ${c.summary}`,
        `- Failure modes: ${c.failure_modes.join("; ") || "none"}`,
        `- Taste gaps: ${c.taste_gaps.join("; ") || "none"}`,
        `- Hidden test output tail:\n\`\`\`\n${c.hidden_test_output.slice(-800)}\n\`\`\``,
      ].join("\n");
    })
    .join("\n\n");

  const deadEnds = params.pastRejected
    .slice(-5)
    .map((e) => `- [REJECTED] ${e.hypothesis} -> ${e.reason}`)
    .join("\n");

  return `You are the Self-Evolution Strategist for an autonomous open-source software factory maintaining \`${params.profile.repo_name}\`.

Your mission: analyze the latest Time-Travel Benchmark failures and taste gaps, and propose ONE surgical, generalizable mutation to improve the factory's Readiness Score without overfitting to any single test case.

## Current Factory State (gen-${params.report.generation})
- Readiness Score: ${params.report.readiness_score}/100 (Pass: ${params.report.passed_cases}/${params.report.total_cases}, Avg Taste: ${(params.report.avg_taste_score * 100).toFixed(0)}%)
- install_cmd: ${params.profile.install_cmd ?? "(none)"}
- test_cmd: ${params.profile.test_cmd}

### Current .factory/taste.md
\`\`\`markdown
${params.tasteMd}
\`\`\`

### Current Station Overrides
${JSON.stringify(params.overrides, null, 2)}

## Failures & Taste Gaps to Fix
${failureDigest || "(All cases passed with high taste — look for ways to tighten/simplify conventions.)"}

## Previously Rejected Dead-End Hypotheses (DO NOT REPEAT)
${deadEnds || "(none)"}

## Strict Mutation Rules
1. **Generalize, never overfit:** Never hardcode a specific test case ID or hacky one-off bug workaround. Extract the underlying engineering principle, repo architecture invariant, edge-case discipline, or tooling fix.
2. **Conciseness budget:** If you update \`updated_taste_md\`, keep the ENTIRE file <= ${MAX_TASTE_LINES} lines. Prune redundant or weak bullets when adding stronger ones.
3. **Surgical scope:** Only change \`updated_test_cmd\` or \`updated_install_cmd\` if there are \`blocked\` environment failures; otherwise set them to \`null\`.
4. Add at most 2 concise items to \`add_implementer_notes\` or \`add_reproducer_notes\` if needed.

Return ONLY valid JSON matching the schema.`;
}

function applyProposalToMemory(
  profile: RepoProfile,
  tasteMd: string,
  overrides: StationOverrides,
  proposal: EvolutionProposal
): { profile: RepoProfile; tasteMd: string; overrides: StationOverrides } {
  const nextProfile: RepoProfile = {
    ...profile,
    test_cmd: proposal.updated_test_cmd ?? profile.test_cmd,
    install_cmd:
      proposal.updated_install_cmd !== null
        ? proposal.updated_install_cmd
        : profile.install_cmd,
  };

  let nextTaste = tasteMd;
  if (proposal.updated_taste_md && proposal.updated_taste_md.trim().length > 0) {
    const lines = proposal.updated_taste_md.trim().split("\n");
    nextTaste = lines.slice(0, MAX_TASTE_LINES).join("\n");
  }

  const dedupe = (arr: string[]) => Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean)));
  const nextOverrides: StationOverrides = {
    schema_version: 1,
    reproducer_notes: dedupe([
      ...overrides.reproducer_notes,
      ...proposal.add_reproducer_notes,
    ]).slice(-8),
    implementer_notes: dedupe([
      ...overrides.implementer_notes,
      ...proposal.add_implementer_notes,
    ]).slice(-8),
    reviewer_notes: overrides.reviewer_notes,
  };

  return { profile: nextProfile, tasteMd: nextTaste, overrides: nextOverrides };
}

export async function runSelfEvolution(
  options: EvolveOptions
): Promise<EvolveResult> {
  const log = options.onLog ?? (() => {});
  const store = new FactoryStore(options.repoPath);
  const maxGenerations = options.generations ?? 2;
  const minImprovement = options.minImprovement ?? 0.5;
  const model = options.model ?? options.harness.defaultModel;

  let currentReport = await store.loadLatestReport();
  if (!currentReport) {
    log("No baseline benchmark found — running initial Time-Travel Benchmark first...");
    currentReport = await runTimeTravelBenchmark({
      repoPath: options.repoPath,
      harness: options.harness,
      model,
      maxCases: options.maxCases,
      onLog: log,
    });
  }

  const initialReport = currentReport;
  const generationSummaries: EvolveGenerationSummary[] = [];

  for (let step = 1; step <= maxGenerations; step++) {
    const currentGen = await store.getCurrentGeneration();
    const targetGen = currentGen + 1;

    const allPerfect =
      currentReport.outcomes.success === currentReport.total_cases &&
      currentReport.avg_taste_score >= 0.95;
    if (allPerfect) {
      log(
        `\nFactory already at ${currentReport.readiness_score}/100 (100% pass, >=95% taste). Stopping evolution early.`
      );
      break;
    }

    log(
      `\n=== Evolution Cycle ${step}/${maxGenerations}: gen-${currentGen} -> candidate gen-${targetGen} ===`
    );

    const snapshot = await store.snapshotConfig();
    const pastLog = await store.loadEvolutionLog();
    const pastRejected = pastLog.filter((e) => !e.accepted);

    log(`Analyzing failures & taste gaps with ${options.harness.name} (${model})...`);
    const strategistRes = await options.harness.run<unknown>({
      prompt: buildEvolutionPrompt({
        profile: snapshot.profile,
        tasteMd: snapshot.tasteMd,
        overrides: snapshot.overrides,
        report: currentReport,
        pastRejected,
      }),
      cwd: options.repoPath,
      model,
      policy: "readonly",
      jsonSchema: EVOLUTION_JSON_SCHEMA,
      timeoutSeconds: 180,
      onEvent: options.onAgentEvent,
    });

    if (strategistRes.status !== "SUCCESS" || !strategistRes.structuredOutput) {
      log(
        `Evolution strategist failed (${strategistRes.status}): ${strategistRes.error ?? "no structured output"}`
      );
      break;
    }

    const proposal = EvolutionProposalSchema.parse(strategistRes.structuredOutput);
    log(`Hypothesis: ${proposal.hypothesis}`);

    // Apply candidate mutation temporarily
    const mutated = applyProposalToMemory(
      snapshot.profile,
      snapshot.tasteMd,
      snapshot.overrides,
      proposal
    );
    await store.saveProfile(mutated.profile);
    await store.saveTaste(mutated.tasteMd);
    await store.saveOverrides(mutated.overrides);

    // Re-run benchmark on the same cases to verify objectively!
    const caseIds = currentReport.results.map((r) => r.case_id);
    log(`Evaluating candidate gen-${targetGen} on ${caseIds.length} time-travel case(s)...`);
    const candidateReport = await runTimeTravelBenchmark({
      repoPath: options.repoPath,
      harness: options.harness,
      model,
      caseIds,
      onLog: log,
    });

    const decision = evaluateEvolutionAcceptance(
      currentReport,
      candidateReport,
      minImprovement
    );

    const logEntry: EvolutionLogEntry = {
      timestamp: new Date().toISOString(),
      from_generation: currentGen,
      to_generation: targetGen,
      source: "benchmark",
      hypothesis: proposal.hypothesis,
      accepted: decision.accepted,
      reason: decision.reason,
      before_readiness: currentReport.readiness_score,
      after_readiness: candidateReport.readiness_score,
      before_pass_rate: currentReport.pass_rate,
      after_pass_rate: candidateReport.pass_rate,
      before_taste: currentReport.avg_taste_score,
      after_taste: candidateReport.avg_taste_score,
      regressions: decision.regressions,
      improvements: decision.improvements,
    };

    if (decision.accepted) {
      log(`✅ ${decision.reason}`);
      await store.appendEvolutionLog(logEntry);
      // Tag accepted report with updated generation
      currentReport = { ...candidateReport, generation: targetGen };
    } else {
      log(`↩️  ${decision.reason} Rolling back to gen-${currentGen}...`);
      await store.restoreConfig(snapshot);
      await store.appendEvolutionLog(logEntry);
    }

    generationSummaries.push({
      fromGeneration: currentGen,
      toGeneration: targetGen,
      accepted: decision.accepted,
      hypothesis: proposal.hypothesis,
      reason: decision.reason,
      beforeReport: currentReport,
      afterReport: candidateReport,
      improvements: decision.improvements,
      regressions: decision.regressions,
    });
  }

  return {
    initialReport,
    finalReport: currentReport,
    generations: generationSummaries,
  };
}

export interface LearnFromDiffOptions {
  repoPath: string;
  agentRef: string;
  mergedRef: string;
  harness: AgentHarness;
  model?: string;
  onLog?: (msg: string) => void;
}

export async function learnFromMaintainerDiff(
  options: LearnFromDiffOptions
): Promise<{ summary: string; extractedRules: string[]; generation: number }> {
  const log = options.onLog ?? (() => {});
  const store = new FactoryStore(options.repoPath);
  const currentTaste = await store.loadTaste();
  const currentGen = await store.getCurrentGeneration();
  const model = options.model ?? options.harness.defaultModel;

  const diffRes = await git(
    ["diff", options.agentRef, options.mergedRef],
    options.repoPath
  );
  if (diffRes.exitCode !== 0) {
    throw new Error(
      `Failed to compute diff between ${options.agentRef} and ${options.mergedRef}: ${diffRes.stderr}`
    );
  }
  if (!diffRes.stdout.trim()) {
    log("No differences between agent ref and merged ref — nothing to distill.");
    return { summary: "No maintainer edits detected.", extractedRules: [], generation: currentGen };
  }

  log(
    `Distilling maintainer taste from edits (${options.agentRef.slice(0, 8)}..${options.mergedRef.slice(0, 8)})...`
  );

  const prompt = `You are distilling a human open-source maintainer's taste into \`.factory/taste.md\`.
Below is the EXACT diff of edits a human maintainer made to a factory-generated PR before merging it.

## Current .factory/taste.md
\`\`\`markdown
${currentTaste}
\`\`\`

## Maintainer's Edits (agent_draft -> human_merged)
\`\`\`diff
${diffRes.stdout.slice(0, 8000)}
\`\`\`

Task:
1. Identify every reusable convention, architectural preference, naming rule, error-handling style, or testing norm revealed by the maintainer's edits.
2. Ignore one-off business logic details that don't generalize.
3. Produce an updated, concise \`updated_taste_md\` (<= ${MAX_TASTE_LINES} lines) that integrates the new rules cleanly without duplicating existing ones.

Return ONLY valid JSON matching the schema.`;

  const res = await options.harness.run<unknown>({
    prompt,
    cwd: options.repoPath,
    model,
    policy: "readonly",
    jsonSchema: LEARN_DIFF_SCHEMA,
    timeoutSeconds: 120,
  });

  if (res.status !== "SUCCESS" || !res.structuredOutput) {
    throw new Error(
      `Taste distillation failed (${res.status}): ${res.error ?? "no output"}`
    );
  }

  const parsed = LearnDiffOutputSchema.parse(res.structuredOutput);
  const nextGen = currentGen + 1;
  const trimmedTaste = parsed.updated_taste_md
    .trim()
    .split("\n")
    .slice(0, MAX_TASTE_LINES)
    .join("\n");

  await store.saveTaste(trimmedTaste);
  await store.appendEvolutionLog({
    timestamp: new Date().toISOString(),
    from_generation: currentGen,
    to_generation: nextGen,
    source: "maintainer_diff",
    hypothesis: parsed.summary,
    accepted: true,
    reason: `Learned ${parsed.extracted_rules.length} taste rule(s) from maintainer diff ${options.agentRef.slice(0, 8)}..${options.mergedRef.slice(0, 8)}.`,
    before_readiness: null,
    after_readiness: null,
    before_pass_rate: null,
    after_pass_rate: null,
    before_taste: null,
    after_taste: null,
    regressions: [],
    improvements: parsed.extracted_rules,
  });

  return {
    summary: parsed.summary,
    extractedRules: parsed.extracted_rules,
    generation: nextGen,
  };
}
