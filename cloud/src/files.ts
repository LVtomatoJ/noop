// Shared fleet files (replaces the private git data repo). Lives in the Hub Durable Object's SQLite.
// Each host keeps ~/.agent-hub/data as a local working mirror and syncs it through this API (src/sync.ts).
//
//   GET  /api/files/changes?since=<rev>[&limit=]  → {rev, more, files:[{path, version, hash, deleted, content(base64)|null, rev}]}
//   POST /api/files/commit {msg, changes:[{path, base_version, content(base64)} | {path, base_version, deleted:true}]}
//        → 200 {rev, files:[{path, version, hash, deleted}]} | 409 {conflicts:[path]} (nothing applied) | 400/413 {error}
//        Compare-and-swap per path: base_version must equal the current version (0 = must not exist / be deleted).
//        This is the distributed lock that task claims rely on (exactly one host wins a move).
//   GET  /api/files/history?path=&limit=[&content=1] → {history:[{seq, version, hash, ts, by, msg, task?, deleted, size, content?}]}
//   POST /api/files/revert {path, seq|version, msg?} → {path, rev, version} (writes the old content as a new version)
//   GET  /api/files/list?prefix=<dir/> → {files:[{path, title?, size, updated, version, by?, used?}]}   (owner read; READABLE prefixes only)
//   GET  /api/files/read?path=        → {path, content (utf8), size, updated, version} | 404
//   GET  /api/files/search?q=         → {files:[{path, updated, lines}]}: rules, memory and knowledge holding every word
//   POST /api/files/write {path, content, version} → {path, version, updated} | 409 when it changed since `version`
//        What the owner reads, looks through and edits in the app. config.toml and everything else stay machine-only.
//
// Every write gets its own global `rev` (monotonic), so `changes?since=` pagination never splits a row.
// History keeps ≤ 90 days, ≤ 20k rows and ≤ 30 versions per path, but always the latest row of each path.
// Journals, logs and heartbeats keep no history (their history view is the current row): each write was a full copy,
// and an append-only journal rewritten every minute alone grew history past a gigabyte. Past the plan's historyBytes
// (budget.ts PLANS) the daily prune keeps only the latest row of every path. reports/ (evidence, written once and by far
// the largest prefix) then keeps no history either: that latest row is a second copy of the current file and doubled the
// database. Rules, memory, knowledge and settings keep their last ten versions whatever the size and age (KEEP_SQL).
// A deleted path stays as a tombstone row (machines behind it learn the delete from `changes?since=`), and every task
// move leaves one in the folder it left: tasks/inbox/ and tasks/active/ hold a row for every task ever run. Directory
// listings (`path` range AND deleted = 0) walk the files_live partial index, so they read the live rows only; on the
// primary key they read every tombstone in the range too, tens of thousands of billed rows per cold listing.

/** Structural subset of Cloudflare's SqlStorage (also satisfied by a bun:sqlite adapter in tests). */
export interface FilesSql { exec(query: string, ...bindings: any[]): { toArray(): any[] }; readonly databaseSize?: number }

export const MAX_FILE = 1_500_000;          // bytes per file (SQLite row limit is 2 MB)
const PAGE_BYTES = 8_000_000;               // response budget for one changes page
const PAGE_ROWS = 1000;
const HISTORY_DAYS = 90, HISTORY_ROWS = 20_000, HISTORY_PER_PATH = 30;
/** reports/ history rows dropped per daily prune past the plan's historyBytes, largest first. Each costs two billed rows
 *  written (row and index): a backlog of 100k at once would use up the free plan's day and stop every write. */
export const REPORTS_PER_PRUNE = 2000;
export { latestOnly };
/** Versions of a path no prune takes: undoing a change to what steers the fleet needs more than the latest. */
const KEEP_SQL = `CASE WHEN path LIKE 'policies/%' OR path LIKE 'memory/%' OR path LIKE 'knowledge/%' OR path IN ('config.toml', 'settings.json') THEN 10 ELSE 1 END`;
/** Paths rewritten every tick that keep no history at all. Memory logs (memory/lessons.md, memory/experience/*) still
 *  push lazily via latestOnly, but keep up to 10 versions (KEEP_SQL) so the owner can see what a run added and undo it. */
