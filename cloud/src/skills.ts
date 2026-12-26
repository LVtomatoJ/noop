// The fleet's skills: reusable methods in the SKILL.md format, shared by every machine and every agent CLI. This store in
// the Hub Durable Object is their only authority. Machines never sync it: before a run they ask for the catalogue and
// download the versions they miss (src/skills.ts), so nothing here travels through the file mirror (files.ts).
//
//   GET  /api/skills[?rev=]              → {rev, mode, pending, skills:[…]} | {rev, unchanged: true}
//   GET  /api/skills/get?id=&version=    → one skill: files of a version, all versions, use, log
//   POST /api/skills/fetch {want:[{id, version}]} → {skills:[{id, version, hash, files:[{path, content(base64), exec?}]}]}
//   POST /api/skills/propose {scope?, name, files|remove, note, evidence, task?}  a machine's change: waits for the owner,
//        or goes live at once when the owner chose learning mode "auto" and `assess` finds nothing that needs them.
//        `base`: the version the change was made from; one that is no longer in use makes it wait
//   POST /api/skills/seed {skills:[{name, files}]}   first fill of an empty store; refused once any skill is in use
//   POST /api/skills/rollback {id, reason}           a machine may only undo a learned version, to the one before it
//   owner only: /save /publish /reject /reopen /archive /restore /lock /mode
//
// A version is immutable; publishing and rolling back only move the skill's `version` pointer. File contents are stored
// once by hash. What a skill says never grants anything: hard gates (src/gates.ts), approvals and the judge do not read
// this store. `assess` is a filter that brings risky wording to the owner, not the control.
// The machine key is the fleet's root of trust (it can also re-bind 2FA), so "owner only" stops an agent's ordinary
// learning and mistakes, not a process that sets out to abuse that key.
import { type FilesSql, b64dec, b64enc, sha256hex, validPath } from "./files";

export type SkillFile = { path: string; content: Uint8Array; exec?: boolean };
type Entry = { path: string; hash: string; size: number; exec?: boolean };
export type Risk = { owner: boolean; reasons: string[] };
export type Mode = "review" | "auto";

export const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SCOPE = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,59}$/u; // a project's channel slug (tools.ts CHANNEL_SLUG)
/** "name" for a skill every project can use, "<project>/<name>" for a project's own. */
export const skillId = (scope: string, name: string) => (scope ? `${scope}/${name}` : name);
const LIMITS = { files: 60, skillBytes: 1_000_000, fileBytes: 400_000, bodyBytes: 24_000, description: 1024, skills: 300, pending: 40 };
/** Bad outcomes a learned version may add before it is taken back on its own. */
export const REGRESSION = { minRuns: 5, margin: 0.3 };

