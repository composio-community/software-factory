import fs from "node:fs/promises";
import path from "node:path";
import { git } from "../utils/git.js";

export interface RepoScanResult {
  repoName: string;
  topLevelFiles: string[];
  detectedLanguages: string[];
  packageManager: string | null;
  manifestSnippets: Record<string, string>;
  workflowSnippets: Record<string, string>;
  docSnippets: Record<string, string>;
  recentCommitSubjects: string[];
  suggestedDefaults: {
    install_cmd: string | null;
    test_cmd: string | null;
    lint_cmd: string | null;
    typecheck_cmd: string | null;
  };
}

/** The most recent non-merge commits are reserved for mining benchmark cases. */
export const EVAL_HISTORY_WINDOW = 500;

async function readTruncated(filePath: string, maxChars = 6000): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath, "utf8");
    if (content.length <= maxChars) return content;
    return content.slice(0, maxChars) + "\n... [truncated]";
  } catch {
    return null;
  }
}

export async function scanRepository(repoPath: string): Promise<RepoScanResult> {
  const repoName = path.basename(repoPath);
  const entries = await fs.readdir(repoPath);
  const topLevelFiles = entries.filter((e) => !e.startsWith(".git")).sort();

  const manifestCandidates = [
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "Makefile",
    "Dockerfile",
    ".devcontainer/devcontainer.json",
  ];
  const manifestSnippets: Record<string, string> = {};
  for (const rel of manifestCandidates) {
    const content = await readTruncated(path.join(repoPath, rel), 5000);
    if (content) manifestSnippets[rel] = content;
  }

  const workflowSnippets: Record<string, string> = {};
  const workflowsDir = path.join(repoPath, ".github", "workflows");
  try {
    const wfFiles = (await fs.readdir(workflowsDir))
      .filter((f) => /\.ya?ml$/i.test(f))
      .sort()
      .slice(0, 6);
    for (const wf of wfFiles) {
      const content = await readTruncated(path.join(workflowsDir, wf), 4500);
      if (content) workflowSnippets[`.github/workflows/${wf}`] = content;
    }
  } catch {
    // No GitHub Actions workflows
  }

  const docCandidates = [
    "AGENTS.md",
    "CLAUDE.md",
    "CONTRIBUTING.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "README.md",
  ];
  const docSnippets: Record<string, string> = {};
  for (const rel of docCandidates) {
    const content = await readTruncated(path.join(repoPath, rel), 4000);
    if (content) docSnippets[rel] = content;
  }

  // Commit subjects teach the profiler the repo's commit style. They are taken from
  // before the stretch of history that benchmark cases are mined from, so the taste
  // guide cannot pick up hints about the very fixes the agent will be tested on.
  const logRes = await git(
    [
      "log",
      "--no-merges",
      `--skip=${EVAL_HISTORY_WINDOW}`,
      "-n",
      "35",
      "--pretty=format:%h %s",
    ],
    repoPath
  );
  const recentCommitSubjects = logRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const detectedLanguages: string[] = [];
  let packageManager: string | null = null;
  let install_cmd: string | null = null;
  let test_cmd: string | null = null;
  let lint_cmd: string | null = null;
  let typecheck_cmd: string | null = null;

  if (manifestSnippets["package.json"]) {
    detectedLanguages.push(
      topLevelFiles.includes("tsconfig.json") ? "TypeScript" : "JavaScript"
    );
    if (topLevelFiles.includes("pnpm-lock.yaml")) {
      packageManager = "pnpm";
      install_cmd = "pnpm install --frozen-lockfile";
    } else if (topLevelFiles.includes("yarn.lock")) {
      packageManager = "yarn";
      install_cmd = "yarn install --frozen-lockfile";
    } else if (topLevelFiles.includes("bun.lockb") || topLevelFiles.includes("bun.lock")) {
      packageManager = "bun";
      install_cmd = "bun install";
    } else {
      packageManager = "npm";
      install_cmd = topLevelFiles.includes("package-lock.json")
        ? "npm ci"
        : "npm install";
    }

    try {
      const pkg = JSON.parse(manifestSnippets["package.json"]) as {
        scripts?: Record<string, string>;
      };
      const runPrefix = packageManager === "npm" ? "npm run" : packageManager;
      if (pkg.scripts?.test) test_cmd = `${packageManager} test`;
      if (pkg.scripts?.lint) lint_cmd = `${runPrefix} lint`;
      if (pkg.scripts?.typecheck) typecheck_cmd = `${runPrefix} typecheck`;
    } catch {
      // Malformed package.json
    }
  }

  if (manifestSnippets["pyproject.toml"] || topLevelFiles.includes("requirements.txt")) {
    detectedLanguages.push("Python");
    if (topLevelFiles.includes("uv.lock")) {
      packageManager ??= "uv";
      install_cmd ??= "uv sync";
      test_cmd ??= "uv run pytest";
    } else if (topLevelFiles.includes("poetry.lock")) {
      packageManager ??= "poetry";
      install_cmd ??= "poetry install";
      test_cmd ??= "poetry run pytest";
    } else {
      packageManager ??= "pip";
      test_cmd ??= "pytest";
    }
  }

  if (manifestSnippets["Cargo.toml"]) {
    detectedLanguages.push("Rust");
    packageManager ??= "cargo";
    test_cmd ??= "cargo test";
    lint_cmd ??= "cargo clippy --all-targets";
  }

  if (manifestSnippets["go.mod"]) {
    detectedLanguages.push("Go");
    packageManager ??= "go";
    test_cmd ??= "go test ./...";
  }

  if (detectedLanguages.length === 0) {
    detectedLanguages.push("Unknown");
  }

  return {
    repoName,
    topLevelFiles,
    detectedLanguages,
    packageManager,
    manifestSnippets,
    workflowSnippets,
    docSnippets,
    recentCommitSubjects,
    suggestedDefaults: {
      install_cmd,
      test_cmd,
      lint_cmd,
      typecheck_cmd,
    },
  };
}
