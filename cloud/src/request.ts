/** Reject malformed JSON and non-object bodies before a route reads fields or queues a write. */
export async function readObject(source: Request | string): Promise<Record<string, unknown> | null> {
  try {
    const value = typeof source === "string" ? JSON.parse(source) : await source.json();
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}
