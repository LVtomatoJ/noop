// noob's tools, defined and implemented ONCE. Used by:
//   - the cloud MCP server (cloud/src/mcp.ts) over the Worker's mirror of the data repo (files table), and
//   - the chat brain on the primary daemon (src/brain.ts) over the local data repo (~/.agent-hub/data).
// A tool reads through a ToolStore; every write goes through ToolStore.act(op). The local store performs the op
// (git-synced data repo, running agents); the cloud store forwards it to the primary daemon over the existing
// owner→fleet inbox — so a write has exactly one implementation, on the machine that owns the data.
// Never exposed here: merge, release, settings, machine credentials (policies/autonomy.md hard gates).

export type Ev = { id: string; ts: string; from: string; kind: string; text: string; ref?: string; [k: string]: unknown };
export type FileRow = { path: string; text: string; updated: string };

/** A write. `tool` is the tool name; the rest are its validated arguments. */
export type WriteOp =
  | { tool: "send_message"; text: string; reply_to?: string }
  | { tool: "create_task"; title: string; details?: string; repo?: string; follows?: string; channels?: unknown[]; new_work?: boolean }
  | { tool: "amend_task"; id: string; text: string }
  | { tool: "cancel_task"; id: string }
  | { tool: "set_priority"; id: string; priority: Priority }
  | { tool: "remember"; text: string; file: string }
  | { tool: "edit_memory"; file: string; match: string; text: string }
  | { tool: "answer_decision"; id: string; answer: string };

export interface ToolStore {
  /** One data-repo file (path relative to the data root), or null. */
  read(path: string): FileRow | null;
  /** Whether a live file exists at `path` (avoids loading its content BLOB when only existence is needed). */
  exists?(path: string): boolean;
  /** Files directly or indirectly under `dir` ("tasks/active/"), newest path first. */
  list(dir: string): FileRow[];
  /** Every task (`tasks/`) or card (`decisions/`) there is, as one line each. `list` stops at 2000 files and holds their whole
   *  text, and a fleet ends more tasks than that in two weeks. */
  lines(dir: "tasks/"): TaskLine[];
  lines(dir: "decisions/"): CardLine[];
  /** The fleet dashboard (same shape as GET /api/status). */
  status(): any;
  /** Feed events with seq > after, oldest first. */
  events(after: number, limit: number): { seq: number; ev: Ev }[];
  lastSeq(): number;
  /** Performs (local) or forwards (cloud) a write; returns what happened. */
  act(op: WriteOp): Promise<Record<string, unknown>>;
  /** A GET on the skill store ("/api/skills…"): its JSON, or null when it has no answer. */
  skills?(path: string): Promise<any>;
  /** Live state of a GitHub PR or issue (only where `gh` runs: the daemon). */
  github?(repo: string, number: number): Promise<Record<string, unknown>>;
}

export const TASK_STATES = ["inbox", "active", "waiting", "blocked", "failed", "done"] as const;
export const TASK_ID = /^T-[\w-]*\d{4}$/, DECISION_ID = /^[DP]-[\w]*\d{4}$/;
export const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
type Priority = (typeof PRIORITIES)[number];
/** Where `remember` and `edit_memory` may write: shared memory, a project's lessons and knowledge, or a former role's memory. */
export const MEMORY_FILE = /^(memory\/(?:experience\/)?[\p{L}\p{N}._-]+\.md|knowledge\/[\p{L}\p{N}._-]+\.md|agents\/[\w-]+\/memory\.md)$/u;

/** Replaces the one memory entry containing `match` with `text` (empty: deletes it). An entry is a line plus its indented
 * continuation lines. The new file text and the entry it changed, or the problem when `match` does not pick exactly one. */
export function editMemoryEntry(file: string, match: string, text: string): { text: string; entry: string } | string {
  const lines = file.split("\n");
  const hits = lines.flatMap((l, i) => (l.includes(match) ? [i] : []));
  if (!hits.length) return `no line contains "${match}"`;
  if (hits.length > 1) return `"${match}" matches ${hits.length} lines, be more specific:\n${hits.slice(0, 5).map((i) => lines[i]).join("\n")}`;
  const at = hits[0];
  let end = at + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
  const entry = lines.slice(at, end).join("\n");
  return { text: [...lines.slice(0, at), ...(text ? [text] : []), ...lines.slice(end)].join("\n"), entry };
}

// ---------------------------------------------------------------- data views

/** `---\nk: v\n---\nbody` → {meta, body}. */
export function parseDoc(text: string): { meta: Record<string, string>; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) { const i = line.indexOf(":"); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return { meta, body: m[2] };
}