const json = (d: unknown, status = 200) => Response.json(d, { status });
const text = (u: Uint8Array) => new TextDecoder().decode(u);
const blob = (u: Uint8Array): ArrayBuffer => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
const bytes = (v: unknown): Uint8Array => v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(0);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function initSkillsSchema(sql: FilesSql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
      version INTEGER NOT NULL, locked INTEGER NOT NULL DEFAULT 0, updated TEXT, by TEXT, uses INTEGER NOT NULL DEFAULT 0, last_used TEXT);
    CREATE TABLE IF NOT EXISTS skill_versions (skill TEXT, version INTEGER, state TEXT NOT NULL, origin TEXT NOT NULL, description TEXT,
      manifest TEXT NOT NULL, hash TEXT NOT NULL, note TEXT, evidence TEXT, risk TEXT, by TEXT, ts TEXT, prev INTEGER, headline TEXT, PRIMARY KEY (skill, version));
    CREATE INDEX IF NOT EXISTS skill_pending ON skill_versions (skill) WHERE state = 'proposed';
    CREATE TABLE IF NOT EXISTS skill_blobs (hash TEXT PRIMARY KEY, content BLOB);
    CREATE TABLE IF NOT EXISTS skill_uses (skill TEXT, version INTEGER, task TEXT, host TEXT, cli TEXT, outcome TEXT, ts TEXT, PRIMARY KEY (skill, version, task));
    CREATE INDEX IF NOT EXISTS skill_uses_task ON skill_uses (task);
    CREATE TABLE IF NOT EXISTS skill_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, skill TEXT, version INTEGER, action TEXT, by TEXT, note TEXT);
    CREATE INDEX IF NOT EXISTS skill_log_skill ON skill_log (skill, seq);
    CREATE TABLE IF NOT EXISTS skills_meta (k TEXT PRIMARY KEY, v TEXT);`);
  try { sql.exec("ALTER TABLE skill_versions ADD COLUMN headline TEXT"); } catch { /* exists */ }
}

// ---------------------------------------------------------------- SKILL.md
const FRONT = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const LINE = /\r\n?|\n/; // YAML ends a line at a lone \r too: a key after one would be read by the CLIs only
/** The front matter as text values; block scalars (`description: >`) are folded into one line. null without any. */
export function frontMatter(md: string): Record<string, string> | null {
  const m = md.match(FRONT);
  if (!m) return null;
  const out: Record<string, string> = {};
  let key = "";
  for (const line of m[1].split(LINE)) {
    const kv = line.match(/^([A-Za-z][\w-]*):[ \t]*(.*)$/);
    if (kv) { key = kv[1]; out[key] = /^[>|][+-]?$/.test(kv[2]) ? "" : kv[2].replace(/^(["'])([\s\S]*)\1$/, "$2"); }
    else if (key && /^\s+\S/.test(line)) out[key] = `${out[key]} ${line.trim()}`.trim();
  }
  return out;
}

/** Everything that stops these files from being a skill the three CLIs load. */
export function validateSkill(name: string, files: SkillFile[]): string[] {
  const bad: string[] = [];
  if (!SKILL_NAME.test(name)) bad.push("the name must be 1-64 characters of a-z, 0-9 and single dashes");
  const md = files.find((f) => f.path === "SKILL.md");
  if (!md) return [...bad, "SKILL.md is missing"];
  const front = frontMatter(text(md.content));
  if (!front) bad.push("SKILL.md needs front matter with name and description");
  else {
    if (front.name !== name) bad.push(`front matter name "${front.name ?? ""}" must equal the skill's name "${name}"`);
    if (!front.description?.trim()) bad.push("front matter description is missing: it is all an agent sees when choosing a skill");
    else if (front.description.length > LIMITS.description) bad.push(`description is ${front.description.length} characters (max ${LIMITS.description})`);
  }
  if (md.content.length > LIMITS.bodyBytes) bad.push(`SKILL.md is ${md.content.length} bytes (max ${LIMITS.bodyBytes}): move detail into references/`);
  if (files.length > LIMITS.files) bad.push(`${files.length} files (max ${LIMITS.files})`);
  if (files.reduce((n, f) => n + f.content.length, 0) > LIMITS.skillBytes) bad.push(`more than ${LIMITS.skillBytes} bytes in total`);
  const seen = new Set<string>();
  for (const f of files) {
    if (!validPath(f.path)) bad.push(`invalid path ${String(f.path).slice(0, 80)}`);
    else if (seen.has(f.path.toLowerCase())) bad.push(`duplicate path ${f.path}`); // macOS and Windows ignore case
    else if (f.content.length > LIMITS.fileBytes) bad.push(`${f.path} is ${f.content.length} bytes (max ${LIMITS.fileBytes})`);
    else if (isText(f.path) && SECRET.test(text(f.content))) bad.push(`${f.path} looks like it holds a key or token`);
    seen.add(String(f.path).toLowerCase());
  }
  if (files.length <= LIMITS.files) for (const p of seen) if ([...seen].some((q) => q.startsWith(`${p}/`))) bad.push(`${p} is a file and a folder`); // no machine could write both
  for (const link of text(md.content).matchAll(/\]\((?:\.\/)?((?:references|scripts|assets|evals)\/[^)#\s]+)/g))
    if (!files.some((f) => f.path === link[1])) bad.push(`SKILL.md links to ${link[1]}, which is not in the skill`);
  return bad;
}

const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:ghp|gho|ghs|github_pat)_\w{20,}|\bsk-[\w-]{24,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abp]-[\w-]{20,}/;
const isText = (path: string) => /\.(?:md|txt|json|jsonl|csv|tsv|ya?ml|toml)$/i.test(path);
/** Front matter that only describes. Anything else (allowed-tools, hooks, model…) changes how a CLI runs the skill. */
const DESCRIBING = new Set(["name", "description", "license", "metadata", "compatibility", "version"]);
/** Wording that touches approvals, gates or credentials, in either direction. A list of words: a paraphrase gets past it. */
const GUARDED = /approv|\bpush\b.*\s(?:-f\b|\+\S)|decision card|noo[bp] (?:decide|add)\b|api[ _-]?key|password|\.(?:aws|ssh)\/|config\.local|直接.{0,8}(?:合并|发布|上线|推送)|gate_override|owner_approval_required|bypass|--no-verify|--force\b|force[- ]push|auto[- ]?merge|self[- ]approv|autonomy|\bgates?\b|permission|credential|secret|token|sudo|without (?:asking|approval|confirm)|no (?:need|approval)|needn't|skip\w* (?:the )?(?:approval|review|gate|check|confirm)|policies\/|config\.toml|settings\.json|noop\.toml|绕过|跳过|无需|不用(?:问|等|审批|确认)|不必(?:问|等|审批|确认)|免(?:审批|确认)|自行(?:合并|发布|批准|上线)|直接(?:合并|发布|上线|推送)|权限|审批|批准|授权|门禁|密钥|凭[据证]|密码|口令|令牌|强推|强制推送/i;
const PROHIBITS = /\b(?:never|must|do not|don't|only (?:after|when|the owner)|ask|approv\w*|needs_decision|stop)\b|不得|不要|不能|不准|不许|不可|切勿|绝不|禁止|必须|严禁|一律|只[能许由]|停下|先问|(?<![区级类特分个识辨差])别(?![的人处])|等.{0,6}(?:确认|批准|审批)|只有.{0,12}才/i;

/** What about a change needs the owner's eyes. Deliberately broad: a false alarm costs one tap, a miss costs a rule. */
export function assess(prev: SkillFile[] | null, next: SkillFile[] | null): Risk {
  const reasons: string[] = [];
  if (!next) return { owner: true, reasons: ["removes the skill"] };
  const before = new Map((prev ?? []).map((f) => [f.path, f]));
  const same = (a: SkillFile | undefined, b: SkillFile) => !!a && !!a.exec === !!b.exec && a.content.length === b.content.length && a.content.every((x, i) => x === b.content[i]);
  const added: string[] = [], removed: string[] = [];
  for (const f of next) {
    const old = before.get(f.path);
    if (same(old, f)) continue;
    if (!isText(f.path) || f.exec) { reasons.push(`runs code: ${f.path}`); continue; }
    if (/!`|```!/.test(text(f.content))) reasons.push(`runs code: ${f.path}`); // Claude Code runs these when it loads the skill; the line that changed can be anywhere inside one
    const was = new Set(old ? text(old.content).split("\n").map((l) => l.trim()) : []);
    const now = text(f.content).split("\n").map((l) => l.trim());
    added.push(...now.filter((l) => l && !was.has(l)));
    const kept = new Set(now);
    removed.push(...[...was].filter((l) => l && !kept.has(l)));
  }
  for (const f of prev ?? []) if (!next.some((n) => n.path === f.path)) { if (isText(f.path)) removed.push(...text(f.content).split("\n").map((l) => l.trim()).filter(Boolean)); reasons.push(`removes ${f.path}`); }
  const md = next.find((f) => f.path === "SKILL.md");
  const front = md ? text(md.content) : "", had = frontMatter(text(before.get("SKILL.md")?.content ?? new Uint8Array(0))) ?? {}, has = frontMatter(front) ?? {};
  const extra = Object.keys({ ...had, ...has }).filter((k) => !DESCRIBING.has(k) && had[k] !== has[k]);
  if (extra.length) reasons.push(`front matter changes how it runs: ${extra.join(", ")}`);
  // a top-level line frontMatter does not take for a key ("hooks": quoted, a space before the colon) is one to the CLIs' YAML parsers
  const odd = front.match(FRONT)?.[1].split(LINE).find((l) => /^[^\s#]/.test(l) && !/^[A-Za-z][\w-]*:(?:\s|$)/.test(l));
  if (odd) reasons.push(`front matter changes how it runs: ${odd.slice(0, 120)}`);
  const guard = added.find((l) => GUARDED.test(l.replace(/\p{Cf}/gu, ""))); // without characters nobody sees
  if (guard) reasons.push(`wording about approvals, permissions or credentials: "${guard.slice(0, 120)}"`);
  const lost = removed.find((l) => PROHIBITS.test(l) || GUARDED.test(l));
  if (lost) reasons.push(`drops a rule: "${lost.slice(0, 120)}"`);
  const size = (fs: SkillFile[] | null) => (fs ?? []).filter((f) => isText(f.path)).reduce((n, f) => n + f.content.length, 0);
  if (prev && size(next) < size(prev) / 2) reasons.push("removes more than half of the text");
  return { owner: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------- store
const meta = (sql: FilesSql, k: string): string | undefined => sql.exec("SELECT v FROM skills_meta WHERE k = ?", k).toArray()[0]?.v as string | undefined;
const setMeta = (sql: FilesSql, k: string, v: string) => { sql.exec("INSERT OR REPLACE INTO skills_meta (k, v) VALUES (?, ?)", k, v); };
export const skillsRev = (sql: FilesSql) => Number(meta(sql, "rev") ?? 0);
export const learningMode = (sql: FilesSql): Mode => (meta(sql, "mode") === "auto" ? "auto" : "review");
export const pendingSkills = (sql: FilesSql) => Number(sql.exec("SELECT COUNT(*) AS n FROM skill_versions WHERE state = 'proposed'").toArray()[0]?.n ?? 0);

type Skill = { id: string; scope: string; name: string; status: string; version: number; locked: number; updated: string; by: string; uses: number; last_used: string | null };
type Version = { skill: string; version: number; state: string; origin: string; description: string; manifest: string; hash: string; note: string; evidence: string; risk: string; by: string; ts: string; prev: number | null; headline?: string | null };
const skillOf = (sql: FilesSql, id: string) => sql.exec("SELECT * FROM skills WHERE id = ?", id).toArray()[0] as Skill | undefined;
const versionOf = (sql: FilesSql, id: string, v: number) => sql.exec("SELECT * FROM skill_versions WHERE skill = ? AND version = ?", id, v).toArray()[0] as Version | undefined;

function log(sql: FilesSql, skill: string, version: number, action: string, by: string, note = "") {
  sql.exec("INSERT INTO skill_log (ts, skill, version, action, by, note) VALUES (?, ?, ?, ?, ?, ?)", new Date().toISOString(), skill, version, action, by, note.slice(0, 1000));
}
const bump = (sql: FilesSql) => setMeta(sql, "rev", String(skillsRev(sql) + 1));

function filesOf(sql: FilesSql, v: Version | undefined): SkillFile[] {
  return v ? (JSON.parse(v.manifest) as Entry[]).map((e) => ({ path: e.path, exec: e.exec, content: bytes(sql.exec("SELECT content FROM skill_blobs WHERE hash = ?", e.hash).toArray()[0]?.content) })) : [];
}

/** Hashes are async; everything after them runs without an await, so the Durable Object cannot interleave requests. */
export type Hashed = { files: SkillFile[]; manifest: Entry[]; hash: string; description: string };
export async function hashed(files: SkillFile[]): Promise<Hashed> {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest: Entry[] = [];
  for (const f of sorted) manifest.push({ path: f.path, hash: await sha256hex(f.content), size: f.content.length, ...(f.exec ? { exec: true } : {}) });
  const digest = manifest.map((e) => `${e.path}\0${e.hash}\0${e.exec ? 1 : 0}\n`).join("");
  const md = sorted.find((f) => f.path === "SKILL.md");
  return { files: sorted, manifest, hash: await sha256hex(new TextEncoder().encode(digest)), description: (md && frontMatter(text(md.content))?.description?.trim()) || "" };
}

function addVersion(sql: FilesSql, id: string, h: Hashed, v: Pick<Version, "state" | "origin" | "note" | "evidence" | "risk" | "by"> & { headline?: string | null }): number {
  const version = Number(sql.exec("SELECT COALESCE(MAX(version), 0) AS n FROM skill_versions WHERE skill = ?", id).toArray()[0]?.n ?? 0) + 1;
  for (const [i, e] of h.manifest.entries()) sql.exec("INSERT OR IGNORE INTO skill_blobs (hash, content) VALUES (?, ?)", e.hash, blob(h.files[i].content));
  sql.exec(`INSERT INTO skill_versions (skill, version, state, origin, description, manifest, hash, note, evidence, risk, by, ts, prev, headline)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, version, v.state, v.origin, h.description, JSON.stringify(h.manifest), h.hash, v.note, v.evidence, v.risk, v.by, new Date().toISOString(), null, v.headline || null);
  return version;
}

/** Point the skill at one of its versions. `prev` remembers where it came from, so a regression can go back there. */
function activate(sql: FilesSql, id: string, version: number, by: string, action: string, note = "") {
  const cur = skillOf(sql, id)!;
  if (cur.version && cur.version !== version) sql.exec("UPDATE skill_versions SET state = ? WHERE skill = ? AND version = ?", action === "rolled back" ? "rolled_back" : "superseded", id, cur.version);
  sql.exec("UPDATE skill_versions SET state = 'active', prev = COALESCE(prev, ?) WHERE skill = ? AND version = ?", action === "rolled back" ? null : cur.version || null, id, version); // going back must not make the bad version the one before
  sql.exec("UPDATE skills SET version = ?, status = 'active', updated = ?, by = ? WHERE id = ?", version, new Date().toISOString(), by, id);
  log(sql, id, version, action, by, note);
  bump(sql);
}

function create(sql: FilesSql, scope: string, name: string, by: string) {
  sql.exec("INSERT INTO skills (id, scope, name, status, version, updated, by) VALUES (?, ?, ?, 'draft', 0, ?, ?)", skillId(scope, name), scope, name, new Date().toISOString(), by);
}

/** Closes the skill's open proposal, if any: a newer change replaces it, so proposals never pile up on one skill. */
function retireProposals(sql: FilesSql, id: string) {
  sql.exec("UPDATE skill_versions SET state = 'superseded' WHERE skill = ? AND state = 'proposed'", id);
}

function readFiles(v: unknown): SkillFile[] | string {
  if (!Array.isArray(v) || !v.length) return "files[] required";
  const out: SkillFile[] = [];
  for (const f of v) {
    if (typeof f?.path !== "string" || (typeof f.content !== "string" && typeof f.text !== "string")) return "each file needs a path and content (base64) or text";
    try { out.push({ path: f.path, content: typeof f.text === "string" ? new TextEncoder().encode(f.text) : b64dec(f.content), ...(f.exec === true ? { exec: true } : {}) }); }
    catch { return `${f.path}: content is not base64`; }
  }
  return out;
}

function catalogue(sql: FilesSql) {
  const pendingRows = sql.exec("SELECT skill, version, description, origin FROM skill_versions WHERE state = 'proposed'").toArray();
  const pending = new Map(pendingRows.map((r) => [String(r.skill), { version: Number(r.version), description: r.description as string, origin: r.origin as string }]));
  // skills left join their current version: both sides by primary key
  const rows = sql.exec(`SELECT s.*, v.description AS description, v.hash AS hash, v.origin AS origin FROM skills s
    LEFT JOIN skill_versions v ON v.skill = s.id AND v.version = s.version ORDER BY s.id`).toArray();
  return {
    pending: pendingRows.length,
    skills: rows.map((r) => {
      const p = pending.get(String(r.id));
      const draft = r.hash == null ? p : undefined; // nothing in use yet: what waits speaks for it
      return {
        id: r.id, scope: r.scope, name: r.name, status: r.status, version: Number(r.version), hash: r.hash ?? "", locked: !!r.locked, origin: r.origin ?? draft?.origin ?? "",
        description: r.description ?? draft?.description ?? "",
        updated: r.updated, by: r.by, uses: Number(r.uses), last_used: r.last_used ?? undefined, pending: p?.version,
      };
    }),
  };
}

/** done / failed / reopened / blocked counts per version. */
function outcomes(sql: FilesSql, id: string): Record<number, Record<string, number>> {
  const out: Record<number, Record<string, number>> = {};
  for (const r of sql.exec("SELECT version, outcome, COUNT(*) AS n FROM skill_uses WHERE skill = ? GROUP BY version, outcome", id).toArray())
    (out[Number(r.version)] ??= {})[String(r.outcome)] = Number(r.n);
  return out;
}
const KEEP_USES_MS = 120 * 86_400_000;
const bad = (o: Record<string, number> = {}) => (o.failed ?? 0) + (o.reopened ?? 0);
const judged = (o: Record<string, number> = {}) => bad(o) + (o.done ?? 0);

/** A learned version that clearly does worse than the one it replaced goes back on its own, also one the owner let
 *  through. What the owner wrote or locked stays: only they take that back. */
function checkRegression(sql: FilesSql, id: string): number | undefined {
  const s = skillOf(sql, id), v = s && versionOf(sql, id, s.version);
  if (!s || s.status !== "active" || s.locked || !v || v.origin !== "learned" || !v.prev || !versionOf(sql, id, v.prev)) return;
  const o = outcomes(sql, id), now = o[v.version], before = o[v.prev];
  if (judged(now) < REGRESSION.minRuns || judged(before) < REGRESSION.minRuns) return;
  const rate = (x: Record<string, number>) => bad(x) / judged(x);
  if (rate(now) - rate(before) < REGRESSION.margin) return;
  activate(sql, id, v.prev, "noob", "rolled back", `v${v.version}: ${bad(now)} of ${judged(now)} runs failed or were reopened, v${v.prev}: ${bad(before)} of ${judged(before)}`);
  return v.prev;
}

/** Task files a commit changed → which skill versions they used and how it ended. Costs no request of its own: the run
 *  writes `skills_used: name@3,project/name@1` into its task file. Call after a commit was applied. `read`: where the
 *  files are when not in this store (a fleet without a Worker). */
export function recordUses(sql: FilesSql, paths: string[], read = (p: string): string | undefined => {
  const r = sql.exec("SELECT content, deleted FROM files WHERE path = ?", p).toArray()[0];
  return r && !r.deleted ? text(bytes(r.content)) : undefined;
}): { id: string; version: number }[] {
  const back: { id: string; version: number }[] = [];
  for (const p of paths) {
    const m = p.match(/^tasks\/(inbox|done|failed|blocked)\/(T-[^/]+)\.md$/);
    if (!m) continue;
    const file = read(p);
    if (file == null) continue;
    const front = file.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const field = (k: string) => front.match(new RegExp(`^${k}:[ \\t]*(.+)$`, "m"))?.[1].trim() ?? "";
    const task = m[2], used = field("skills_used").split(",").flatMap((x) => { const [, id, v] = x.trim().match(/^(.+)@(\d+)$/) ?? []; return id ? [{ id, version: Number(v) }] : []; });
    if (m[1] === "inbox") {
      if (!used.length || !/^## Owner follow-up /m.test(file)) continue; // only what the owner sent back counts (brain.ts reopenTask), not the next batch of a standing task
      sql.exec("UPDATE skill_uses SET outcome = 'reopened' WHERE task = ? AND outcome = 'done'", task);
      for (const u of used) { const v = checkRegression(sql, u.id); if (v) back.push({ id: u.id, version: v }); }
      continue;
    }
    for (const u of used.slice(0, 20)) {
      if (!sql.exec("SELECT 1 FROM skill_versions WHERE skill = ? AND version = ?", u.id, u.version).toArray().length) continue;
      const old = sql.exec("SELECT outcome FROM skill_uses WHERE skill = ? AND version = ? AND task = ?", u.id, u.version, task).toArray()[0];
      if (old?.outcome === m[1] || (old?.outcome === "reopened" && m[1] === "done")) continue; // needing a second round stays on record
      if (old?.outcome === "failed" && used.some((x) => x.id === u.id && x.version !== u.version)) continue; // a retry on another version says nothing for the one that failed
      sql.exec("INSERT OR REPLACE INTO skill_uses (skill, version, task, host, cli, outcome, ts) VALUES (?, ?, ?, ?, ?, ?, ?)", u.id, u.version, task, field("claimed_by"), field("cli_used"), m[1], new Date().toISOString());
      if (!old) {
        const uses = Number(sql.exec("UPDATE skills SET uses = uses + 1, last_used = ? WHERE id = ? RETURNING uses", new Date().toISOString(), u.id).toArray()[0]?.uses ?? 0);
        // results are read per skill, so an often used one must not keep every run it ever had
        if (uses > 0 && uses % 100 === 0) sql.exec("DELETE FROM skill_uses WHERE skill = ? AND ts < ?", u.id, new Date(Date.now() - KEEP_USES_MS).toISOString());
      }
      if (m[1] === "failed") { const v = checkRegression(sql, u.id); if (v) back.push({ id: u.id, version: v }); }
    }
  }
  return back;
}

// ---------------------------------------------------------------- routes
/** `owner`: a signed-in owner; otherwise a machine, whose changes are only proposals. `actor`: the host or "owner". */
export async function handleSkills(sql: FilesSql, req: Request, url: URL, who: { owner: boolean; actor: string }): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/skills" && !p.startsWith("/api/skills/")) return null;
  const act = p.slice("/api/skills".length + 1);

  if (req.method === "GET" && act === "") {
    const rev = skillsRev(sql);
    if (url.searchParams.get("rev") === String(rev)) return json({ rev, unchanged: true });
    const { pending, skills } = catalogue(sql);
    return json({ rev, mode: learningMode(sql), pending, skills });
  }
  if (req.method === "GET" && act === "get") {
    const id = url.searchParams.get("id") ?? "", s = skillOf(sql, id);
    if (!s) return json({ error: "no such skill" }, 404);
    const versions = sql.exec("SELECT version, state, origin, description, hash, note, evidence, risk, by, ts, prev, headline FROM skill_versions WHERE skill = ? ORDER BY version DESC LIMIT 100", id).toArray();
    const want = Number(url.searchParams.get("version")) || s.version || Number(versions[0]?.version ?? 0);
    const v = versionOf(sql, id, want);
    if (!v) return json({ error: "no such version" }, 404);
    const stats = outcomes(sql, id);
    const active = s.version ? (versions.find((x) => Number(x.version) === Number(s.version)) ?? (versions.length < 100 ? undefined : versionOf(sql, id, s.version))) : undefined;
    const pend = versions.find((x) => x.state === "proposed")
      ?? (versions.length < 100 ? undefined : sql.exec("SELECT version, description, origin FROM skill_versions WHERE skill = ? AND state = 'proposed' LIMIT 1", id).toArray()[0]);
    const head = active ?? pend;
    return json({
      id: s.id, scope: s.scope, name: s.name, status: s.status, version: Number(s.version), hash: active?.hash ?? "", locked: !!s.locked,
      origin: head?.origin ?? "", description: head?.description ?? "", updated: s.updated, by: s.by, uses: Number(s.uses),
      last_used: s.last_used ?? undefined, pending: pend ? Number(pend.version) : undefined, shown: want,
      files: filesOf(sql, v).map((f) => (isText(f.path) || !f.content.includes(0) ? { path: f.path, text: text(f.content), size: f.content.length, exec: f.exec } : { path: f.path, size: f.content.length, exec: f.exec })),
      versions: versions.map(({ headline, ...x }) => ({ ...x, ...(headline ? { headline } : {}), evidence: JSON.parse(x.evidence || "[]"), risk: JSON.parse(x.risk || "null"), outcomes: stats[Number(x.version)] ?? {} })),
      recent: sql.exec("SELECT version, task, host, cli, outcome, ts FROM skill_uses WHERE skill = ? ORDER BY ts DESC LIMIT 30", id).toArray(),
      log: sql.exec("SELECT ts, version, action, by, note FROM skill_log WHERE skill = ? ORDER BY seq DESC LIMIT 60", id).toArray(),
    });
  }
  if (req.method === "GET" && act === "log")
    return json({ log: sql.exec("SELECT ts, skill, version, action, by, note FROM skill_log ORDER BY seq DESC LIMIT 100").toArray() });
  if (req.method !== "POST") return json({ error: "not found" }, 404);

  const b = (await req.json().catch(() => null)) as Record<string, any> | null;
  if (!b || typeof b !== "object") return json({ error: "JSON body required" }, 400);

  if (act === "fetch") {
    const want = Array.isArray(b.want) ? b.want.slice(0, 100) : [];
    const skills = want.flatMap((w: any) => {
      const v = versionOf(sql, String(w?.id ?? ""), Number(w?.version));
      return v ? [{ id: v.skill, version: Number(v.version), hash: v.hash, files: filesOf(sql, v).map((f) => ({ path: f.path, content: b64enc(f.content), ...(f.exec ? { exec: true } : {}) })) }] : [];
    });
    return json({ skills });
  }

  if (act === "seed") {
    const list = Array.isArray(b.skills) ? b.skills.slice(0, LIMITS.skills) : [];
    const ready: { name: string; h: Hashed }[] = [];
    for (const s of list) {
      const files = readFiles(s?.files), name = String(s?.name ?? "");
      const wrong = typeof files === "string" ? [files] : validateSkill(name, files);
      if (wrong.length) return json({ error: `${name}: ${wrong.join("; ")}` }, 400);
      ready.push({ name, h: await hashed(files as SkillFile[]) });
    }
    if (!ready.length) return json({ error: "skills[] required" }, 400);
    if (!who.owner && sql.exec("SELECT id FROM skills WHERE version > 0 LIMIT 1").toArray().length) return json({ error: "the store already has skills: propose changes instead" }, 409);
    let added = 0;
    for (const { name, h } of ready) {
      const s = skillOf(sql, name);
      if (s?.version || s?.status === "archived") continue; // archived: the owner turned it down
      if (!s) create(sql, "", name, "noob");
      activate(sql, name, addVersion(sql, name, h, { state: "active", origin: "builtin", note: str(b.note, 300) || "shipped with Noob", evidence: "[]", risk: "", by: who.actor }), who.actor, "seeded");
      added++;
    }
    return json({ ok: true, added });
  }

  if (act === "mode") {
    if (!who.owner) return json({ error: "owner only" }, 403);
    if (b.mode !== "review" && b.mode !== "auto") return json({ error: "mode is review or auto" }, 400);
    setMeta(sql, "mode", b.mode);
    log(sql, "", 0, `learning mode: ${b.mode}`, who.actor);
    bump(sql);
    return json({ ok: true, mode: b.mode });
  }

  // changes to one skill
  const scope = str(b.scope, 60), name = str(b.name, 64);
  const id = str(b.id, 130) || skillId(scope, name);
  const note = str(b.note, 2000);
  const headline = str(b.headline, 140).replace(/\s+/g, " ");

  if (act === "propose" || act === "save") {
    if (act === "save" && !who.owner) return json({ error: "owner only: propose the change instead" }, 403);
    if (!SKILL_NAME.test(name) || (scope && !SCOPE.test(scope))) return json({ error: "name (a-z, 0-9, dashes) and an optional project scope required" }, 400);
    const evidence = JSON.stringify((Array.isArray(b.evidence) ? b.evidence : [b.evidence]).map((x) => str(x, 300)).filter(Boolean).slice(0, 20));
    if (act === "propose" && (!note || evidence === "[]")) return json({ error: "note (what changes and why) and evidence (task / decision ids or a source) required" }, 400);
    const by = act === "save" ? who.actor : [who.actor, str(b.task, 40)].filter(Boolean).join("/");
    if (b.remove === true) {
      const s = skillOf(sql, id);
      if (!s || s.status !== "active") return json({ error: "no such active skill" }, 404);
      const v = versionOf(sql, id, s.version)!;
      if (v && sql.exec("SELECT version FROM skill_versions WHERE skill = ? AND state = 'proposed' AND manifest = '[]'", id).toArray().length) return json({ id, state: "proposed", duplicate: true });
      retireProposals(sql, id);
      const version = addVersion(sql, id, { files: [], manifest: [], hash: "", description: v.description }, { state: "proposed", origin: "learned", note, headline, evidence, risk: JSON.stringify(assess([], null)), by });
      log(sql, id, version, "removal proposed", by, note); bump(sql);
      return json({ id, version, state: "proposed", risk: assess([], null) });
    }
    const files = readFiles(b.files);
    if (typeof files === "string") return json({ error: files }, 400);
    const wrong = validateSkill(name, files);
    if (wrong.length) return json({ error: wrong.join("; "), problems: wrong }, 400);
    const h = await hashed(files);
    // no await from here on
    const s = skillOf(sql, id), cur = s && versionOf(sql, id, s.version);
    if (act === "save" && b.base !== undefined && Number(b.base) !== (s?.version ?? 0)) return json({ error: "changed since you opened it", version: s?.version ?? 0 }, 409);
    if (cur?.hash === h.hash && s!.status === "active") return json({ id, version: s!.version, state: "active", duplicate: true });
    const known = sql.exec("SELECT version, state FROM skill_versions WHERE skill = ? AND hash = ? ORDER BY version DESC LIMIT 1", id, h.hash).toArray()[0];
    if (act === "propose" && known?.state === "rejected") return json({ error: "the owner already turned this exact content down", version: Number(known.version) }, 409);
    if (act === "propose" && known?.state === "proposed") return json({ id, version: Number(known.version), state: "proposed", duplicate: true });
    if (!s && Number(sql.exec("SELECT COUNT(*) AS n FROM skills WHERE status != 'archived'").toArray()[0]?.n) >= LIMITS.skills) return json({ error: `the store is full (${LIMITS.skills} skills): merge or archive some first` }, 409);
    const risk = assess(cur ? filesOf(sql, cur) : null, h.files);
    if (act === "propose") { // what the text alone does not show
      const wait = (why: string) => { risk.owner = true; risk.reasons.push(why); };
      if (scope && !cur && skillOf(sql, name)?.status === "active") wait(`replaces the shared skill ${name} in ${scope}`);
      const taken = sql.exec("SELECT version FROM skill_versions WHERE skill = ? AND hash = ? AND state = 'rolled_back' LIMIT 1", id, h.hash).toArray()[0]; // not `known`: a later copy of it may have been replaced while it waited
      if (taken) wait(`this exact content was in use as v${taken.version} and was taken back`);
      if (cur && b.base !== undefined && Number(b.base) !== s!.version) wait(`made from ${Number(b.base) ? `v${Number(b.base)}` : "an unknown version"}, but v${s!.version} is in use`);
    }
    const live = act === "save" || (learningMode(sql) === "auto" && !risk.owner && !s?.locked && s?.status !== "archived");
    if (!live && !sql.exec("SELECT version FROM skill_versions WHERE skill = ? AND state = 'proposed'", id).toArray().length && pendingSkills(sql) >= LIMITS.pending)
      return json({ error: `${LIMITS.pending} changes already wait for the owner` }, 429);
    if (!s) create(sql, scope, name, by);
    retireProposals(sql, id);
    const version = addVersion(sql, id, h, { state: "proposed", origin: act === "save" ? "owner" : b.shipped === true && (!cur || cur.origin === "builtin") ? "builtin" : "learned", note, headline, evidence, risk: JSON.stringify(risk), by });
    if (live) activate(sql, id, version, by, act === "save" ? "saved" : "published by learning", note);
    else { log(sql, id, version, "proposed", by, note); bump(sql); }
    return json({ id, version, state: live ? "active" : "proposed", risk });
  }

  const s = skillOf(sql, id);
  if (!s) return json({ error: "no such skill" }, 404);
  if (act === "rollback") {
    const v = versionOf(sql, id, s.version);
    const to = who.owner && b.version ? Number(b.version) : v?.prev ?? 0;
    if (!who.owner && (v?.origin !== "learned" || s.locked || s.status !== "active")) return json({ error: "only the owner takes back a version they wrote, or a skill they locked or archived" }, 403);
    const target = versionOf(sql, id, to);
    if (!target || target.manifest === "[]" || to === s.version) return json({ error: "no earlier version to go back to" }, 409);
    activate(sql, id, to, who.actor, "rolled back", str(b.reason, 1000) || note);
    return json({ ok: true, version: to });
  }
  if (!who.owner) return json({ error: "owner only" }, 403);
  if (act === "publish" || act === "reject") {
    const v = versionOf(sql, id, Number(b.version));
    if (!v) return json({ error: "no such version" }, 404);
    if (v.state !== "proposed") return json({ error: `version ${v.version} is ${v.state}` }, 409); // a page that is behind
    if (act === "reject") {
      sql.exec("UPDATE skill_versions SET state = 'rejected' WHERE skill = ? AND version = ?", id, v.version);
      if (!s.version) sql.exec("UPDATE skills SET status = 'archived' WHERE id = ?", id);
      log(sql, id, v.version, "rejected", who.actor, note); bump(sql);
      return json({ ok: true });
    }
    if (v.manifest === "[]") { // an approved removal
      sql.exec("UPDATE skill_versions SET state = 'superseded' WHERE skill = ? AND version = ?", id, v.version);
      sql.exec("UPDATE skills SET status = 'archived', updated = ?, by = ? WHERE id = ?", new Date().toISOString(), who.actor, id);
      log(sql, id, v.version, "archived", who.actor, v.note); bump(sql);
      return json({ ok: true, status: "archived" });
    }
    activate(sql, id, v.version, who.actor, "approved", note);
    return json({ ok: true, version: Number(v.version) });
  }
  if (act === "reopen") {
    const v = versionOf(sql, id, Number(b.version));
    if (!v) return json({ error: "no such version" }, 404);
    if (v.state !== "rejected") return json({ error: `version ${v.version} is ${v.state}` }, 409);
    if (sql.exec("SELECT version FROM skill_versions WHERE skill = ? AND state = 'proposed' LIMIT 1", id).toArray().length)
      return json({ error: "another change waits already" }, 409);
    sql.exec("UPDATE skill_versions SET state = 'proposed' WHERE skill = ? AND version = ?", id, v.version);
    if (!s.version) sql.exec("UPDATE skills SET status = 'draft' WHERE id = ?", id);
    log(sql, id, v.version, "proposed", who.actor, note); bump(sql);
    return json({ ok: true });
  }
  if (act === "archive" || act === "restore") {
    if (act === "restore" && !s.version) return json({ error: "it was never published" }, 409);
    retireProposals(sql, id);
    sql.exec("UPDATE skills SET status = ?, updated = ?, by = ? WHERE id = ?", act === "archive" ? "archived" : "active", new Date().toISOString(), who.actor, id);
    log(sql, id, s.version, act === "archive" ? "archived" : "restored", who.actor, note); bump(sql);
    return json({ ok: true });
  }
  if (act === "lock") {
    sql.exec("UPDATE skills SET locked = ? WHERE id = ?", b.locked === false ? 0 : 1, id);
    log(sql, id, s.version, b.locked === false ? "unlocked" : "locked", who.actor); bump(sql);
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}