const noHistory = (p: string) => p.startsWith("journal/") || p.startsWith("logs/") || p.startsWith("fleet/");
const NO_HISTORY_SQL = `((path >= 'journal/' AND path < 'journal0') OR (path >= 'logs/' AND path < 'logs0') OR (path >= 'fleet/' AND path < 'fleet0'))`;
const MAX_USED_TASKS = 20;
export type UsedLine = { id: string; updated?: string; files_used?: string };

import { TARGET, latestOnly } from "./budget";
import { docTitle } from "../../app/files";

const json = (d: unknown, status = 200) => Response.json(d, { status });

export function initFilesSchema(sql: FilesSql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, content BLOB, hash TEXT, version INTEGER NOT NULL,
      updated TEXT, by TEXT, deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS files_rev ON files (rev);
    CREATE INDEX IF NOT EXISTS files_live ON files (path) WHERE deleted = 0;
    CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, version INTEGER, hash TEXT,
      content BLOB, ts TEXT, by TEXT, msg TEXT, task TEXT);
    CREATE INDEX IF NOT EXISTS history_path ON history (path, version);
    CREATE TABLE IF NOT EXISTS files_meta (k TEXT PRIMARY KEY, v INTEGER);`);
  try { sql.exec("ALTER TABLE history ADD COLUMN task TEXT"); } catch { /* exists */ }
}

// ---------------------------------------------------------------- helpers
export const b64enc = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
export function b64dec(s: string): Uint8Array {
  const bin = atob(s); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const bytes = (v: unknown): Uint8Array => v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(0);
/** DO SQLite binds ArrayBuffer for BLOBs. */
const blob = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
export async function sha256hex(u: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", blob(u)))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Relative, normalized, no traversal, no git internals. */
export function validPath(p: unknown): p is string {
  if (typeof p !== "string" || !p || p.length > 512 || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((s) => s && s !== "." && s !== ".." && s !== ".git");
}

function curRev(sql: FilesSql): number { return Number(sql.exec("SELECT COALESCE(MAX(rev), 0) AS n FROM files").toArray()[0]?.n ?? 0); }

type Row = { path: string; version: number; deleted: number; hash: string | null };
const rowOf = (sql: FilesSql, path: string): Row | undefined =>
  sql.exec("SELECT path, version, deleted, hash FROM files WHERE path = ?", path).toArray()[0] as Row | undefined;
/** Version a writer must name as base: 0 when absent or deleted. */
const liveVersion = (r?: Row) => (r && !r.deleted ? Number(r.version) : 0);

type Prepared = { path: string; base: number; content: Uint8Array | null; hash: string | null };

/** Task id named in a commit message ("[linux-box] done T-0116: …") or carried by the committed task file. */
export const taskOfMsg = (msg: string | null | undefined): string | undefined => String(msg ?? "").match(/\b(T-[A-Z]?\d+)\b/)?.[1];
function taskFromItems(items: Prepared[]): string | undefined {
  const ids = [...new Set(items.flatMap((it) => { const m = it.path.match(/^tasks\/(?:done|failed|blocked|waiting|active)\/(T-[^/]+)\.md$/); return m ? [m[1]] : []; }))];
  return ids.length === 1 ? ids[0] : undefined;
}
/** What a page is called: a settled decision's question (YAML front matter), else its first level-1 heading. */
export function pageTitle(text: string): string | undefined {
  let s = text.replace(/\uFFFD+$/, "");
  if (/^---\r?\n/.test(s)) {
    const end = s.indexOf("\n---", 3);
    const head = end > 0 ? s.slice(4, end) : s.slice(4);
    const q = head.match(/^question:[ \t]*(.+)$/m)?.[1]?.trim();
    if (q) {
      const plain = q.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/(\*\*|__|\*|_|~~|`)(\S(?:.*?\S)?)\1/g, "$2").trim();
      if (plain) return plain.slice(0, 200);
    }
    if (end > 0) s = s.slice(end + 4);
  }
  const t = docTitle(s);
  return t ? t.slice(0, 200) : undefined;
}
/** The last tasks that used each page under `prefix`, newest first, from the task lines both servers keep. */
export function usedBy(tasks: UsedLine[], prefix: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of tasks.filter((t) => t.files_used).sort((a, b) => String(b.updated ?? "").localeCompare(String(a.updated ?? "")))) {
    for (const page of t.files_used!.split(",").map((p) => p.trim())) {
      if (!page.startsWith(prefix)) continue;
      const list = out.get(page) ?? [];
      if (list.length < MAX_USED_TASKS && !list.includes(t.id)) out.set(page, [...list, t.id]);
    }
  }
  return out;
}