const TASK_PATH = /^tasks\/[^/]+\/T-[^/]*\.md$/;
const folderOf = (path: string) => path.split("/")[1]!;
export type TaskRow = { id: string; title: string; state: string; agent?: string; host?: string; priority?: string; repo?: string; created?: string; updated?: string };
/** Among equal times, which are whole seconds: the later number first, T-10000 before T-9999. */
const laterId = (a: { id: string }, b: { id: string }) => b.id.localeCompare(a.id, undefined, { numeric: true });
const taskRow = (path: string, text: string, updated: string): TaskRow => {
  const { meta } = parseDoc(text);
  return { id: meta.id || path.split("/").pop()!.replace(/\.md$/, ""), title: meta.title ?? "", state: path.split("/")[1],
    agent: meta.agent, host: meta.claimed_by || meta.host, priority: meta.priority, repo: meta.repo, created: meta.created,
    updated: /^tasks\/(?:done|failed)\//.test(path) ? meta.finished ?? updated : updated }; // filing an ended task elsewhere is no news
};
export function listTasks(st: ToolStore, state = "open", query = "", limit = 50, offset = 0): TaskRow[] {
  const states = state === "all" ? TASK_STATES : state === "open" ? TASK_STATES.filter((s) => s !== "done" && s !== "failed") : [state];
  const q = query.toLowerCase();
  const ended: string[] = states.filter((s) => s === "done" || s === "failed");
  return [...states.filter((s) => !ended.includes(s)).flatMap((s) => st.list(`tasks/${s}/`).filter((f) => TASK_PATH.test(f.path)).map((f) => taskRow(f.path, f.text, f.updated))),
    ...(ended.length ? st.lines("tasks/") : []).filter((t) => ended.includes(folderOf(t.path))).map((t): TaskRow => ({ id: t.id, title: t.title, state: folderOf(t.path), agent: t.agent, host: t.host, priority: t.priority, repo: t.repo, created: t.created, updated: t.updated }))]
    .filter((t) => !q || `${t.id} ${t.title} ${t.repo ?? ""} ${t.agent ?? ""}`.toLowerCase().includes(q))
    .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? "") || laterId(a, b)).slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, Math.min(limit, 200)));
}
/** Names that pin a task to one thing: hyphenated project names (gpui-fast), repo names, PR/issue numbers (#2913). */
const entities = (text: string) => new Set([
  ...(text.toLowerCase().match(/[a-z0-9]+(?:[-_][a-z0-9]+)+/g) ?? []).filter((w) => !/^\d+(-\d+)*$/.test(w) && !/^(t|d|p)-[a-z]?\d+$/.test(w)),
  ...(text.match(/#\d{2,}/g) ?? []),
]);
/** Open tasks that look like the same work as a new one: they name the same project or PR. A routine run and the owner's
 *  later "release X now" are one job, so the brain must add to the open task instead of starting a second one. */
export function similarOpenTasks(st: ToolStore, title: string, repo?: string): TaskRow[] {
  const mine = entities(`${title} ${repo ? repo.split("/").pop() : ""}`);
  if (!mine.size) return [];
  return listTasks(st, "open", "", 200).filter((t) => {
    const theirs = entities(`${t.title} ${t.repo ? t.repo.split("/").pop() : ""}`);
    return [...mine].some((e) => theirs.has(e));
  }).slice(0, 5);
}
export const RUNS_KEPT = 5;
export function parseTaskBody(title: string | undefined, body: string) {
  // the owner's words (a quote) or the task's own first paragraph; daemon notes ("Requeued after ...") are not the request
  // (new requeues keep their note in meta.requeue_note; older bodies still carry "> Requeued ..." / "> Attempt N failed" quotes)
  const NOTE = /^>?\s*(Requeued|Retried|Resumed|Attempt \d+ failed)\b/i;
  const own = body.split("\n## ")[0].split(/\n\n+/).filter((p) => !NOTE.test(p.trim()));
  const quote = own.join("\n\n").match(/(^|\n)> [\s\S]*?(?=\n\n[^>]|$)/)?.[0];
  const request = (quote ?? (own.join("\n\n") || title || "")).replace(/^> ?/gm, "").trim().slice(0, 1200);
  const runs = [...body.matchAll(/## Run (\S+) · (\S+) · (\S+)\n\*\*(\w+)\*\* — ([^\n]*)/g)]
    .map((r) => ({ ts: r[1], host: r[2], cli: r[3], status: r[4], summary: r[5] })).slice(-RUNS_KEPT);
  return { request, runs };
}

export type TaskChanges = { files: number; added?: number; removed?: number };
export type PullState = "draft" | "open" | "merged" | "closed";
export type TaskPull = { url: string; title: string; state: PullState };
export const MAX_PULLS = 6, MAX_PULL_TITLE = 120;
const PULL_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i;
const PULL_STATES = new Set<PullState>(["draft", "open", "merged", "closed"]);

/** Worktree change counts stored in task front matter. */
export function parseChanges(raw?: string): TaskChanges | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || !Number.isInteger(v.files) || v.files < 0) return undefined;
    const added = Number.isInteger(v.added) && v.added >= 0 ? v.added : undefined;
    const removed = Number.isInteger(v.removed) && v.removed >= 0 ? v.removed : undefined;
    return { files: v.files, ...(added !== undefined ? { added } : {}), ...(removed !== undefined ? { removed } : {}) };
  } catch { return undefined; }
}

/** Confirmed GitHub pull requests stored in task front matter. */
export function parsePulls(raw?: string): TaskPull[] | undefined {
  if (!raw) return undefined;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return undefined;
    const seen = new Set<string>(), out: TaskPull[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const url = typeof item.url === "string" ? item.url.trim() : "";
      const m = url.match(PULL_URL);
      if (!m || !PULL_STATES.has(item.state)) continue;
      const key = `${m[1].toLowerCase()}#${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rawTitle = typeof item.title === "string" ? item.title.replace(/\s+/g, " ").trim() : "";
      const title = rawTitle.length > MAX_PULL_TITLE ? `${rawTitle.slice(0, MAX_PULL_TITLE - 1).trimEnd()}…` : rawTitle || `#${m[2]}`;
      out.push({ url, title, state: item.state });
      if (out.length >= MAX_PULLS) break;
    }
    return out.length ? out : undefined;
  } catch { return undefined; }
}

/** Update already-recorded pulls from PR states the daemon learned elsewhere (e.g. supervisor `readPrState`). Pure. */
export function applyLearnedPulls(raw: string | undefined, learned: Iterable<[string, string]>): string | undefined {
  const cur = parsePulls(raw);
  if (!cur?.length) return raw;
  const byKey = new Map<string, string>();
  for (const [ref, state] of learned) {
    const m = ref.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i) ?? ref.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
    if (m && state) byKey.set(`${m[1].toLowerCase()}#${m[2]}`, state.toUpperCase());
  }
  if (!byKey.size) return raw;
  let changed = false;
  const next = cur.map((p) => {
    const m = p.url.match(PULL_URL);
    const gh = m ? byKey.get(`${m[1].toLowerCase()}#${m[2]}`) : undefined;
    if (!gh) return p;
    const state: PullState = gh === "MERGED" ? "merged" : gh === "CLOSED" ? "closed" : gh === "OPEN" ? (p.state === "draft" ? "draft" : "open") : p.state;
    if (state === p.state) return p;
    changed = true;
    return { ...p, state };
  });
  return changed ? JSON.stringify(next) : raw;
}

/** What a task produced (its checkout diff and pull requests) and the owner message it came from. */
export function taskProducts(m: Record<string, string>): { changes?: TaskChanges; pulls?: TaskPull[]; message?: string } {
  const changes = parseChanges(m.changes);
  const pulls = parsePulls(m.pulls);
  const message = m.message?.trim() || undefined;
  return { ...(changes ? { changes } : {}), ...(pulls?.length ? { pulls } : {}), ...(message ? { message } : {}) };
}

/** Where a cancelled task returns on restore: the state it had before cancelling, else the queue (`inbox`). */
export function restoreTarget(
  meta: Record<string, string>,
  hasCard: boolean,
): { folder: "inbox" | "waiting" | "blocked" | "proposed" | "failed"; state: string } {
  const from = meta.cancelled_from;
  if (from === "failed" || (!from && meta.status === "failed")) return { folder: "failed", state: "failed" };
  // an older version did not write down where a task was: one that never ran and waited for a yes goes on waiting for it
  if (from === "proposed" || (!from && !meta.started && !meta.approval && meta.origin !== "owner" && /^(followup|routine):/.test(meta.source ?? ""))) return { folder: "proposed", state: "proposed" };
  if (from === "waiting") {
    const parked = !!(meta.cancelled_wake_at || meta.wake_at || meta.wait_kind);
    return { folder: "waiting", state: parked ? "parked" : "waiting" };
  }
  if (from === "blocked" && hasCard) return { folder: "blocked", state: "blocked" };
  const state = meta.parked && meta.requires ? "nohost" : "inbox";
  return { folder: "inbox", state };
}

/** Where a task came from and what it used: its automation or request, projects, skills, and whether it found nothing to do. */
export const taskOrigin = (m: Record<string, string>, state: string, summary = "") => ({
  source: m.source, channels: m.channels ? taskChannels(m) : undefined, skills: m.skills_used, quiet: (state === "done" && isNoChangeRoutine(m.source, summary)) || undefined });

