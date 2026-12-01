import fs from "node:fs/promises";
import path from "node:path";
import type { AgentHarness } from "../harness/types.js";
import type { RepoProfile } from "../types.js";
import { checkStatus, runCheck } from "../utils/snapshot.js";

// Files that mark the root of a package or module, in any of the common ecosystems
const MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "setup.py",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "composer.json",
  "mix.exs",
];

const COMMAND_SCHEMA = {
  type: "object",
  properties: {
    test_command: {
      type: "string",
      description: "One shell command, run from the repository root, with no interactive or watch mode.",
    },
  },
  required: ["test_command"],
};

/** The nearest folder at or above `file` that holds a manifest, relative to the repo root. */
async function nearestPackageDir(root: string, file: string): Promise<string | null> {
  let dir = path.dirname(file);
  for (;;) {
    for (const manifest of MANIFESTS) {
      const exists = await fs
        .stat(path.join(root, dir, manifest))
        .then(() => true)
        .catch(() => false);
      if (exists) return dir === "." ? "" : dir;
    }
    if (dir === "." || dir === "") return null;
    dir = path.dirname(dir);
  }
}

/** What a model needs to see to name a test command: each package's manifest, trimmed. */
async function describePackage(root: string, dir: string): Promise<string> {
  const lines = [`Package folder: ${dir || "(repository root)"}`];
  for (const manifest of MANIFESTS) {
    const text = await fs.readFile(path.join(root, dir, manifest), "utf8").catch(() => null);
    if (text === null) continue;
    if (manifest === "package.json") {
      try {
        const pkg = JSON.parse(text) as { name?: string; scripts?: Record<string, string> };
        lines.push(`  package.json name: ${pkg.name ?? "(none)"}`);
        lines.push(`  package.json scripts: ${JSON.stringify(pkg.scripts ?? {})}`);
      } catch {
        lines.push("  package.json (unreadable)");
      }
    } else {
      lines.push(`  ${manifest}:\n${text.slice(0, 1200)}`);
    }
  }
  return lines.join("\n");
}

/**
 * Finds a test command for the part of a repo that `files` belong to, for repos whose full
 * test command cannot run on this machine. A model proposes the command from the manifests
 * of the packages involved, and it is only accepted if it then passes in `cleanCopyDir`,
 * a clean copy of the repo with dependencies installed.
 *
 * Returns null when no command could be found or the one proposed does not pass.
 */
export async function findScopedTestCommand(params: {
  cleanCopyDir: string;
  files: string[];
  profile: RepoProfile;
  harness: AgentHarness;
  model?: string;
}): Promise<{ command: string | null; seconds: number; costUsd: number; tokens: number }> {
  const none = (costUsd = 0, tokens = 0) => ({ command: null, seconds: 0, costUsd, tokens });

  const counts = new Map<string, number>();
  for (const file of params.files) {
    const dir = await nearestPackageDir(params.cleanCopyDir, file);
    if (dir !== null) counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  // Most-touched packages first, the repository root last: the narrowest scope is wanted
  const dirs = [...counts.entries()]
    .sort((a, b) => Number(a[0] === "") - Number(b[0] === "") || b[1] - a[1])
    .map(([dir]) => dir)
    .slice(0, 4);
  if (dirs.length === 0) return none();

  const packages = await Promise.all(dirs.map((dir) => describePackage(params.cleanCopyDir, dir)));
  const prompt = [
    "A change to a repository touches the files listed below. The repository's full test command cannot run on this machine, so name a narrower one.",
    "Give ONE shell command, run from the repository root, that runs the whole test suite of the package or module most of these files belong to. Use the repository's own package manager and that package's own test script where there is one. No watch mode, and nothing that needs a network service.",
    "",
    `Package manager: ${params.profile.package_manager ?? "unknown"}`,
    `Install command already run: ${params.profile.install_cmd ?? "(none)"}`,
    `Full test command (not usable here): ${params.profile.test_cmd}`,
    "",
    "Files touched:",
    ...params.files.slice(0, 40).map((f) => `- ${f}`),
    "",
    "Packages those files belong to:",
    ...packages,
  ].join("\n");

  const res = await params.harness.run<{ test_command?: unknown }>({
    prompt,
    cwd: params.cleanCopyDir,
    model: params.model,
    policy: "judge",
    jsonSchema: COMMAND_SCHEMA,
    timeoutSeconds: 120,
  });
  const costUsd = res.usage.cost_usd ?? 0;
  const tokens = res.usage.total_tokens;
  const proposed = res.structuredOutput?.test_command;
  if (res.status !== "SUCCESS" || typeof proposed !== "string" || !proposed.trim()) {
    return none(costUsd, tokens);
  }

  // A proposal counts for nothing until it has been seen to pass on the unchanged code
  const run = await runCheck(proposed.trim(), params.cleanCopyDir);
  if (checkStatus(run) !== "pass") return none(costUsd, tokens);
  return { command: proposed.trim(), seconds: run.durationSeconds, costUsd, tokens };
}