export type CommittedFile = { path: string; content: Uint8Array | null };

/** Synchronous check-and-apply: no awaits inside, so the DO cannot interleave another request. */
function applyCas(sql: FilesSql, items: Prepared[], actor: string, msg: string, historyBytes: number, explicitTask?: string, onCommitted?: (applied: CommittedFile[]) => void): Response {
  const existing = new Map(items.map((it) => [it.path, rowOf(sql, it.path)]));
  const conflicts = items.filter((it) => liveVersion(existing.get(it.path)) !== it.base).map((it) => it.path);
  if (conflicts.length) return json({ conflicts }, 409);
  let rev = curRev(sql);
  const ts = new Date().toISOString();
  const over = (sql.databaseSize ?? 0) > historyBytes;
  const task = actor === "owner" ? null : (explicitTask && /^T-[\w-]*\d+$/.test(explicitTask) ? explicitTask : taskOfMsg(msg) ?? taskFromItems(items)) ?? null;
  const out: { path: string; version: number; hash: string | null; deleted: boolean }[] = [];
  const applied: CommittedFile[] = [];
  for (const it of items) {
    const r = existing.get(it.path);
    if (!it.content && liveVersion(r) === 0) { out.push({ path: it.path, version: Number(r?.version ?? 0), hash: null, deleted: true }); continue; } // delete of nothing
    const version = Number(r?.version ?? 0) + 1;
    rev++;
    // a live path rewritten in place leaves path and deleted alone, so files_live is not rewritten (index rows are billed):
    // heartbeats and journals, most writes, touch it never; only a path created or deleted (a task move) does
    if (it.content && liveVersion(r) > 0) sql.exec("UPDATE files SET content = ?, hash = ?, version = ?, updated = ?, by = ?, rev = ? WHERE path = ?",
      blob(it.content), it.hash, version, ts, actor, rev, it.path);
    else sql.exec(`INSERT INTO files (path, content, hash, version, updated, by, deleted, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET content = excluded.content, hash = excluded.hash, version = excluded.version,
        updated = excluded.updated, by = excluded.by, deleted = excluded.deleted, rev = excluded.rev`,
      it.path, it.content ? blob(it.content) : null, it.hash, version, ts, actor, it.content ? 0 : 1, rev);
    if (!noHistory(it.path) && !(over && it.path.startsWith("reports/"))) sql.exec("INSERT INTO history (path, version, hash, content, ts, by, msg, task) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      it.path, version, it.hash, it.content ? blob(it.content) : null, ts, actor, msg, task);
    out.push({ path: it.path, version, hash: it.hash, deleted: !it.content });
    applied.push({ path: it.path, content: it.content });
  }
  pruneHistory(sql, Date.now(), sql.databaseSize ?? 0, historyBytes);
  if (applied.length) onCommitted?.(applied);
  return json({ rev, files: out });
}

const prunedAt = new WeakMap<FilesSql, number>();
export function pruneHistory(sql: FilesSql, now = Date.now(), dbBytes = 0, historyBytes: number = TARGET.storageBytes) {
  // the prune scans the whole history (rows_read is billed per row, tens of thousands here): once a day, not on every commit
  const cached = prunedAt.get(sql);
  if (cached !== undefined && now >= cached && now - cached < 86_400_000) return;
  const last = Number(sql.exec("SELECT v FROM files_meta WHERE k = 'pruned'").toArray()[0]?.v ?? 0);
  if (now - last < 86_400_000) { prunedAt.set(sql, last); return; }
  sql.exec("INSERT OR REPLACE INTO files_meta (k, v) VALUES ('pruned', ?)", now);
  prunedAt.set(sql, now);
  const cutoff = new Date(now - HISTORY_DAYS * 86400_000).toISOString();
  const over = dbBytes > historyBytes;
  const maxSeq = Number(sql.exec("SELECT COALESCE(MAX(seq), 0) AS n FROM history").toArray()[0]?.n ?? 0);
  // one pass over history: drop no-history paths, rows past the per-path cap, and expired/overflow rows beyond KEEP_SQL
  sql.exec(`DELETE FROM history WHERE seq IN (
    SELECT seq FROM (SELECT seq, path, ts, ROW_NUMBER() OVER (PARTITION BY path ORDER BY seq DESC) AS rn FROM history)
    WHERE ${NO_HISTORY_SQL}
       OR rn > ${over ? KEEP_SQL : HISTORY_PER_PATH}
       OR ((ts < ? OR seq <= ?) AND rn > ${KEEP_SQL})
  )`, cutoff, maxSeq - HISTORY_ROWS);
  if (over) sql.exec(`DELETE FROM history WHERE seq IN (SELECT seq FROM history
    WHERE path >= 'reports/' AND path < 'reports0' ORDER BY LENGTH(content) DESC LIMIT ?)`, REPORTS_PER_PRUNE);
}

/** Prefixes the owner session may read (rules, memory, project facts, former roles, closed decisions). Never config / secrets. */
export const READABLE = ["policies/", "memory/", "knowledge/", "agents/", "decisions/closed/", "reports/"] as const;
/** What the owner may write from the app, and what a search looks through (a few dozen files). */
export const EDITABLE = /^(?:policies|memory|knowledge)\/(?:[\p{L}\p{N}._-]+\/)*[\p{L}\p{N}._-]+\.md$/u;
export const SEARCHED = ["policies/", "memory/", "knowledge/", "agents/"] as const;
export const MAX_EDIT = 400_000;
export const readable = (p: unknown): p is string => validPath(String(p ?? "").replace(/\/$/, "") || "x") && READABLE.some((r) => String(p).startsWith(r));
/** Exclusive upper bound for a prefix range scan on the primary key: "a/" → "a0". */
export const prefixEnd = (p: string) => p.slice(0, -1) + String.fromCharCode(p.charCodeAt(p.length - 1) + 1);
const LIST_ROWS = 2000;

/** The files holding every word of `q`, most matching lines first, with the lines that hold one. */
export function searchFiles(files: { path: string; text: string; updated?: string }[], q: string) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return files.flatMap((f) => {
    const all = f.text.toLowerCase();
    if (!words.every((w) => all.includes(w) || f.path.toLowerCase().includes(w))) return [];
    const lines = f.text.split("\n").filter((l) => { const x = l.toLowerCase(); return words.some((w) => x.includes(w)); })
      .sort((a, b) => words.filter((w) => b.toLowerCase().includes(w)).length - words.filter((w) => a.toLowerCase().includes(w)).length);
    return [{ path: f.path, updated: f.updated, count: lines.length, lines: lines.slice(0, 4).map((l) => l.trim().slice(0, 300)) }];
  }).sort((a, b) => b.count - a.count).slice(0, 60);
}
/** An owner's edit, checked: the problem, or null. */
export const editProblem = (b: { path?: unknown; content?: unknown } | null): string | null =>
  !validPath(b?.path) || !EDITABLE.test(b.path) ? "this file cannot be edited here"
    : typeof b.content !== "string" || !b.content.trim() ? "content required"
      : new TextEncoder().encode(b.content).length > MAX_EDIT ? "the file is too long" : null;

