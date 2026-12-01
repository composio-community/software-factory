import { git } from "../utils/git.js";

// How new names are introduced across common languages. Deliberately broad: a name only
// counts as a gap if it also passes every check in `findSpecGaps`.
const DEFINITION_PATTERNS: RegExp[] = [
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, // Go functions and methods
  /\b(?:async\s+)?def\s+([A-Za-z_]\w*)/g, // Python, Ruby
  /\bclass\s+([A-Za-z_]\w*)/g,
  /\bfunction\*?\s+([A-Za-z_$][\w$]*)/g, // JavaScript, TypeScript, PHP
  /\b(?:const|let|var|val|static)\s+(?:mut\s+)?([A-Za-z_$][\w$]*)/g,
  /\bfn\s+([A-Za-z_]\w*)/g, // Rust
  /\b(?:struct|enum|trait|interface|type|protocol|module)\s+([A-Za-z_]\w*)/g,
  /^\s*([A-Za-z_]\w*)\s*(?::\s*[\w.[\], |]+)?\s*:?=(?!=)/g, // plain assignments and constants
];

function addedLines(patch: string): string[] {
  return patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wholeWord(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
}

/** Names the real fix introduces, read from the lines it adds. */
export function extractDefinedNames(codePatch: string): string[] {
  const names = new Set<string>();
  for (const line of addedLines(codePatch)) {
    for (const pattern of DEFINITION_PATTERNS) {
      pattern.lastIndex = 0;
      for (const match of line.matchAll(pattern)) {
        const name = match[1];
        if (name && name.length >= 3) names.add(name);
      }
    }
  }
  return [...names];
}

/**
 * Finds names the held-back tests depend on that a solver could not have known:
 * introduced by the real fix, used by the tests, absent from the repo before the fix,
 * and never mentioned in the task text.
 *
 * A case with such a gap fails however good the solver's fix is, because the tests look
 * for a name it had no way to guess. Those cases measure luck, not ability.
 */
export async function findSpecGaps(params: {
  repoPath: string;
  parentSha: string;
  codePatch: string;
  testPatch: string;
  taskText: string;
}): Promise<string[]> {
  const testText = addedLines(params.testPatch).join("\n");
  const gaps: string[] = [];

  for (const name of extractDefinedNames(params.codePatch)) {
    const word = wholeWord(name);
    if (!word.test(testText)) continue; // tests do not depend on it
    if (word.test(params.taskText)) continue; // the task text tells the solver the name

    // Already in the repo before the fix? Then it is discoverable, not a new name.
    const existing = await git(
      ["grep", "-q", "-w", "-F", "-e", name, params.parentSha, "--"],
      params.repoPath
    );
    if (existing.exitCode === 0) continue;

    gaps.push(name);
  }
  return gaps.sort();
}