/** A task as the app shows it: also one that waits for the owner's approval. Cancelled tasks live in rejected/, next to routine copies nobody approved. */
const HISTORY_STATES = [...TASK_STATES, "proposed", "rejected"] as const;
const historyRow = (f: FileRow, folder: string) => {
  const { meta: m } = parseDoc(f.text);
  const state = folder === "waiting" && m.after_run ? "inbox" : folder === "waiting" && m.wake_at ? "parked" : folder === "inbox" && m.parked && m.requires ? "nohost" : folder === "rejected" ? "cancelled" : folder;
  const summary = lastRunSummary(f.text);
  return { id: m.id || f.path.split("/").pop()!.replace(/\.md$/, ""), title: m.title ?? "", agent: m.agent, host: m.claimed_by, state, needs: state === "nohost" ? m.requires : undefined,
    started: m.started, created: m.created, finished: m.finished ?? m.cancelled, updated: m.finished ?? m.cancelled ?? m.started ?? m.created ?? f.updated, attempt: m.attempt, cli: m.cli_used, model: m.model, summary, ...taskOrigin(m, state, summary), ...taskProducts(m) };
};

/** Clauses that say what did not happen, and words that say something did: "Merged #1; no schema changes" is news. */
const DENIED = /(没有|未|无|\b(no|not|nothing|none|without)\b)[^。.;；,，]*/gi;
const ACTED = /\b(merged|proposed|opened|pushed|published|created|fixed|updated|found|failed)\b|提案|提议|合并|推送|修复|新建|更新|发布|发现|失败/i;
/** A routine run that changed nothing: journal it, do not send it to the owner's channel. */
export const NO_CHANGE = /(本轮)?(没有|未|无)(做)?(任何)?(修改|改动|变化|推送|新)|无变化|nothing (new|changed|to do)|no changes?\b/i;
export const isNoChangeRoutine = (source: string | undefined, summary: string) =>
  /^routine:/.test(source ?? "") && NO_CHANGE.test(summary) && !ACTED.test(summary.replace(DENIED, ""));

