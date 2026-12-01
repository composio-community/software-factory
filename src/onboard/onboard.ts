import { z } from "zod";
import type { AgentHarness, AgentStepEvent } from "../harness/types.js";
import { FactoryStore } from "../storage/factory-store.js";
import { RepoProfileSchema, type RepoProfile } from "../types.js";
import { createTimeTravelSandbox, execCmd, git } from "../utils/git.js";
import { installTimeoutSeconds, testTimeoutSeconds } from "../utils/snapshot.js";
import { scanRepository, type RepoScanResult } from "./scanner.js";

const ONBOARD_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    languages: { type: "array", items: { type: "string" } },
    package_manager: { type: ["string", "null"] },
    install_cmd: { type: ["string", "null"] },
    test_cmd: { type: "string" },
    test_single_cmd: { type: ["string", "null"] },
    lint_cmd: { type: ["string", "null"] },
    typecheck_cmd: { type: ["string", "null"] },
    risk_zones: {
      type: "array",
      items: {
        type: "object",
        properties: {
          glob: { type: "string" },
          level: { type: "string", enum: ["low", "medium", "high", "forbidden"] },
          reason: { type: "string" },
        },
        required: ["glob", "level", "reason"],
      },
    },
    taste_md: { type: "string" },
  },
  required: [
    "languages",
    "package_manager",
    "install_cmd",
    "test_cmd",
    "test_single_cmd",
    "lint_cmd",
    "typecheck_cmd",
    "risk_zones",
    "taste_md",
  ],
};

const OnboardAgentOutputSchema = z.object({
  languages: z.array(z.string()),
  package_manager: z.string().nullable(),
  install_cmd: z.string().nullable(),
  test_cmd: z.string(),
  test_single_cmd: z.string().nullable(),
  lint_cmd: z.string().nullable(),
  typecheck_cmd: z.string().nullable(),
  risk_zones: z.array(
    z.object({
      glob: z.string(),
      level: z.enum(["low", "medium", "high", "forbidden"]),
      reason: z.string(),
    })
  ),
  taste_md: z.string(),
});

const REPAIR_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    install_cmd: { type: ["string", "null"] },
    test_cmd: { type: "string" },
    diagnosis: { type: "string" },
  },
  required: ["install_cmd", "test_cmd", "diagnosis"],
};

const RepairOutputSchema = z.object({
  install_cmd: z.string().nullable(),
  test_cmd: z.string(),
  diagnosis: z.string(),
});

export interface OnboardOptions {
  repoPath: string;
  repoName?: string;
  harness: AgentHarness;
  model?: string;
  skipVerify?: boolean;
  maxRepairAttempts?: number;
  onLog?: (msg: string) => void;
  onAgentEvent?: (ev: AgentStepEvent) => void;
}

export interface OnboardResult {
  profile: RepoProfile;
  tasteMd: string;
  scan: RepoScanResult;
  verification: {
    ran: boolean;
    passed: boolean;
    attempts: number;
    durationSeconds: number;
    output: string;
  };
}

function buildOnboardPrompt(scan: RepoScanResult): string {
  return `You are the Auto-Onboarding Architect for an autonomous open-source software factory.
Your job is to inspect this repository (${scan.repoName}) and synthesize an exact, minimal, executable Factory Profile and initial Maintainer Taste guide.

Here is the deterministic repository pre-scan:
- Top-level files: ${scan.topLevelFiles.join(", ")}
- Detected languages: ${scan.detectedLanguages.join(", ")}
- Detected package manager: ${scan.packageManager ?? "unknown"}
- Heuristic command defaults: ${JSON.stringify(scan.suggestedDefaults)}

Manifest snippets:
${JSON.stringify(scan.manifestSnippets, null, 2)}

CI Workflow snippets:
${JSON.stringify(scan.workflowSnippets, null, 2)}

Maintainer Docs / Templates:
${JSON.stringify(scan.docSnippets, null, 2)}

Older commit subjects (for commit style only):
${scan.recentCommitSubjects.join("\n") || "(not enough history)"}

Requirements:
1. Determine the EXACT shell commands that run non-interactively in a fresh local checkout:
   - \`install_cmd\`: command to install dependencies (or null if none needed / stdlib-only). Prefer fast deterministic commands.
   - \`test_cmd\`: fast, non-interactive command to run the test suite (never watch mode! e.g. \`vitest run\`, \`pytest\`, \`go test ./...\`, \`npm test\`).
   - \`test_single_cmd\`: template with \`{file}\` placeholder for running a single test file, or null.
   - \`lint_cmd\` / \`typecheck_cmd\`: non-interactive commands or null.
2. Define \`risk_zones\`: always include \`.github/workflows/**\` as \`forbidden\` (supply-chain security), docs/README as \`low\`, and core/public API paths as \`high\`.
3. Write a concise, sharp \`taste_md\` (<= 40 lines of Markdown) capturing the repository's real coding conventions, commit/test style, and boundaries inferred from docs and commit history. No generic fluff.

Return ONLY valid JSON matching the provided schema.`;
}

