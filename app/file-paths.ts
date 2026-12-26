/** Relative, normalized, no traversal, no git internals. */
export function validPath(p: unknown): p is string {
  if (typeof p !== "string" || !p || p.length > 512 || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((s) => s && s !== "." && s !== ".." && s !== ".git");
}

/** Prefixes the owner session may read (rules, memory, project facts, former roles, closed decisions). Never config / secrets. */
export const READABLE = ["policies/", "memory/", "knowledge/", "agents/", "decisions/closed/", "reports/"] as const;
/** Markdown pages the owner may edit or revert from the app. */
export const EDITABLE = /^(?:policies|memory|knowledge)\/(?:[\p{L}\p{N}._-]+\/)*[\p{L}\p{N}._-]+\.md$/u;
export const readable = (p: unknown): p is string => validPath(String(p ?? "").replace(/\/$/, "") || "x") && READABLE.some((r) => String(p).startsWith(r));