/** The task's latest run summary, one line: what the history row reads under the title. */
function lastRunSummary(text: string): string | undefined {
  let last: string | undefined;
  for (const r of text.matchAll(/\n## Run [^\n]*\n\*\*\w+\*\* — ([^\n]*)/g)) last = r[1];
  return last ? last.trim().slice(0, 200) : undefined;
}

/** One task as every list needs it, without its text: what the stores keep per file (`lines`). */
export type TaskLine = ReturnType<typeof historyRow> & { path: string; priority?: string; repo?: string; reports?: string[]; files_used?: string };
export type CardLine = { path: string; id: string; task?: string; title: string; updated: string };
/** Raise it when a line gets another field: the Worker then reads its files again (mcp.ts listLines). */
export const LINES_VERSION = 2;
export function taskLine(f: FileRow): TaskLine | null {
  if (!TASK_PATH.test(f.path)) return null;
  const folder = folderOf(f.path), { meta, body } = parseDoc(f.text);
  if (!(HISTORY_STATES as readonly string[]).includes(folder) || (folder === "rejected" && !meta.cancelled)) return null; // rejected: a routine copy nobody approved is no work
  const reports = [...new Set([...body.matchAll(/\breports\/[\w./-]+\.md\b/g)].map((m) => m[0]))].filter((p) => !p.split("/").includes(".."));
  return { ...historyRow(f, folder), path: f.path, ...(meta.priority ? { priority: meta.priority } : {}), ...(meta.repo ? { repo: meta.repo } : {}), ...(reports.length ? { reports } : {}), ...(meta.files_used ? { files_used: meta.files_used } : {}) };
}
export function cardLine(f: FileRow): CardLine | null {
  const { meta } = parseDoc(f.text);
  return /^decisions\/(open|closed)\/[^/]+\.md$/.test(f.path) && meta.id
    ? { path: f.path, id: meta.id, ...(meta.task ? { task: meta.task } : {}), title: meta.question ?? meta.id, updated: meta.answered ?? meta.created ?? f.updated } : null;
}
/** The tasks, each once: one copied in two folders mid-sync counts where it is furthest from done. */
function historyLines(st: ToolStore): TaskLine[] {
  const at = (t: TaskLine) => (HISTORY_STATES as readonly string[]).indexOf(folderOf(t.path)), by = new Map<string, TaskLine>();
  for (const t of st.lines("tasks/")) { const old = by.get(t.id); if (!old || at(t) < at(old)) by.set(t.id, t); }
  return [...by.values()];
}

/** Every task the fleet has, newest first, a page at a time. */
/** The history's status filter: each choice and the task states it covers. */
export const HISTORY_FILTERS: Record<string, string[]> = {
  active: ["active"], waiting: ["inbox", "waiting", "nohost", "parked", "proposed"], blocked: ["blocked"], done: ["done"], failed: ["failed", "cancelled"],
};

/** The history's query, as GET /api/tasks takes it. `routine` and `channel` narrow it to one automation or project. */
export const historyQuery = (q: URLSearchParams) => ({ query: q.get("q") ?? "", offset: Number(q.get("offset")), limit: Number(q.get("limit")), state: q.get("state") ?? "", sort: q.get("sort") ?? "", routine: q.get("routine") ?? "", followups: q.get("followups") === "1", channel: q.get("channel") ?? "" });
export function taskHistory(st: ToolStore, opts: { query?: string; offset?: number; limit?: number; state?: string; sort?: string; routine?: string; followups?: boolean; channel?: string } = {}) {
  const key = opts.sort === "created" ? "created" : "updated"; // newest last change, or newest first created
  const words = (opts.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const states = HISTORY_FILTERS[opts.state ?? ""];
  const lines = historyLines(st);
  const mine = (t: TaskLine) => t.source === `routine:${opts.routine}` || t.source === `approved:routine:${opts.routine}`;
  // A follow-up's source survives approval. Match against all runs before search, state filters and paging.
  const runs = opts.followups && opts.routine ? new Set(lines.filter(mine).map((t) => t.id)) : undefined;
  const parent = (t: { source?: string }) => opts.followups ? t.source?.match(/^(?:approved:)?followup:(T-[\w-]+)$/)?.[1] : undefined;
  const found = lines
    .filter((t) => { if (!words.length) return true; const hay = `${t.id} ${t.title} ${t.agent ?? ""} ${t.summary ?? ""}`.toLowerCase(); return words.every((w) => hay.includes(w)); })
    .filter((t) => (!opts.routine || mine(t) || runs?.has(parent(t) ?? "")) && (!opts.channel || !!t.channels?.includes(opts.channel)));
  const inState = (list: string[]) => found.filter((t) => list.includes(String(t.state ?? "")));
  // what each status filter would find; the lines are read already, so counting costs nothing more
  const counts: Record<string, number> = { all: found.length, ...Object.fromEntries(Object.entries(HISTORY_FILTERS).map(([k, list]) => [k, inState(list).length])) };
  const all = (states ? inState(states) : found)
    .sort((a, b) => String(b[key] ?? b.updated ?? "").localeCompare(String(a[key] ?? a.updated ?? "")) || laterId(a, b));
  const offset = Math.max(0, Number(opts.offset) || 0), limit = Math.max(1, Math.min(Number(opts.limit) || 50, 200));
  return { tasks: all.slice(offset, offset + limit).map(({ path: _, reports: _r, repo: _o, priority: _p, files_used: _f, ...t }) => opts.followups ? { ...t, parent: parent(t) } : t), total: all.length, counts };
}

/** Only short summaries stay in the task file. The step log has its own lifetime and no version history. */
export const runLogPath = (id: string) => `fleet/runlogs/${id}.json`;
export type RunLog = { log?: { at: string; text: string; item?: string; command?: string; run: number }[]; log_more?: boolean };
export function readRunLog(text?: string): RunLog {
  if (text) try {
    const { log, log_more } = JSON.parse(text);
    if (Array.isArray(log) && log.every((l) => typeof l?.text === "string" && typeof l.at === "string" && Number.isSafeInteger(l.run)
      && (l.item === undefined || typeof l.item === "string") && (l.command === undefined || typeof l.command === "string")))
      return { log, log_more: log_more === true || undefined };
  } catch {}
  return { log_more: true }; // expired or unreadable
}
export function taskPlan(meta: Record<string, string>) {
  if (meta.plan) try {
    const p = JSON.parse(meta.plan);
    if (Array.isArray(p) && p.length <= 20 && p.every((t) => typeof t?.text === "string" && ["todo", "active", "done"].includes(t.state)
      && (t.at === undefined || typeof t.at === "string"))) return p;
  } catch {}
}
function taskFindings(meta: Record<string, string>) {
  if (meta.findings) try {
    const f = JSON.parse(meta.findings);
    if (Array.isArray(f) && f.length <= 6 && f.every((t) => typeof t?.text === "string" && typeof t.at === "string")) return f;
  } catch {}
}

/** One task for the app's task page, wherever it is. */
export function taskInfo(st: ToolStore, id: string) {
  if (!TASK_ID.test(id)) return null;
  for (const s of HISTORY_STATES) {
    const f = st.read(`tasks/${s}/${id}.md`);
    if (!f) continue;
    // the cards it asked: they belong to its conversation
    const decisions = st.lines("decisions/").filter((d) => d.task === id).map((d) => d.id);
    const { meta, body } = parseDoc(f.text);
    const details = s === "active" ? {} : { plan: taskPlan(meta), findings: taskFindings(meta) };
    const log = meta.has_log ? readRunLog(st.read(runLogPath(id))?.text) : {};
    return { ...historyRow(f, s), ...parseTaskBody(meta.title, body), decisions, ...details, ...log };
  }
  return null;
}

export function getTask(st: ToolStore, id: string) {
  for (const s of TASK_STATES) {
    const f = st.read(`tasks/${s}/${id}.md`);
    if (f) { const { meta, body } = parseDoc(f.text); return { ...taskRow(`tasks/${s}/${id}.md`, f.text, f.updated), meta, body: body.slice(0, 20_000) }; }
  }
  return null;
}
const options = (s?: string) => (s ?? "").split(" | ").map((x) => x.trim()).filter(Boolean);
export function listDecisions(st: ToolStore, which: "open" | "closed" = "open", limit = 30) {
  return st.list(`decisions/${which}/`).filter((f) => f.path.endsWith(".md")).slice(0, limit).map((f) => {
    const { meta, body } = parseDoc(f.text);
    // a proposals card has no options field: its numbered lines are what the owner picks from
    return { id: meta.id, question: meta.question, options: meta.kind === "proposals" ? body.match(/^\d+\. .+$/gm) ?? [] : options(meta.options), recommendation: meta.recommendation, task: meta.task,
      created: meta.created, answer: meta.answer, context: (body.match(/## Context\n([\s\S]*)\n## Options\b/) ?? body.match(/## Context\n([\s\S]*?)(\n## Answer\b|$)/))?.[1]?.trim().slice(0, 4000) };
  });
}
/** Routines from config.toml ([[routine]] blocks) and those made in the app (settings.json): name, schedule, enabled, and the first line of the prompt. */
export function listRoutines(st: ToolStore) {
  const toml = st.read("config.toml")?.text ?? "";
  // changes made from the UI live in settings.json and win over config.toml, as they do for the scheduler (loadConfig)
  let ui: Record<string, { enabled?: boolean; every?: string; desc?: string; prompt?: string; removed?: boolean } | null> = {};
  try { ui = JSON.parse(st.read("settings.json")?.text ?? "{}").routines ?? {}; } catch {}
  const about = (t?: string) => (t ?? "").split("\n")[0].slice(0, 200);
  const shared = toml.split(/^\[\[routine\]\]\s*$/m).slice(1).map((b) => {
    const block = b.split(/^\[/m)[0];
    const v = (k: string) => block.match(new RegExp(`^${k}\\s*=\\s*"""([\\s\\S]*?)"""|^${k}\\s*=\\s*"([^"]*)"|^${k}\\s*=\\s*(\\w+)`, "m"));
    const g = (k: string) => { const m = v(k); return m ? (m[1] ?? m[2] ?? m[3]) : undefined; };
    const change = ui[g("name") ?? ""] ?? {};
    return { name: g("name"), every: change.every ?? g("every"), at: g("at"), enabled: change.enabled ?? g("enabled") !== "false", about: about(change.desc || g("desc") || change.prompt || g("prompt")) };
  }).filter((r) => r.name);
  const own = Object.entries(ui).flatMap(([name, r]) => (r?.every && r.prompt && !r.removed && !shared.some((x) => x.name === name) ? [{ name, every: r.every, at: undefined, enabled: r.enabled !== false, about: about(r.desc || r.prompt) }] : []));
  return [...shared, ...own];
}
/** Lines of the journal (journal/YYYY-MM-DD.md) that contain every word of the query, newest day first. */
export function searchJournal(st: ToolStore, query: string, days = 14, limit = 40) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const out: { day: string; line: string }[] = [];
  for (const f of st.list("journal/").filter((f) => /^journal\/\d{4}-\d{2}-\d{2}\.md$/.test(f.path)).sort((a, b) => b.path.localeCompare(a.path)).slice(0, days)) {
    for (const line of f.text.split("\n").reverse()) {
      const l = line.toLowerCase();
      if (line.trim() && words.every((w) => l.includes(w))) out.push({ day: f.path.slice(8, 18), line: line.slice(0, 400) });
      if (out.length >= limit) return out;
    }
  }
  return out;
}
/** Memory: one file in full, or the index of memory files. */
export function readMemory(st: ToolStore, file?: string, query?: string) {
  if (file) {
    if (!MEMORY_FILE.test(file) && !/^agents\/[\w-]+\/profile\.md$/.test(file) && !/^policies\/[\w.-]+\.md$/.test(file)) return null;
    const f = st.read(file);
    if (!f) return null;
    const q = (query ?? "").toLowerCase();
    return { file, updated: f.updated, text: q ? f.text.split("\n").filter((l) => l.toLowerCase().includes(q)).join("\n").slice(0, 20_000) : f.text.slice(0, 20_000) };
  }
  const files = [...st.list("memory/"), ...st.list("knowledge/"), ...st.list("agents/").filter((f) => f.path.endsWith("/memory.md"))].filter((f) => MEMORY_FILE.test(f.path));
  const q = (query ?? "").toLowerCase();
  return { files: files.map((f) => ({ file: f.path, updated: f.updated, lines: f.text.split("\n").length,
    ...(q ? { matches: f.text.split("\n").filter((l) => l.toLowerCase().includes(q)).slice(0, 10) } : {}) }))
    .filter((f) => !q || (f.matches?.length ?? 0) > 0) };
}

/** Fleet status trimmed to what a reader needs. */
export function statusView(st: ToolStore) {
  const s = st.status() ?? {};
  return { hub: s.hub, tasks: s.tasks, decisions: s.decisions,
    hosts: (s.hosts ?? []).map((h: any) => ({ host: h.host, online: h.online, state: h.state, caps: h.caps, running: h.running ?? h.tasks })),
    active: (s.active ?? []).map((t: any) => ({ id: t.id, title: t.title, host: t.host, started: t.started, activity: t.activity })),
    open: (s.recent ?? []).filter((t: any) => ["inbox", "nohost", "waiting", "parked", "blocked"].includes(t.state)).map((t: any) => ({ id: t.id, title: t.title, state: t.state })) };
}
export function feedView(st: ToolStore, cursor: number | undefined, limit: number) {
  const n = Math.max(1, Math.min(limit || 50, 300));
  const after = cursor === undefined ? st.lastSeq() - n : cursor;
  const rows = st.events(Math.max(0, after), n);
  return { cursor: rows.length ? rows[rows.length - 1].seq : Math.max(cursor ?? 0, st.lastSeq()), events: rows.map((r) => r.ev) };
}

// ---------------------------------------------------------------- tool list
export type Tool = {
  name: string; title: string; description: string; inputSchema: any; annotations: Record<string, boolean>;
  write?: boolean;
  /** Where it is offered: both (default), only the MCP server (needs a live connection), or only the chat brain. */
  only?: "mcp" | "brain";
};
const RO = { readOnlyHint: true, openWorldHint: false };
const RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const RW_IDEM = { ...RW, idempotentHint: true };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const str = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
const int = (description: string, extra: object = {}) => ({ type: "integer", description, ...extra });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

export const TOOLS: Tool[] = [
  // ---- read
  { name: "get_status", title: "Fleet status", annotations: RO, inputSchema: obj({}),
    description: "Current state of the Noob fleet: online machines, running tasks with their latest activity, task counts per state, and decisions waiting for the owner." },
  { name: "list_tasks", title: "List tasks", annotations: RO,
    inputSchema: obj({ state: str("Which tasks: open (default: queued, running, waiting, blocked), all, or one state", { enum: ["open", "all", ...TASK_STATES] }),
      query: str("Case-insensitive filter on id, title, repo"), limit: int("Max rows (default 50, max 200)", { minimum: 1, maximum: 200 }),
      offset: int("Rows to skip, to read further pages", { minimum: 0 }) }),
    description: "List the fleet's tasks (id, title, state, host, repo), newest first." },
  { name: "get_task", title: "Get task", annotations: RO, inputSchema: obj({ id: str("Task id, e.g. T-0184") }, ["id"]),
    description: "One task in full: its metadata, its description/result notes, the recent feed events about it and, while it runs, its agent's latest activity (when and what step)." },
  { name: "list_decisions", title: "Open decisions", annotations: RO,
    inputSchema: obj({ which: str("open (default) or closed", { enum: ["open", "closed"] }), limit: int("Max rows (default 30)", { minimum: 1, maximum: 100 }) }),
    description: "Decision cards waiting for the owner (question, options, recommendation, context). Answer one with answer_decision." },
  { name: "get_feed", title: "Read the feed", annotations: RO,
    inputSchema: obj({ cursor: int("Return events after this cursor (from a previous call); omit for the latest ones"), limit: int("Max events (default 50, max 300)", { minimum: 1, maximum: 300 }) }),
    description: "The chat/activity feed the owner sees in the Noob app: agent reports, decisions, owner messages, system notices. Returns {cursor, events}; pass cursor back to get only newer events." },
  { name: "wait_for_events", title: "Wait for new events", annotations: RO, only: "mcp",
    inputSchema: obj({ cursor: int("Cursor from get_feed / a previous wait"), timeout_seconds: int("How long to wait (default 30, max 50)", { minimum: 1, maximum: 50 }) }, ["cursor"]),
    description: "Blocks until the fleet emits new events after `cursor` (or the timeout passes) and returns them. For clients that do not receive MCP notifications." },
  { name: "list_skills", title: "List skills", annotations: RO, inputSchema: obj({}),
    description: "The methods the fleet's agents can use: id, version, what each is for, how often it was used, and versions proposed but not approved yet." },
  { name: "read_skill", title: "Read a skill", annotations: RO,
    inputSchema: obj({ id: str("From list_skills"), version: int("Optional: an older or a proposed version", { minimum: 1 }) }, ["id"]),
    description: "One skill in full: its text, its versions with their results, and its change history." },
  { name: "list_routines", title: "List routines", annotations: RO, inputSchema: obj({}),
    description: "The fleet's recurring routines (name, schedule, enabled, what it does)." },
  { name: "read_memory", title: "Read memory", annotations: RO,
    inputSchema: obj({ file: str("Optional: a path from the list, or policies/<name>.md; omit to list memory files"),
      query: str("Optional: only lines containing this text (case-insensitive)") }),
    description: "The fleet's durable memory: the owner's preferences, principles, taste and projects (memory/*.md), the lessons of earlier runs (memory/experience/<project>.md) and what is known about a project (knowledge/<project>.md). Without `file`, lists the files (with matching lines when `query` is given)." },
  { name: "search_journal", title: "Search the journal", annotations: RO,
    inputSchema: obj({ query: str("Words that must all appear in the line"), days: int("How many recent days (default 14, max 60)", { minimum: 1, maximum: 60 }) }, ["query"]),
    description: "Search the fleet's daily journal (what every machine did: tasks started/finished, decisions, deploys), newest first." },
  { name: "search", title: "Search", annotations: RO, inputSchema: obj({ query: str("What to look for") }, ["query"]),
    description: "Search Noob tasks and decisions. Returns {results:[{id, title, url}]}; use fetch with an id for the full text." },
  { name: "fetch", title: "Fetch", annotations: RO, inputSchema: obj({ id: str("An id from search: a task (T-…) or decision (D-…)") }, ["id"]),
    description: "Full text of a task or decision found by search. Returns {id, title, text, url, metadata}." },
  { name: "github_status", title: "GitHub PR/issue state", annotations: RO, only: "brain",
    inputSchema: obj({ ref: str("A PR or issue: URL, owner/repo#123, or #123 with repo"), repo: str("owner/repo when ref is only a number") }, ["ref"]),
    description: "Live state of a GitHub PR or issue (state, merged, review decision, checks, last commits/comments). Use it for any status question about a PR or issue." },
  // ---- write
  { name: "send_message", title: "Message the fleet", annotations: RW, write: true, only: "mcp",
    inputSchema: obj({ text: str("The message, as the owner would type it in chat"), reply_to: str("Optional: task id (T-…) or event id this replies to") }, ["text"]),
    description: "Send a chat message to the fleet as the owner (same as typing in the Noob app). The chat brain answers it and acts on it." },
  { name: "create_task", title: "Create a task", annotations: RW, write: true,
    inputSchema: obj({ title: str("Short imperative title"), details: str("Goal, context and acceptance criteria — everything the agent needs, in the owner's words"),
      repo: str("Optional repo, e.g. longbridge/nsh"),
      channels: { type: "array", description: "Projects matched by goal: existing slugs; empty for none", items: { type: "string" }, maxItems: 3 },
      follows: str("Optional: the task (T-…) this continues or corrects; the new task reads its result"),
      new_work: { type: "boolean", description: "Set only when an open task about the same project/PR exists and this is clearly separate work, not a step of it" } }, ["title"]),
    description: "Hand a piece of work to the fleet. An agent picks it up, does it and reports back in the feed. Use for anything that takes more than a quick answer (code, reviews, releases, research)." },
  { name: "amend_task", title: "Add to a task", annotations: RW, write: true,
    inputSchema: obj({ id: str("A task, open or finished, e.g. T-0184"), text: str("What to add or change, in the owner's words") }, ["id", "text"]),
    description: "Add the owner's follow-up to a task: an extra requirement, a correction, more context. A running task gets it only when its current run ends (it then reruns with it), so it cannot make a run report sooner; a waiting task is woken; a finished task reopens under the same id; a task waiting on a decision card takes it as the answer." },
  { name: "cancel_task", title: "Cancel a task", annotations: DESTRUCTIVE, write: true,
    inputSchema: obj({ id: str("Task id, e.g. T-0184") }, ["id"]),
    description: "Cancel a task (queued, waiting, blocked or running; its sub-tasks too). Only when the owner clearly asks to stop or drop it." },
  { name: "set_priority", title: "Reprioritise a task", annotations: RW_IDEM, write: true,
    inputSchema: obj({ id: str("Task id"), priority: str("New priority", { enum: [...PRIORITIES] }) }, ["id", "priority"]),
    description: "Change an open task's priority (urgent, high, normal, low); the scheduler picks higher priority first." },
  { name: "remember", title: "Remember", annotations: RW, write: true,
    inputSchema: obj({ text: str("The rule or fact, one or two sentences, phrased so it is useful later (who/what it applies to, and why)"),
      file: str("memory/owner.md (who the owner is), memory/principles.md (how to work), memory/taste.md (UI/code taste), memory/projects.md, or memory/experience/<channel>.md for what was learned in one project") }, ["text", "file"]),
    description: "Write a durable memory the whole fleet reads from now on: the owner's preference, a rule ('always do this'), a fact about a project." },
  { name: "edit_memory", title: "Edit or delete a memory", annotations: DESTRUCTIVE, write: true,
    inputSchema: obj({ file: str("The memory file, as listed by read_memory"),
      match: str("Text copied from the entry, enough to pick exactly one line (find it with read_memory first)"),
      text: str("The whole corrected entry, replacing the old one. Omit to delete the entry") }, ["file", "match"]),
    description: "Correct or delete one existing memory entry, when the owner says it is wrong, outdated or should go. New facts go in remember." },
  { name: "answer_decision", title: "Answer a decision", annotations: RW, write: true,
    inputSchema: obj({ id: str("Decision id, e.g. D-0025"), answer: str("An option letter (A, B, …) or a free-text answer") }, ["id", "answer"]),
    description: "Answer a decision card (or change the answer the owner gave minutes ago), exactly like tapping an option in the Noob app. For a proposals card (P-…) or a card whose items are picked by number, the answer must start with the item numbers to do, all or none, then a colon and the owner's words: \"1,3: skip the rest\", \"2: not 1\"." },
];

export const toolsFor = (where: "mcp" | "brain") => TOOLS.filter((t) => !t.only || t.only === where);
export const isWrite = (name: string) => !!TOOLS.find((t) => t.name === name)?.write;

// ---------------------------------------------------------------- run
export type ToolResult = { ok: true; data: any } | { ok: false; error: string };
const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Validates a write's arguments; the op, or the problem. */
export function writeOp(name: string, a: any, st: ToolStore): WriteOp | string {
  a ??= {};
  const has = (p: string) => (st.exists ? st.exists(p) : !!st.read(p));
  const open = (id: string, dirs = ["inbox", "active", "waiting", "blocked"]) => dirs.some((d) => has(`tasks/${d}/${id}.md`));
  switch (name) {
    case "send_message": return s(a.text) ? { tool: name, text: s(a.text).slice(0, 20_000), ...(s(a.reply_to) ? { reply_to: s(a.reply_to) } : {}) } : "text required";
    case "create_task": {
      if (!s(a.title)) return "title required";
      return { tool: name, title: s(a.title).slice(0, 120), details: s(a.details).slice(0, 20_000) || undefined, repo: s(a.repo) || undefined,
        follows: TASK_ID.test(s(a.follows)) ? s(a.follows) : undefined, ...(Array.isArray(a.channels) ? { channels: a.channels.slice(0, 3) } : {}), ...(a.new_work === true ? { new_work: true } : {}) };
    }
    case "amend_task": {
      const id = s(a.id);
      if (!TASK_ID.test(id) || !s(a.text)) return "id (T-…) and text required";
      if (!open(id, ["inbox", "active", "waiting", "blocked", "done", "failed"])) return `${id} cannot be continued (unknown or cancelled); create a task instead`;
      return { tool: name, id, text: s(a.text).slice(0, 20_000) };
    }
    case "cancel_task": {
      const id = s(a.id);
      if (!TASK_ID.test(id)) return "id (T-…) required";
      if (!open(id, ["inbox", "active", "waiting", "blocked", "proposed"])) return `${id} is not open`;
      return { tool: name, id };
    }
    case "set_priority": {
      const id = s(a.id), priority = s(a.priority) as Priority;
      if (!TASK_ID.test(id) || !PRIORITIES.includes(priority)) return `id and priority (${PRIORITIES.join("|")}) required`;
      if (!open(id)) return `${id} is not open`;
      return { tool: name, id, priority };
    }
    case "remember": {
      const text = s(a.text), file = s(a.file);
      if (!text) return "text required";
      if (!MEMORY_FILE.test(file) || (file.startsWith("agents/") && !has(file))) return "file must be memory/<name>.md, memory/experience/<project>.md or knowledge/<project>.md";
      return { tool: name, text: text.slice(0, 2000), file };
    }
    case "edit_memory": {
      const file = s(a.file), match = s(a.match), text = s(a.text).replace(/\s*\n\s*/g, " ").slice(0, 2000);
      if (!match) return "match required";
      if (!MEMORY_FILE.test(file)) return "file must be one read_memory lists";
      const row = st.read(file);
      if (!row) return `${file} not found`;
      const edit = editMemoryEntry(row.text, match, text);
      return typeof edit === "string" ? edit : { tool: name, file, match, text };
    }
    case "answer_decision": {
      const id = s(a.id), answer = s(a.answer);
      if (!DECISION_ID.test(id) || !answer) return "id (D-…) and answer required";
      if (!has(`decisions/open/${id}.md`) && !has(`decisions/closed/${id}.md`)) return `decision ${id} not found`;
      return { tool: name, id, answer: answer.slice(0, 5000) };
    }
  }
  return `unknown tool: ${name}`;
}

/** `https://github.com/o/r/pull/1`, `o/r#1`, or `#1`/`1` with `repo` → {repo, number}. */
export function parseGithubRef(ref: string, repo = ""): { repo: string; number: number } | null {
  const m = ref.match(/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)/) ?? ref.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (m) return { repo: m[1], number: Number(m[2]) };
  const n = ref.match(/^#?(\d+)$/);
  return n && /^[\w.-]+\/[\w.-]+$/.test(repo) ? { repo, number: Number(n[1]) } : null;
}

/** Runs one tool (everything but the transport-bound wait_for_events). `base`: the hub's public URL, for links. */
export async function runTool(st: ToolStore, name: string, a: any, base = ""): Promise<ToolResult> {
  a ??= {};
  const ok = (data: any): ToolResult => ({ ok: true, data });
  const bad = (error: string): ToolResult => ({ ok: false, error });
  if (isWrite(name)) {
    const op = writeOp(name, a, st);
    if (typeof op === "string") return bad(op);
    try { return ok(await st.act(op)); } catch (e) { return bad(`${name} failed: ${e instanceof Error ? e.message : e}`); }
  }
  switch (name) {
    case "get_status": return ok(statusView(st));
    case "github_status": {
      const r = parseGithubRef(s(a.ref), s(a.repo));
      if (!r) return bad("ref must be a PR/issue URL, owner/repo#N, or #N with repo");
      if (!st.github) return bad("GitHub is not reachable here");
      try { return ok(await st.github(r.repo, r.number)); } catch (e) { return bad(`github_status failed: ${e instanceof Error ? e.message : e}`); }
    }
    case "list_tasks": return ok({ tasks: listTasks(st, s(a.state) || "open", s(a.query), Number(a.limit) || 50, Number(a.offset) || 0) });
    case "get_task": {
      const id = s(a.id);
      const t = TASK_ID.test(id) ? getTask(st, id) : null;
      if (!t) return bad(`task ${id} not found`);
      const events = st.events(Math.max(0, st.lastSeq() - 2000), 2000).map((r) => r.ev)
        .filter((e) => e.ref === id || String(e.text ?? "").includes(id)).slice(-20);
      // A running agent writes nothing to its task file until the run ends: its sign of life is the heartbeat's
      // activity. Without it a busy hour-long run read as "no update since it started".
      const activity = t.state === "active" ? (st.status()?.active ?? []).find((x: any) => x.id === id)?.activity : undefined;
      return ok({ ...t, ...(activity ? { activity } : {}), events });
    }
    case "list_decisions": return ok({ decisions: listDecisions(st, a.which === "closed" ? "closed" : "open", Number(a.limit) || 30) });
    case "get_feed": return ok(feedView(st, a.cursor === undefined || a.cursor === null ? undefined : Number(a.cursor), Number(a.limit) || 50));
    case "list_skills": case "read_skill": {
      const id = s(a.id), one = name === "read_skill";
      if (one && !id) return bad("id required");
      const r = await st.skills?.(one ? `/api/skills/get?id=${encodeURIComponent(id)}${Number(a.version) ? `&version=${Number(a.version)}` : ""}` : "/api/skills").catch(() => null);
      if (!r || r.error) return bad(r?.error ?? "the skill store cannot be reached");
      if (one) return ok(r);
      return ok({ skills: r.skills.map((k: any) => ({ id: k.id, version: k.version, status: k.status, description: k.description, uses: k.uses, ...(k.pending ? { proposed: k.pending } : {}) })) });
    }
    case "list_routines": return ok({ routines: listRoutines(st) });
    case "read_memory": {
      const r = readMemory(st, s(a.file) || undefined, s(a.query) || undefined);
      return r ? ok(r) : bad(`${s(a.file)} not found or not readable`);
    }
    case "search_journal": {
      const q = s(a.query);
      if (!q) return bad("query required");
      return ok({ lines: searchJournal(st, q, Math.max(1, Math.min(Number(a.days) || 14, 60))) });
    }
    case "search": {
      const q = s(a.query);
      const tasks = listTasks(st, "all", q, 20).map((t) => ({ id: t.id, title: `${t.id} ${t.title} (${t.state})`, url: `${base}/?ref=${t.id}` }));
      const ql = q.toLowerCase();
      const decisions = [...listDecisions(st, "open", 100), ...listDecisions(st, "closed", 100)]
        .filter((d) => d.id && (!ql || `${d.id} ${d.question} ${d.context ?? ""}`.toLowerCase().includes(ql)))
        .slice(0, 10).map((d) => ({ id: d.id, title: `${d.id} ${d.question}`, url: `${base}/?ref=${d.id}` }));
      return ok({ results: [...decisions, ...tasks] });
    }
    case "fetch": {
      const id = s(a.id);
      if (TASK_ID.test(id)) {
        const t = getTask(st, id);
        if (t) return ok({ id, title: `${id} ${t.title}`, text: t.body, url: `${base}/?ref=${id}`, metadata: { ...t.meta, state: t.state } });
      }
      if (DECISION_ID.test(id)) for (const w of ["open", "closed"] as const) {
        const f = st.read(`decisions/${w}/${id}.md`);
        if (f) { const { meta, body } = parseDoc(f.text); return ok({ id, title: `${id} ${meta.question ?? ""}`, text: body, url: `${base}/?ref=${id}`, metadata: { ...meta, state: w } }); }
      }
      return bad(`${id} not found`);
    }
  }
  return bad(`unknown tool: ${name}`);
}

// ---------------------------------------------------------------- channels
// A channel is a work topic the AI opens (like a Slack channel in a company): "NSH i18n", "Omamail". Stored as
// channels/<slug>.md (name, goal, status, created); tasks carry `channels: a,b`. Read-only drill-down views of the main chat.
/** A project (a "channel" in files and code): a topic of work, its repositories, and notes every run on it is given. */
export type ChannelRow = { slug: string; name: string; goal: string; status: "active" | "archived"; created: string; repos: string[]; notes: string; due?: string };
export type ChannelItem = { id: string; kind: "task" | "decision" | "report"; title: string; state: string; updated: string; task?: string };
export const CHANNEL_SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const STALE_DAYS = 7;

/** Real calendar date in YYYY-MM-DD (rejects e.g. 2026-02-29, 2026-13-01). */
export function isDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (y < 1000) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function slugify(name: string): string {
  const ascii = name.toLowerCase().normalize("NFKD").replace(/[^\x00-\x7f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  if (ascii) return ascii === "general" ? "general-project" : ascii; // "general" is the settings and lessons of all other work
  let h = 0; for (const c of name) h = (h * 31 + c.codePointAt(0)!) >>> 0; // all CJK: a stable short id
  return `ch-${h.toString(36)}`;
}

export const taskChannels = (meta: Record<string, string>) => (meta.channels ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function parseChannel(path: string, text: string): ChannelRow | null {
  const slug = path.split("/").pop()!.replace(/\.md$/, "");
  if (!CHANNEL_SLUG.test(slug)) return null;
  const { meta, body } = parseDoc(text);
  return { slug, name: meta.name || slug, goal: (meta.goal ?? body).trim(), status: meta.status === "archived" ? "archived" : "active", created: meta.created ?? "",
    repos: (meta.repos ?? "").split(",").map((r) => r.trim()).filter(Boolean), notes: meta.goal === undefined ? "" : body.trim(), ...(meta.due && isDate(meta.due) ? { due: meta.due } : {}) };
}

export type ChannelEdit = { slug: string; create?: true; name?: string; goal?: string; notes?: string; repos?: string[]; archived?: boolean; due?: string };
/** The owner's edit of a project from the app, checked; without a slug it opens one. The problem as a string. */
export function channelEdit(b: any): ChannelEdit | string {
  const line = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : undefined);
  const name = line(b?.name, 60);
  if (!b?.slug && !name) return "slug or name required";
  const slug = b.slug ? String(b.slug) : slugify(name!);
  if (!CHANNEL_SLUG.test(slug)) return "slug required";
  if (b.due !== undefined && (typeof b.due !== "string" || (b.due !== "" && !isDate(b.due)))) return "due must be YYYY-MM-DD";
  const repos = Array.isArray(b.repos) ? b.repos.map((r: unknown) => String(r).trim().replace(/^https:\/\/github\.com\//, "").replace(/(?:\.git)?\/?$/, "")).filter((r: string) => /^[\w.~/-]{1,200}$/.test(r)).slice(0, 20) : undefined;
  return { slug, ...(b.slug ? {} : { create: true as const }), ...(name ? { name } : {}), ...(line(b.goal, 500) !== undefined ? { goal: line(b.goal, 500) } : {}),
    ...(typeof b.notes === "string" ? { notes: b.notes.trim().slice(0, 8000) } : {}), ...(repos ? { repos } : {}), ...(typeof b.archived === "boolean" ? { archived: b.archived } : {}),
    ...(b.due !== undefined ? { due: b.due } : {}) };
}

export function listChannelRows(st: ToolStore): ChannelRow[] {
  return st.list("channels/").filter((f) => /^channels\/[^/]+\.md$/.test(f.path)).map((f) => parseChannel(f.path, f.text)).filter((c): c is ChannelRow => !!c)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Every channel with its items (tasks + the cards they asked), newest first; `stale` = no activity for STALE_DAYS.
 *  `said`: when something was last written inside a channel, which counts as activity too. */
export function channelsView(st: ToolStore, nowMs = Date.now(), limit = 100, said: (slug: string) => string | undefined = () => undefined) {
  const chans = listChannelRows(st);
  const items = new Map<string, ChannelItem[]>(chans.map((c) => [c.slug, []]));
  const taskOf = new Map<string, string[]>();
  for (const t of historyLines(st)) {
    const cs = (t.channels ?? []).filter((c) => items.has(c));
    if (!cs.length) continue;
    taskOf.set(t.id, cs);
    const updated = String(t.updated ?? "");
    for (const c of cs) items.get(c)!.push({ id: t.id, kind: "task", title: t.title, state: folderOf(t.path), updated },
      ...(t.reports ?? []).map((path): ChannelItem => ({ id: path, kind: "report", title: path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, ""), state: "done", updated, task: t.id })));
  }
  for (const d of st.lines("decisions/")) for (const c of (d.task && taskOf.get(d.task)) || [])
    items.get(c)!.push({ id: d.id, kind: "decision", title: d.title, state: folderOf(d.path), updated: d.updated, task: d.task });
  const there = new Map<string, boolean>(), exists = (path: string) => { if (!there.has(path)) there.set(path, st.exists ? st.exists(path) : !!st.read(path)); return there.get(path)!; };
  return { channels: chans.map((c) => {
    const list = items.get(c.slug)!.sort((a, b) => b.updated.localeCompare(a.updated)), refs = list.filter((i) => i.kind !== "report").map((i) => i.id);
    const last = [list[0]?.updated ?? c.created, said(c.slug) ?? ""].sort().at(-1)!;
    const stale = !last || nowMs - Date.parse(last) > STALE_DAYS * 86_400_000;
    const seen = new Set<string>(), top: ChannelItem[] = [];
    for (const i of list) {
      if (top.length >= limit) break;
      if (i.kind === "report") {
        if (seen.has(i.id) || seen.size >= limit) continue; // one read each to see that it is still there: not for every report there ever was
        seen.add(i.id);
        if (!exists(i.id)) continue;
      }
      top.push(i);
    }
    return { ...c, last_activity: last, stale, count: refs.length + top.filter((i) => i.kind === "report").length, refs, items: top };
  }) };
}

/** One project's ref ids (its tasks and the decision cards they asked), without reading other channels or checking reports. */
export function channelRefs(st: ToolStore, slug: string): { slug: string; refs: string[] } | null {
  if (!CHANNEL_SLUG.test(slug)) return null;
  const f = st.read(`channels/${slug}.md`);
  if (!f || !parseChannel(f.path, f.text)) return null;
  const tasks = new Set<string>(), refs: string[] = [];
  for (const t of historyLines(st)) {
    if (!t.channels?.includes(slug)) continue;
    tasks.add(t.id);
    refs.push(t.id);
  }
  if (tasks.size) {
    for (const d of st.lines("decisions/")) if (d.task && tasks.has(d.task)) refs.push(d.id);
  }
  return { slug, refs };
}

/** A channel's digest: the main-chat messages about its tasks and cards (results, decisions, the owner's words), newest
 *  last. Task-thread chatter and the hub's own acks are execution detail, so they stay on the task page. */
export function channelDigest<E extends { ref?: string; from: string; thread?: boolean; kind?: string; channel?: string }>(events: readonly E[], refs: readonly string[], slug?: string, limit = 80): E[] {
  const want = new Set(refs);
  // what was said in the channel itself (the owner, the team's replies) plus the main chat's results and cards about its work
  return events.filter((e) => !e.thread && (e.channel ? e.channel === slug : !!e.ref && want.has(e.ref) && !/^hub/.test(e.from))).slice(-limit);
}
/** GET /api/channels/feed: the newest `limit` lines of the digest, and whether there are earlier ones to ask for. */
const FEED_MOST = 5000; // shortcut: a page grows from the newest line and ends here; page by position once a project has said more
export const feedLimit = (limit: string | null) => Math.max(1, Math.min(Number(limit) || 200, FEED_MOST));
export function channelFeed<E extends Parameters<typeof channelDigest>[0][number]>(events: readonly E[], c: { slug: string; refs?: string[] }, n: number): { events: E[]; more: boolean } {
  const all = channelDigest(events, c.refs ?? [], c.slug, Infinity);
  return { events: all.slice(-n), more: n < FEED_MOST && all.length > n };
}