function buildRepairPrompt(
  profile: RepoProfile,
  failedStage: "install" | "test",
  command: string,
  output: string
): string {
  return `The Factory Onboarding Verification Gate FAILED during the "${failedStage}" stage.
Repository: ${profile.repo_name}
Current install_cmd: ${profile.install_cmd ?? "(none)"}
Current test_cmd: ${profile.test_cmd}
Failed command: ${command}

Command output (truncated):
\`\`\`
${output.slice(-3500)}
\`\`\`

Inspect the repository files if needed and propose a corrected, non-interactive \`install_cmd\` and \`test_cmd\` that will succeed in a fresh checkout, along with a 1-sentence \`diagnosis\`.
Return ONLY valid JSON matching the schema.`;
}

export async function runAutoOnboard(options: OnboardOptions): Promise<OnboardResult> {
  const log = options.onLog ?? (() => {});
  const model = options.model ?? options.harness.defaultModel;
  const maxRepairAttempts = options.maxRepairAttempts ?? 2;

  log("Scanning repository manifests, CI workflows, docs, and git history...");
  const scan = await scanRepository(options.repoPath);
  const repoName = options.repoName ?? scan.repoName;

  log(`Profiling ${repoName} with ${options.harness.name} (${model})...`);
  const agentRes = await options.harness.run<unknown>({
    prompt: buildOnboardPrompt(scan),
    cwd: options.repoPath,
    model,
    policy: "readonly",
    jsonSchema: ONBOARD_JSON_SCHEMA,
    timeoutSeconds: 180,
    onEvent: options.onAgentEvent,
  });

  if (agentRes.status !== "SUCCESS" || !agentRes.structuredOutput) {
    throw new Error(
      `Auto-onboarding profiler failed (${agentRes.status}): ${agentRes.error ?? agentRes.response}`
    );
  }

  const parsed = OnboardAgentOutputSchema.parse(agentRes.structuredOutput);

  // Always enforce `.github/workflows/**` as forbidden if the model omitted it
  const hasWorkflowGuard = parsed.risk_zones.some(
    (z) => z.glob.includes(".github/workflows") && z.level === "forbidden"
  );
  if (!hasWorkflowGuard) {
    parsed.risk_zones.unshift({
      glob: ".github/workflows/**",
      level: "forbidden",
      reason: "CI workflow modifications require explicit human authorship",
    });
  }

  let profile: RepoProfile = RepoProfileSchema.parse({
    schema_version: 1,
    repo_name: repoName,
    languages: parsed.languages,
    package_manager: parsed.package_manager,
    install_cmd: parsed.install_cmd,
    test_cmd: parsed.test_cmd,
    test_single_cmd: parsed.test_single_cmd,
    lint_cmd: parsed.lint_cmd,
    typecheck_cmd: parsed.typecheck_cmd,
    risk_zones: parsed.risk_zones,
    verified: false,
    verified_at: null,
    verification_notes: null,
    model,
  });

  let verification = {
    ran: false,
    passed: false,
    attempts: 0,
    durationSeconds: 0,
    output: "",
  };

  if (!options.skipVerify) {
    const headRes = await git(["rev-parse", "HEAD"], options.repoPath);
    if (headRes.exitCode !== 0) {
      throw new Error(`Repository has no commits to verify: ${headRes.stderr}`);
    }
    const headSha = headRes.stdout.trim();

    for (let attempt = 1; attempt <= maxRepairAttempts + 1; attempt++) {
      verification.ran = true;
      verification.attempts = attempt;
      log(
        `Verification gate (attempt ${attempt}/${maxRepairAttempts + 1}): booting isolated sandbox at HEAD...`
      );

      const { sandboxDir, cleanup } = await createTimeTravelSandbox(
        options.repoPath,
        headSha
      );

      try {
        let failedStage: "install" | "test" | null = null;
        let failedCommand = "";
        let combinedOutput = "";
        let totalDur = 0;

        if (profile.install_cmd) {
          log(`  Running install: ${profile.install_cmd}`);
          const installRes = await execCmd(profile.install_cmd, {
            cwd: sandboxDir,
            timeoutSeconds: installTimeoutSeconds(),
            untrusted: true,
          });
          totalDur += installRes.durationSeconds;
          combinedOutput += `$ ${profile.install_cmd}\n${installRes.stdout}\n${installRes.stderr}\n`;
          if (installRes.exitCode !== 0) {
            failedStage = "install";
            failedCommand = profile.install_cmd;
          }
        }

        if (!failedStage) {
          log(`  Running tests: ${profile.test_cmd}`);
          const testRes = await execCmd(profile.test_cmd, {
            cwd: sandboxDir,
            timeoutSeconds: testTimeoutSeconds(),
            untrusted: true,
          });
          totalDur += testRes.durationSeconds;
          combinedOutput += `$ ${profile.test_cmd}\n${testRes.stdout}\n${testRes.stderr}\n`;
          if (testRes.exitCode !== 0) {
            failedStage = "test";
            failedCommand = profile.test_cmd;
          }
        }

        verification.durationSeconds = totalDur;
        verification.output = combinedOutput;

        if (!failedStage) {
          verification.passed = true;
          profile.verified = true;
          profile.verified_at = new Date().toISOString();
          profile.verification_notes = `Verified cleanly in isolated sandbox (${totalDur.toFixed(1)}s, attempt ${attempt})`;
          log(`  Verification passed in ${totalDur.toFixed(1)}s.`);
          break;
        }

        log(`  Verification failed at ${failedStage} stage.`);
        if (attempt <= maxRepairAttempts) {
          log(`  Invoking ${options.harness.name} auto-repair (${model})...`);
          const repairRes = await options.harness.run<unknown>({
            prompt: buildRepairPrompt(profile, failedStage, failedCommand, combinedOutput),
            cwd: options.repoPath,
            model,
            policy: "readonly",
            jsonSchema: REPAIR_JSON_SCHEMA,
            timeoutSeconds: 120,
            onEvent: options.onAgentEvent,
          });
          if (repairRes.status === "SUCCESS" && repairRes.structuredOutput) {
            const repaired = RepairOutputSchema.parse(repairRes.structuredOutput);
            log(`  Repair diagnosis: ${repaired.diagnosis}`);
            profile.install_cmd = repaired.install_cmd;
            profile.test_cmd = repaired.test_cmd;
            profile.verification_notes = `Auto-repair attempt ${attempt}: ${repaired.diagnosis}`;
          } else {
            profile.verification_notes = `Blocked at ${failedStage}: ${combinedOutput.slice(-400)}`;
            break;
          }
        } else {
          profile.verification_notes = `Blocked after ${attempt} attempts at ${failedStage}: ${combinedOutput.slice(-400)}`;
        }
      } finally {
        await cleanup();
      }
    }
  }

  const store = new FactoryStore(options.repoPath);
  await store.saveProfile(profile);
  await store.saveTaste(parsed.taste_md);
  // Ensure overrides file exists
  await store.saveOverrides(await store.loadOverrides());

  return {
    profile,
    tasteMd: parsed.taste_md,
    scan,
    verification,
  };
}
