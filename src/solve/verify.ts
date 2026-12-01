import type { RepoProfile } from "../types.js";
import { applyPatch, createTimeTravelSandbox } from "../utils/git.js";
import {
  checkStatus,
  expectedFailureTimeoutSeconds,
  installDependencies,
  runCheck,
  tail,
} from "../utils/snapshot.js";

/**
 * - verified: the repo's checks pass with the change, and the tests it adds do not pass without its fix
 * - unproven: the checks pass, but no added test shows the problem existed
 * - failed:   the checks do not pass with the change applied
 */
export type ChangeVerdict = "verified" | "unproven" | "failed";

export interface PatchCheck {
  passed: boolean;
  /** How far the check got. Only a result at "checks" says anything about the tests themselves. */
  stage: "apply" | "install" | "checks";
  timedOut: boolean;
  output: string;
  /** How long the check commands took, added up. */
  durationSeconds: number;
}

/** Runs the repo's checks in a clean copy of `baseSha` with `patch` applied. */
export async function checkPatch(params: {
  repoPath: string;
  baseSha: string;
  profile: RepoProfile;
  patch: string;
  commands: string[];
  timeoutSeconds?: number;
}): Promise<PatchCheck> {
  const { sandboxDir, cleanup } = await createTimeTravelSandbox(params.repoPath, params.baseSha);
  try {
    const patchRes = await applyPatch(sandboxDir, params.patch);
    if (patchRes.exitCode !== 0) {
      return {
        passed: false,
        stage: "apply",
        timedOut: false,
        durationSeconds: 0,
        output: `The changes could not be applied to a clean checkout: ${patchRes.stderr || patchRes.stdout}`,
      };
    }
    const installRes = await installDependencies(params.profile, sandboxDir);
    if (installRes && installRes.exitCode !== 0) {
      return {
        passed: false,
        stage: "install",
        timedOut: installRes.timedOut,
        durationSeconds: 0,
        output: `Dependency install failed:\n${tail(installRes, 1500)}`,
      };
    }
    let output = "";
    let durationSeconds = 0;
    for (const cmd of params.commands) {
      const res = await runCheck(cmd, sandboxDir, params.timeoutSeconds);
      output += `$ ${cmd}\n${tail(res, 2000)}\n`;
      durationSeconds += res.durationSeconds;
      const status = checkStatus(res);
      if (status !== "pass") {
        return {
          passed: false,
          stage: "checks",
          timedOut: status === "timeout",
          durationSeconds,
          output: output.trim(),
        };
      }
    }
    return { passed: true, stage: "checks", timedOut: false, durationSeconds, output: output.trim() };
  } finally {
    await cleanup();
  }
}

/**
 * Judges a change by the repo's own checks. The agent's patch and other people's open pull
 * requests both go through this, so they are held to the same standard.
 *
 * Each reason starts with a line written here. Any command output follows on later lines.
 */
export async function verifyChange(params: {
  repoPath: string;
  baseSha: string;
  profile: RepoProfile;
  /** The checks that must pass with the change applied (test command, then typecheck if any). */
  commands: string[];
  fullPatch: string;
  /** Only the test files from the change. Empty when it adds or changes no test. */
  testOnlyPatch: string;
  /**
   * The command that runs the added tests, when the repo's own test command does not.
   * Defaults to the repo's test command.
   */
  testCommand?: string;
  /** How long the test command took on the unchanged repo. */
  baselineSeconds: number;
}): Promise<{ verdict: ChangeVerdict; reasons: string[] }> {
  const base = { repoPath: params.repoPath, baseSha: params.baseSha, profile: params.profile };

  const withChange = await checkPatch({ ...base, patch: params.fullPatch, commands: params.commands });
  if (!withChange.passed) {
    const what =
      withChange.stage === "apply"
        ? "The change does not apply to the current code."
        : withChange.stage === "install"
          ? "Dependencies would not install with the change applied."
          : "The repo's checks do not pass with the change applied.";
    return { verdict: "failed", reasons: [`${what}\n${withChange.output.slice(-1200)}`] };
  }

  if (!params.testOnlyPatch.trim()) {
    return {
      verdict: "unproven",
      reasons: ["The repo's checks pass with the change, but it adds no test, so nothing shows the problem existed."],
    };
  }

  // The added tests alone, without the fix, must not pass. Otherwise they prove nothing.
  // The run with the change just passed, so its length says how long a failing run may take
  const limit = expectedFailureTimeoutSeconds(
    Math.max(params.baselineSeconds, withChange.durationSeconds)
  );
  const testsOnly = await checkPatch({
    ...base,
    patch: params.testOnlyPatch,
    commands: [params.testCommand ?? params.profile.test_cmd],
    timeoutSeconds: limit,
  });
  if (testsOnly.passed) {
    return {
      verdict: "unproven",
      reasons: [
        "The repo's checks pass with the change, but the added tests also pass without the fix, so they do not show the problem.",
      ],
    };
  }
  if (testsOnly.stage !== "checks") {
    return {
      verdict: "unproven",
      reasons: [
        "The repo's checks pass with the change, but the added tests could not be run on their own, so nothing shows the problem existed.",
      ],
    };
  }
  if (testsOnly.timedOut) {
    return {
      verdict: "verified",
      reasons: [
        `Without the fix the added tests hang and never fail (stopped after ${limit}s). A test that fails quickly would be kinder to the next person who breaks it.`,
      ],
    };
  }
  return { verdict: "verified", reasons: [] };
}
