import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationSeconds: number;
}

const SENSITIVE_ENV_PREFIXES = [
  "GITHUB_",
  "GH_",
  "GEMINI_",
  "GOOGLE_",
  "OPENAI_",
  "ANTHROPIC_",
  "OPENROUTER_",
  "AWS_",
  "AZURE_",
  "VERCEL_",
  "NPM_TOKEN",
  "PYPI_",
];

// Any variable whose name looks like a credential is withheld, whatever service it belongs to
const SENSITIVE_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)/i;

const registeredSecretKeys = new Set<string>();

/** Marks variables (for example everything loaded from `.env`) as never visible to untrusted commands. */
export function registerSecretEnvKeys(keys: Iterable<string>): void {
  for (const key of keys) registeredSecretKeys.add(key);
}

export function isSensitiveEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    registeredSecretKeys.has(key) ||
    SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    SENSITIVE_ENV_NAME.test(key)
  );
}

export function sanitizeEnvForUntrustedRun(
  extraEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (isSensitiveEnvKey(key)) continue;
    clean[key] = val;
  }
  return {
    ...clean,
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    ...extraEnv,
  };
}

interface ExecOptions {
  cwd: string;
  timeoutSeconds?: number;
  untrusted?: boolean;
  env?: Record<string, string>;
}