/** Read-only routes for the owner: a primary-key range on `files` (never the history table). */
export function handleReadFiles(sql: FilesSql, url: URL, tasks: () => UsedLine[] = () => []): Response | null {
  const p = url.pathname;
  if (p === "/api/files/list") {
    let prefix = url.searchParams.get("prefix") ?? "";
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    if (!readable(prefix)) return json({ error: "prefix not readable" }, 403);
    const rows = sql.exec(`SELECT path, LENGTH(content) AS size, substr(content, 1, 2048) AS head, updated, version, by FROM files
      WHERE path >= ? AND path < ? AND deleted = 0 ORDER BY path LIMIT ?`, prefix, prefixEnd(prefix), LIST_ROWS).toArray();
    const dec = new TextDecoder(), uses = usedBy(tasks(), prefix);
    return json({ files: rows.map((r) => {
      const title = r.head == null ? undefined : pageTitle(typeof r.head === "string" ? r.head : dec.decode(bytes(r.head)));
      const used = uses.get(String(r.path));
      return { path: r.path, ...(title ? { title } : {}), size: Number(r.size ?? 0), updated: r.updated, version: Number(r.version),
        ...(r.by ? { by: r.by } : {}), ...(used ? { used } : {}) };
    }) });
  }
  if (p === "/api/files/search") {
    const q = url.searchParams.get("q") ?? "";
    if (!q.trim()) return json({ files: [] });
    const rows = SEARCHED.flatMap((pre) => sql.exec("SELECT path, content, updated FROM files WHERE path >= ? AND path < ? AND deleted = 0 ORDER BY path LIMIT ?", pre, prefixEnd(pre), LIST_ROWS).toArray());
    return json({ files: searchFiles(rows.map((r) => ({ path: String(r.path), updated: r.updated, text: new TextDecoder().decode(bytes(r.content)) })), q) });
  }
  if (p === "/api/files/read") {
    const path = url.searchParams.get("path");
    if (!validPath(path) || !readable(path)) return json({ error: "path not readable" }, 403);
    const r = sql.exec("SELECT content, updated, version FROM files WHERE path = ? AND deleted = 0", path).toArray()[0];
    if (!r) return json({ error: "not found" }, 404);
    const c = bytes(r.content);
    return json({ path, content: new TextDecoder().decode(c), size: c.length, updated: r.updated, version: Number(r.version) });
  }
  return null;
}

