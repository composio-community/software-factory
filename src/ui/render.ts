import chalk from "chalk";
import {
  countJudgeApproved,
  countStoppedEarly,
  countTestsPassed,
  describeProblemSources,
} from "../benchmark/runner.js";
import type {
  BenchmarkReport,
  EvolutionLogEntry,
  RepoProfile,
} from "../types.js";

function bar(ratio: number, width = 18): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return chalk.cyan("█".repeat(filled)) + chalk.dim("░".repeat(width - filled));
}

export function renderProfileCard(profile: RepoProfile): string {
  const status = profile.verified
    ? chalk.green("test command proven")
    : chalk.yellow("test command not proven");

  const lines = [
    chalk.bold.cyan("╭─ Repo profile ─────────────────────────────────────────────────────╮"),
    `  Repo:        ${chalk.bold(profile.repo_name)}   Status: ${status}`,
    `  Model:       ${chalk.magenta(profile.model)}`,
    `  Stack:       ${profile.languages.join(", ")} ${profile.package_manager ? `(${profile.package_manager})` : ""}`,
    `  Install:     ${chalk.dim(profile.install_cmd ?? "(none)")}`,
    `  Test:        ${chalk.white(profile.test_cmd)}`,
    profile.lint_cmd ? `  Lint:        ${chalk.dim(profile.lint_cmd)}` : null,
    profile.typecheck_cmd ? `  Typecheck:   ${chalk.dim(profile.typecheck_cmd)}` : null,
    `  Risk Zones:  ${profile.risk_zones.length} rules (${profile.risk_zones.filter((z) => z.level === "forbidden").length} forbidden)`,
    profile.verification_notes
      ? `  Notes:       ${chalk.dim(profile.verification_notes)}`
      : null,
    chalk.bold.cyan("╰────────────────────────────────────────────────────────────────────╯"),
  ].filter(Boolean) as string[];

  return lines.join("\n");
}

export function renderScorecard(report: BenchmarkReport): string {
  const scoreColor =
    report.readiness_score >= 80
      ? chalk.bold.green
      : report.readiness_score >= 55
        ? chalk.bold.yellow
        : chalk.bold.red;

  const lines = [
    "",
    chalk.bold.cyan("╔══════════════════════════════════════════════════════════════════════╗"),
    chalk.bold.cyan("║") +
      chalk.bold("   SOFTWARE FACTORY · SCORECARD                                       ") +
      chalk.bold.cyan("║"),
    chalk.bold.cyan("╠══════════════════════════════════════════════════════════════════════╣"),
    `  Repo:         ${chalk.bold(report.repo_name)}   Model: ${chalk.magenta(report.model)}`,
    `  Tests passed: ${chalk.bold(`${countTestsPassed(report)}/${report.total_cases}`)}  ${bar(report.total_cases > 0 ? countTestsPassed(report) / report.total_cases : 0)}  (the maintainers' held-back tests)`,
    `  Task text:    ${describeProblemSources(report)}`,
    `  Stopped early (budget or error): ${countStoppedEarly(report)}/${report.total_cases}`,
    `  Cost/Time:    ${report.total_cost_usd !== null ? `$${report.total_cost_usd.toFixed(2)} · ` : ""}${report.total_tokens.toLocaleString()} tokens · ${report.total_duration_seconds.toFixed(1)}s`,
    chalk.dim("  A model's opinion of the fixes, kept apart from the count above:"),
    `  Judge approved: ${countJudgeApproved(report)}/${report.total_cases}   Functional ${(report.avg_functional_score * 100).toFixed(0)}%   Taste ${(report.avg_taste_score * 100).toFixed(0)}%   Readiness ${scoreColor(`${report.readiness_score.toFixed(1)}/100`)} ${chalk.dim("(a rough blend)")}`,
    chalk.bold.cyan("╠══════════════════════════════════════════════════════════════════════╣"),
  ];

  for (const r of report.results) {
    const icon =
      r.outcome === "success"
        ? chalk.green("✓")
        : r.outcome === "flawed"
          ? chalk.red("✗")
          : r.outcome === "blocked"
            ? chalk.yellow("!")
            : chalk.blue("?");
    const label = `${r.case_id}  ${r.title.slice(0, 38).padEnd(38)}`;
    const stopped =
      r.solver_status && r.solver_status !== "SUCCESS"
        ? chalk.yellow(`  ${r.solver_status}`)
        : "";
    const metrics = `tests:${r.hidden_tests_passed ? chalk.green("PASS") : chalk.red("FAIL")}  taste:${(r.taste_score * 100).toFixed(0).padStart(3)}%  ${chalk.dim(r.problem_source)}${stopped}`;
    lines.push(`  ${icon} ${label}  ${metrics}`);
  }

  lines.push(
    chalk.bold.cyan("╚══════════════════════════════════════════════════════════════════════╝")
  );
  return lines.join("\n");
}

export function renderEvolutionTrajectory(entries: EvolutionLogEntry[]): string {
  // Only people who use the experimental `evolve` or `learn` commands have anything to show
  if (entries.length === 0) return "";

  const lines = [chalk.bold.cyan("\nEdits tried by `evolve` and `learn` (.factory/evolution-log.jsonl)")];
  for (const e of entries) {
    const badge = e.accepted ? chalk.green("KEPT") : chalk.yellow("ROLLBACK");
    const scoreDelta =
      e.before_readiness !== null && e.after_readiness !== null
        ? `${e.before_readiness.toFixed(1)} -> ${e.after_readiness.toFixed(1)}`
        : e.source;
    lines.push(
      `  [${badge}] gen-${e.from_generation} -> gen-${e.to_generation} (${scoreDelta}): ${e.hypothesis}`
    );
    if (e.improvements.length > 0) {
      lines.push(chalk.green(`          + ${e.improvements.slice(0, 3).join(" | ")}`));
    }
    if (e.regressions.length > 0) {
      lines.push(chalk.red(`          - ${e.regressions.slice(0, 3).join(" | ")}`));
    }
  }
  return lines.join("\n");
}