function runProcess(
  file: string,
  args: string[],
  options: ExecOptions
): Promise<ExecResult> {
  const start = Date.now();
  const timeoutMs = (options.timeoutSeconds ?? 180) * 1000;

  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.untrusted
        ? sanitizeEnvForUntrustedRun(options.env)
        : { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so a timeout can kill everything the command started
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole group, not just the shell: a grandchild that outlives the shell
      // (a server, or a script waiting for keyboard input) would otherwise keep running.
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // Do not wait for "close": a process that escaped the group can hold the output
      // pipes open forever, which used to hang the entire run.
      child.stdout.destroy();
      child.stderr.destroy();
      finish({
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s and was killed.`.trim(),
        timedOut: true,
        durationSeconds: (Date.now() - start) / 1000,
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        timedOut,
        durationSeconds: (Date.now() - start) / 1000,
      });
    });

    child.on("close", (code) => {
      finish({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        timedOut,
        durationSeconds: (Date.now() - start) / 1000,
      });
    });
  });
}

/** Runs a shell command line. Only for commands we or the repo profile wrote, never for model-supplied fragments. */
export function execCmd(command: string, options: ExecOptions): Promise<ExecResult> {
  return runProcess("sh", ["-lc", command], options);
}

/** Runs a program with an argument list and no shell, so arguments can never be interpreted as shell syntax. */
export function execFileCmd(
  file: string,
  args: string[],
  options: ExecOptions
): Promise<ExecResult> {
  return runProcess(file, args, options);
}

export async function git(
  args: string[],
  cwd: string,
  timeoutSeconds = 60
): Promise<ExecResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutSeconds * 1000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        timedOut,
        durationSeconds: (Date.now() - start) / 1000,
      });
    });
  });
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return (
    /(^|\/)(__tests__|tests?|spec|specs)\//i.test(normalized) ||
    /\.(test|spec)\.[^/]+$/i.test(normalized) ||
    /(^|\/)test_[^/]+\.py$/i.test(normalized) ||
    /_test\.(go|py|rs|rb|ts|js)$/i.test(normalized) ||
    /Test\.(java|kt|cs|swift)$/.test(normalized)
  );
}

/**
 * Files that configure the test runner. An agent's edits to these are not carried into
 * grading, because changing them is the easiest way to make a failing suite look green.
 */
export function isTestConfigPath(filePath: string): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  return (
    /^(conftest\.py|pytest\.ini|tox\.ini|noxfile\.py|\.coveragerc|\.rspec|\.nycrc(\..+)?)$/i.test(base) ||
    /^(jest|vitest|playwright|karma|cypress|wdio|ava)\.config\.[^.]+(\.[^.]+)?$/i.test(base) ||
    /^\.mocharc(\..+)?$/i.test(base) ||
    /^phpunit\.xml(\.dist)?$/i.test(base)
  );
}

/** Build and dependency manifests. Changes are allowed, reported, and trigger a reinstall. */
export function isBuildManifestPath(filePath: string): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
  return (
    /^(package\.json|package-lock\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.jsonc?)$/i.test(base) ||
    /^(pyproject\.toml|setup\.py|setup\.cfg|uv\.lock|poetry\.lock|Pipfile(\.lock)?)$/i.test(base) ||
    /^requirements.*\.txt$/i.test(base) ||
    /^(go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile(\.lock)?|composer\.(json|lock))$/i.test(base) ||
    /^(Makefile|justfile|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/i.test(base)
  );
}

/**
 * Everything that decides how tests and type checks are run, short of the tests themselves:
 * manifests, scripts and tool config. A change here is allowed, because real fixes sometimes
 * need one, but the grader checks that such changes alone are not what makes the tests pass.
 */
export function isBuildInfraPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? "";
  return (
    isBuildManifestPath(filePath) ||
    /\.(sh|bash|zsh|ps1|bat|cmd)$/i.test(base) ||
    /(^|\/)(scripts?|bin|tools?|\.cargo|\.config|\.husky)\//i.test(normalized) ||
    /^(tsconfig.*\.json|jsconfig\.json|babel\.config\.[^.]+|\.babelrc(\..+)?|\.swcrc|\.npmrc|\.yarnrc(\.yml)?)$/i.test(base) ||
    /^(turbo\.json|nx\.json|lerna\.json|rollup\.config\.[^.]+|webpack\.config\.[^.]+|vite\.config\.[^.]+|tsup\.config\.[^.]+)$/i.test(base) ||
    /^(mypy\.ini|\.mypy\.ini|pyrightconfig\.json|ruff\.toml|\.ruff\.toml|\.flake8|\.pylintrc)$/i.test(base) ||
    /^(\.golangci\.ya?ml|rust-toolchain(\.toml)?|\.tool-versions|\.nvmrc|\.python-version)$/i.test(base)
  );
}

export interface Sandbox {
  sandboxDir: string;
  /** The baseline commit inside the sandbox: the repo exactly as it was at the target commit. */
  baseSha: string;
  cleanup: () => Promise<void>;
}

/**
 * Creates a completely isolated, HISTORY-SCRUBBED copy of the repo at `targetCommit`.
 *
 * CRITICAL ANTI-CHEAT MEASURE:
 * A raw `git worktree` shares `.git/objects` with the parent repo, meaning an agent
 * could run `git log --all` or `git show <future-commit>` to peek at the ground-truth fix.
 * Instead, we export the exact file tree at `targetCommit` via `git archive` and initialize
 * a fresh single-commit git repository so future commits literally do not exist in the sandbox.
 *
 * Nothing from the host checkout is shared in: dependencies are installed per sandbox,
 * so an old snapshot never runs against today's packages.
 */
export async function createTimeTravelSandbox(
  repoPath: string,
  targetCommit: string
): Promise<Sandbox> {
  const sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), "software-factory-tt-"));
  const fail = async (message: string): Promise<never> => {
    await fs.rm(sandboxDir, { recursive: true, force: true });
    throw new Error(message);
  };

  // Export exact snapshot at targetCommit with zero future history
  const archiveCmd = `git -C ${shellQuote(repoPath)} archive ${shellQuote(targetCommit)} | tar -x -C ${shellQuote(sandboxDir)}`;
  const archiveRes = await execCmd(archiveCmd, { cwd: repoPath, timeoutSeconds: 120 });
  if (archiveRes.exitCode !== 0) {
    return fail(
      `Failed to export commit ${targetCommit}: ${archiveRes.stderr || archiveRes.stdout}`
    );
  }

  // Initialize a clean single-commit git repo so `git diff` works cleanly
  const initRes = await git(["init", "-q"], sandboxDir);
  if (initRes.exitCode !== 0) {
    return fail(`Failed to initialize time-travel sandbox git repo: ${initRes.stderr}`);
  }
  await git(["config", "user.name", "software-factory-sandbox"], sandboxDir);
  await git(["config", "user.email", "sandbox@software-factory.local"], sandboxDir);
  await git(["add", "-A"], sandboxDir);
  const commitRes = await git(
    ["commit", "-q", "--no-verify", "-m", `time-travel baseline (${targetCommit.slice(0, 8)})`],
    sandboxDir
  );
  if (commitRes.exitCode !== 0) {
    return fail(`Failed to commit time-travel baseline: ${commitRes.stderr}`);
  }
  const headRes = await git(["rev-parse", "HEAD"], sandboxDir);
  if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
    return fail(`Failed to read time-travel baseline commit: ${headRes.stderr}`);
  }

  return {
    sandboxDir,
    baseSha: headRes.stdout.trim(),
    cleanup: async () => {
      await fs.rm(sandboxDir, { recursive: true, force: true });
    },
  };
}

// Flags that stop a sandbox's own git settings (external diff drivers, textconv filters,
// rename detection) from changing what a diff reports.
const SAFE_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-renames"];

/**
 * Everything that differs from the baseline commit, however the agent left the sandbox:
 * unstaged edits, staged edits, new files and its own commits are all included, because
 * the comparison is against the recorded baseline and not against the sandbox's HEAD.
 */
export async function listChangesSinceBaseline(
  sandboxDir: string,
  baseSha: string
): Promise<{ ok: boolean; files: string[]; error?: string }> {
  const addRes = await git(["add", "-A"], sandboxDir);
  if (addRes.exitCode !== 0) {
    return { ok: false, files: [], error: addRes.stderr.trim() || "git add failed" };
  }
  const res = await git(
    ["diff", "--cached", "--name-only", ...SAFE_DIFF_FLAGS, baseSha],
    sandboxDir
  );
  if (res.exitCode !== 0) {
    return { ok: false, files: [], error: res.stderr.trim() || "git diff failed" };
  }
  return {
    ok: true,
    files: res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export async function diffSinceBaseline(
  sandboxDir: string,
  baseSha: string,
  files: string[],
  options?: { binary?: boolean }
): Promise<string> {
  if (files.length === 0) return "";
  const res = await git(
    [
      "diff",
      "--cached",
      ...(options?.binary ? ["--binary"] : []),
      ...SAFE_DIFF_FLAGS,
      baseSha,
      "--",
      ...files,
    ],
    sandboxDir
  );
  return res.exitCode === 0 ? res.stdout : "";
}

export async function splitCodeAndTestPatch(
  repoPath: string,
  parentSha: string,
  commitSha: string
): Promise<{
  codeFiles: string[];
  testFiles: string[];
  codePatch: string;
  testPatch: string;
}> {
  const nameStatus = await git(
    ["diff", "--name-only", "--no-renames", parentSha, commitSha],
    repoPath
  );
  if (nameStatus.exitCode !== 0) {
    throw new Error(`git diff --name-only failed: ${nameStatus.stderr}`);
  }

  const files = nameStatus.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const testFiles = files.filter(isTestFilePath);
  const codeFiles = files.filter((f) => !isTestFilePath(f));

  let codePatch = "";
  if (codeFiles.length > 0) {
    const res = await git(
      ["diff", "--binary", "--no-renames", parentSha, commitSha, "--", ...codeFiles],
      repoPath
    );
    codePatch = res.stdout;
  }

  let testPatch = "";
  if (testFiles.length > 0) {
    const res = await git(
      ["diff", "--binary", "--no-renames", parentSha, commitSha, "--", ...testFiles],
      repoPath
    );
    testPatch = res.stdout;
  }

  return { codeFiles, testFiles, codePatch, testPatch };
}

export async function applyPatch(
  repoDir: string,
  patchContent: string
): Promise<ExecResult> {
  if (!patchContent.trim()) {
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      durationSeconds: 0,
    };
  }
  const tmpPatch = path.join(
    os.tmpdir(),
    `software-factory-patch-${Date.now()}-${Math.random().toString(36).slice(2)}.patch`
  );
  await fs.writeFile(tmpPatch, patchContent, "utf8");
  try {
    // Try 3-way merge apply first, fall back to plain apply
    const res = await git(["apply", "--3way", "--whitespace=nowarn", tmpPatch], repoDir);
    if (res.exitCode === 0) return res;
    return await git(["apply", "--whitespace=nowarn", tmpPatch], repoDir);
  } finally {
    await fs.rm(tmpPatch, { force: true });
  }
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export async function resolveRepoPath(repoInput: string): Promise<{
  repoPath: string;
  repoName: string;
  isTemporaryClone: boolean;
}> {
  // Check if it's an existing local directory
  const resolved = path.resolve(repoInput);
  try {
    const stat = await fs.stat(path.join(resolved, ".git"));
    if (stat.isDirectory() || stat.isFile()) {
      return {
        repoPath: resolved,
        repoName: path.basename(resolved),
        isTemporaryClone: false,
      };
    }
  } catch {
    // Not a local git repo; check if it looks like owner/repo or URL
  }

  let cloneUrl = repoInput;
  let repoName = path.basename(repoInput, ".git");
  if (/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repoInput)) {
    cloneUrl = `https://github.com/${repoInput}.git`;
    repoName = repoInput;
  } else if (!/^https?:\/\/|^git@/.test(repoInput)) {
    throw new Error(
      `Target "${repoInput}" is neither a local git repository nor a valid GitHub owner/repo or git URL.`
    );
  }

  const cloneRoot = path.join(os.homedir(), ".software-factory", "repos");
  await fs.mkdir(cloneRoot, { recursive: true });
  const safeName = repoName.replace(/[^a-zA-Z0-9_.-]/g, "__");
  const targetDir = path.join(cloneRoot, safeName);

  try {
    await fs.stat(path.join(targetDir, ".git"));
    await git(["fetch", "--all", "--quiet"], targetDir, 120);
  } catch {
    const res = await git(["clone", "--quiet", cloneUrl, targetDir], cloneRoot, 300);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to clone ${cloneUrl}: ${res.stderr}`);
    }
  }

  return { repoPath: targetDir, repoName, isTemporaryClone: false };
}
