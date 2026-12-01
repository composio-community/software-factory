import type { RepoProfile } from "../types.js";
import { execCmd, type ExecResult } from "./git.js";

function envSeconds(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return parsed > 0 ? parsed : fallback;
}

/** Time allowed for one dependency install in a fresh snapshot. */
export function installTimeoutSeconds(): number {
  return envSeconds("FACTORY_INSTALL_TIMEOUT_SECONDS", 900);
}

/** Time allowed for one run of the repo's test (or typecheck) command. */
export function testTimeoutSeconds(): number {
  return envSeconds("FACTORY_TEST_TIMEOUT_SECONDS", 900);
}

/**
 * Installs the repo's dependencies inside a snapshot. Every snapshot gets its own install,
 * so an old commit is tested against the dependencies it declared, not today's.
 */
export async function installDependencies(
  profile: RepoProfile,
  sandboxDir: string
): Promise<ExecResult | null> {
  if (!profile.install_cmd) return null;
  return execCmd(profile.install_cmd, {
    cwd: sandboxDir,
    timeoutSeconds: installTimeoutSeconds(),
    untrusted: true,
  });
}

export function runCheck(
  command: string,
  sandboxDir: string,
  timeoutSeconds = testTimeoutSeconds()
): Promise<ExecResult> {
  return execCmd(command, {
    cwd: sandboxDir,
    timeoutSeconds,
    untrusted: true,
  });
}

/**
 * Time allowed for a test run that is expected to fail, given how long the same suite took
 * when it passed. A test for a deadlock hangs instead of failing, and waiting the full test
 * timeout for it would waste many minutes, so the wait is tied to the suite's normal speed.
 */
export function expectedFailureTimeoutSeconds(passingRunSeconds: number): number {
  return Math.min(testTimeoutSeconds(), Math.max(120, Math.ceil(passingRunSeconds * 3) + 60));
}

/** Pass means a clean exit. A timeout is neither a pass nor a valid failure. */
export type CheckStatus = "pass" | "fail" | "timeout";

export function checkStatus(result: ExecResult): CheckStatus {
  if (result.timedOut) return "timeout";
  return result.exitCode === 0 ? "pass" : "fail";
}

export function tail(result: ExecResult, chars = 600): string {
  return `${result.stdout}\n${result.stderr}`.trim().slice(-chars);
}
