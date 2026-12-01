/** Reads JSON from a model reply, whether it came bare or inside a fenced code block. */
export function tryExtractJson<T>(raw: string): T | undefined {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