async function body(req: Request): Promise<any> { try { return await req.json(); } catch { return null; } }

/** The owner saves a rule, a memory or a project's facts; machines get it with their next pull. */
export async function writeOwnerFile(sql: FilesSql, req: Request, historyBytes: number = TARGET.storageBytes): Promise<Response> {
  const b = await body(req), bad = editProblem(b);
  if (bad) return json({ error: bad }, 400);
  const content = new TextEncoder().encode(b.content);
  const r = applyCas(sql, [{ path: b.path, base: Number(b.version) || 0, content, hash: await sha256hex(content) }], "owner", `owner edited ${b.path}`, historyBytes);
  if (r.status !== 200) return json({ error: "the file changed meanwhile", version: liveVersion(rowOf(sql, b.path)) }, 409);
  return json({ path: b.path, version: ((await r.json()) as any).files[0].version, updated: new Date().toISOString() });
}

// ---------------------------------------------------------------- routes
export async function handleFiles(sql: FilesSql, req: Request, url: URL, actor: string, historyBytes: number = TARGET.storageBytes, onCommitted?: (applied: CommittedFile[]) => void): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/files/")) return null;

  if (p === "/api/files/changes" && req.method === "GET") {
    const since = Math.max(0, Number(url.searchParams.get("since") ?? 0) || 0);
    const limit = Math.min(PAGE_ROWS, Math.max(1, Number(url.searchParams.get("limit") ?? PAGE_ROWS) || PAGE_ROWS));
    const head = curRev(sql);
    if (since >= head) return json({ rev: head, more: false, files: [] });
    const files: any[] = [];
    let size = 0, last = since, more = false;
    // fetch only as many rows at once as are guaranteed to fit within the remaining byte budget (each file <= MAX_FILE)
    for (; last < head;) {
      const batch = Math.max(1, Math.min(limit - files.length + 1, Math.floor((PAGE_BYTES - size) / MAX_FILE)));
      const rows = sql.exec("SELECT path, content, hash, version, deleted, rev FROM files WHERE rev > ? ORDER BY rev LIMIT ?", last, batch).toArray();
      if (!rows.length) break;
      for (const r of rows) {
        const c = r.deleted ? null : bytes(r.content);
        if (files.length && (files.length >= limit || size + (c?.length ?? 0) > PAGE_BYTES)) { more = true; break; }
        files.push({ path: r.path, version: Number(r.version), hash: r.hash, deleted: !!r.deleted, content: c ? b64enc(c) : null, rev: Number(r.rev) });
        size += c?.length ?? 0;
        last = Number(r.rev);
      }
      if (more || rows.length < batch) break;
    }
    return json({ rev: more ? last : head, more, files });
  }

  if (p === "/api/files/commit" && req.method === "POST") {
    const b = await body(req);
    const changes = b?.changes;
    if (!Array.isArray(changes) || !changes.length) return json({ error: "changes[] required" }, 400);
    const seen = new Set<string>();
    const items: Prepared[] = [];
    for (const c of changes) {
      if (!validPath(c?.path)) return json({ error: `invalid path: ${String(c?.path).slice(0, 200)}` }, 400);
      if (seen.has(c.path)) return json({ error: `duplicate path: ${c.path}` }, 400);
      seen.add(c.path);
      const base = Number(c.base_version);
      if (!Number.isInteger(base) || base < 0) return json({ error: `bad base_version for ${c.path}` }, 400);
      if (c.deleted === true) { items.push({ path: c.path, base, content: null, hash: null }); continue; }
      if (typeof c.content !== "string") return json({ error: `content (base64) or deleted:true required for ${c.path}` }, 400);
      let content: Uint8Array;
      try { content = b64dec(c.content); } catch { return json({ error: `content is not base64: ${c.path}` }, 400); }
      if (content.length > MAX_FILE) return json({ error: `file too large: ${c.path} is ${content.length} bytes (max ${MAX_FILE}); keep large artifacts outside the data folder` }, 413);
      items.push({ path: c.path, base, content, hash: await sha256hex(content) });
    }
    return applyCas(sql, items, actor, String(b.msg ?? "").slice(0, 500), historyBytes, typeof b.task === "string" ? b.task : undefined, onCommitted);
  }

  if (p === "/api/files/history" && req.method === "GET") {
    const path = url.searchParams.get("path");
    if (!validPath(path)) return json({ error: "path required" }, 400);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 50) || 50));
    const withContent = url.searchParams.get("content") === "1";
    const rows = noHistory(path) ? [] : sql.exec(
      withContent
        ? "SELECT seq, version, hash, content, ts, by, msg, task FROM history WHERE path = ? ORDER BY seq DESC LIMIT ?"
        : "SELECT seq, version, hash, content IS NULL AS deleted, COALESCE(LENGTH(content), 0) AS size, ts, by, msg, task FROM history WHERE path = ? ORDER BY seq DESC LIMIT ?",
      path, limit,
    ).toArray();
    // no history row for the current version (journals always, reports/ past the plan's historyBytes): show it from files
    const cur = sql.exec(
      withContent
        ? "SELECT 0 AS seq, version, hash, CASE WHEN deleted THEN NULL ELSE content END AS content, updated AS ts, by, '' AS msg, NULL AS task FROM files WHERE path = ?"
        : "SELECT 0 AS seq, version, hash, deleted, CASE WHEN deleted THEN 0 ELSE COALESCE(LENGTH(content), 0) END AS size, updated AS ts, by, '' AS msg, NULL AS task FROM files WHERE path = ?",
      path,
    ).toArray()[0];
    if (cur && Number(rows[0]?.version) !== Number(cur.version)) { rows.unshift(cur); rows.splice(limit); }
    return json({
      history: rows.map((r) => {
        const task = (typeof r.task === "string" && r.task) || (r.by !== "owner" ? taskOfMsg(r.msg) : undefined);
        if (!withContent) return { seq: Number(r.seq), version: Number(r.version), hash: r.hash, ts: r.ts, by: r.by, msg: r.msg, deleted: !!r.deleted, size: Number(r.size ?? 0), ...(task ? { task } : {}) };
        const c = r.content == null ? null : bytes(r.content);
        return { seq: Number(r.seq), version: Number(r.version), hash: r.hash, ts: r.ts, by: r.by, msg: r.msg, deleted: c == null, size: c?.length ?? 0,
          ...(task ? { task } : {}), content: c ? b64enc(c) : null };
      }),
    });
  }

  if (p === "/api/files/revert" && req.method === "POST") {
    const b = await body(req);
    const bySeq = Number.isInteger(b?.seq) && b.seq > 0, byVer = Number.isInteger(b?.version) && b.version >= 0;
    if (!validPath(b?.path) || (!bySeq && !byVer)) return json({ error: "{path, seq|version} required" }, 400);
    const h = (bySeq
      ? sql.exec("SELECT version, content, hash FROM history WHERE path = ? AND seq = ? LIMIT 1", b.path, b.seq)
      : sql.exec("SELECT version, content, hash FROM history WHERE path = ? AND version = ? ORDER BY seq DESC LIMIT 1", b.path, b.version)).toArray()[0];
    if (!h) return json({ error: `no history for ${b.path} ${bySeq ? `#${b.seq}` : `v${b.version}`} (pruned or never existed)` }, 404);
    const content = h.content == null ? null : bytes(h.content);
    const base = liveVersion(rowOf(sql, b.path));
    const res = applyCas(sql, [{ path: b.path, base, content, hash: content ? String(h.hash) : null }], actor,
      String(b.msg ?? `revert ${b.path} to v${h.version}`).slice(0, 500), historyBytes, undefined, onCommitted);
    if (res.status !== 200) return res;
    const r = await res.json() as any;
    return json({ path: b.path, rev: r.rev, version: r.files[0].version });
  }

  return json({ error: "not found" }, 404);
}
