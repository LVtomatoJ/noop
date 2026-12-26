// Hub server: runs inside the primary daemon. Chat API (for the NSH client), built-in web chat (PWA), media.
// Reach it from phone / Mac over Tailscale (`tailscale serve --bg 8787` gives HTTPS on your tailnet). No cloud.
//
// API (Bearer token = [server].token in config.local.toml):
//   GET  /api/feed?since=<iso>            → { events: Event[] }        chat timeline (newest last)
//   GET  /api/stream                      → WebSocket, pushes Event JSON as it happens
//   POST /api/messages {text, reply_to?, attachments?}  → owner message: answers D-/P-/L- ids, otherwise the chat brain answers it
//   POST /api/uploads (multipart file)    → { url }   (the owner's images for a message: image/*, ≤ 10 MB)
//   GET  /api/status                      → queue, decisions, hosts, accounts
//   POST /api/slack/check                → Settings → Slack → Check: tokens, scopes and channels, asked of Slack
//   POST /api/fleet/update               → every machine updates to the latest code; the designated host redeploys the cloud
//   POST /api/media (multipart file)      → { url }   (workers upload screenshots/recordings here)
//   GET  /media/<file>                    → attachment
//   GET  /api/files/list?prefix=  · GET /api/files/read?path=  · GET /api/files/history?path=  · POST /api/files/revert
//   GET  /api/search?q=           → { messages, reports }
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ProposalItem } from "../app/hub";
import type { ServerWebSocket } from "bun";
import { Database } from "bun:sqlite";
import { type AccountInfo, type AuthMode, AUTH_FILE, accountsInfo, validMode } from "./accounts";
import { cliCommand, liveRuns, startModel } from "./runner";
import { TITLES } from "./builtin-routines";
import { type Cfg, type HostBeat, DATA, JOURNAL_DAY, L, P, _commitPush, _pull, agentActivity, hm, isAgentCli, allowedClis, hostName, hostPriority, ownerTags, TAG_GLOSSARY, locked, list, loadConfig, localTimeZone, onlineHosts, readDoc, UPDATE_REQUEST, watchCli } from "./core";
import { mediaResponse, ownerAttachments, sniffImage, uploadId, uploadProblem } from "../cloud/src/uploads";
import { timingSafeEqual } from "node:crypto";
import { EDITABLE, READABLE, SEARCHED, b64enc, editProblem, pageTitle, prefixEnd, readable, searchFiles, taskOfMsg, usedBy, validPath } from "../cloud/src/files";
import { REPORT_INDEX_BYTES, type SearchMessage, type SearchReport, type SearchResult, isSearchableEvent, isTextReport, matchLine, queryWords, reportSample, textHasAll } from "../cloud/src/search";
import { attachmentName, docTitle } from "../app/files";
import { channelDigest, channelEdit, channelFeed, channelRefs, channelsView, feedLimit, historyQuery, isNoChangeRoutine, parseTaskBody, TASK_ID, taskHistory, taskInfo, taskOrigin, taskPlan, taskProducts } from "../cloud/src/tools";
import { channels, updateChannel } from "./channels";
import { localStore } from "./brain";
import { AREA, type Brief, briefFeedback } from "./briefing";
import { acceptRule, guardRules } from "./guard";
import { nextRun, scheduleBase } from "./schedule";
import { localSkills, skillStore } from "./skills";
import { isPick } from "./autonomy";
import { IGNORE } from "./decisions";
import { level, routineOf } from "./work";
import { ensureWebClient } from "./webclient";
import { localSecretList, localSecretPut, localSecretReveal } from "./secrets";
import { checkSlack, OLD_MARK, SLACK_MANIFEST, slackOn, slackStatus } from "./slack";
import { DISCORD_PERMISSIONS, discordRules, discordStatus } from "./discord";
import type { Block } from "../app/blocks";
import { type McpServer, mcpProblem, mcpServers } from "../app/mcp-servers";

export type Event = {
  id: string; ts: string; from: string; kind: "notice" | "decision" | "menu" | "proposals" | "login" | "owner" | "system";
  text: string; ref?: string; priority?: string; client_id?: string; options?: string[]; items?: ProposalItem[]; attachments?: string[];
  /** Said inside a task's own conversation: shown on the task page, not in the main channel. */
  thread?: boolean;
  /** Said in a channel (its slug): shown in that channel only, never in the main chat. */
  channel?: string;
  /** In the owner's Briefing (src/briefing.ts): why this conclusion is worth reading. */
  brief?: Brief;
  /** What the app draws under the text (app/blocks.ts). Everything a reader needs is in `text` too. */
  blocks?: (Block | null)[];
  /** Earlier owner-answered decisions like this one, best match first (at most 3). */
  similar?: { id: string; question: string; answer: string; at: string }[];
};

export const MEDIA = join(DATA, "..", "media");
const NSH_WEB = join(import.meta.dir, "..", "app", "dist", "web", "noop"); // built NSH web client
const FEED_DIR = join(DATA, "..", "feed"); // primary-local (next to the data repo), append-only JSONL per day
/** `status`: the client asked for dashboard frames (?v=2), as the web client always does. */
type Sock = ServerWebSocket<{ status?: boolean }>;
const sockets = new Set<Sock>();
/** Owner clients that asked for status frames get the dashboard pushed, as the Cloudflare hub does; without it their
 * badge and "waiting for you" list would only change on reconnect. Change-detected, so a quiet hub sends nothing. */
const STATUS_PUSH_MS = 5_000;
let statusPushed = "";
let statusTimer: ReturnType<typeof setInterval> | null = null;
async function pushStatus(force = false) {
  const watched = () => [...sockets].filter((ws) => ws.data?.status);
  if (!watched().length) {
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
    statusPushed = "";
    return;
  }
  const skills = await localSkills();
  const s = JSON.stringify({ $status: { ...status(), skills } });
  // A client that just connected has never seen statusPushed (the last change any client saw), so its first frame
  // must be unconditional: otherwise a second phone or a test that opens right after another watcher waits forever
  // for a change that is not coming.
  if (!force && s === statusPushed) return;
  statusPushed = s;
  for (const ws of watched()) try { ws.send(s); } catch { /* the socket is going away */ }
}
type Inbound = { id: string; answer: string; source: string; /** The project the owner answered in. */ channel?: string };
/** Answers waiting for the daemon's next tick live on disk (primary-local, next to the feed): kept in memory, an answer
 * that came in just before a restart (self-update) was lost with no receipt, and its card stayed open. */
const INBOUND = join(DATA, "..", "inbound.json");
const queue = (items: Inbound[]) => items.length ? writeFileSync(INBOUND, JSON.stringify(items)) : rmSync(INBOUND, { force: true });
const enqueue = (r: Inbound) => queue([...pendingInbound(), r]);
/** A chat message goes to the chat brain (src/brain.ts), which replies and acts through noob's tools. `reply`: the task
 * whose message the owner replied to ("T-0125"), or whose page they wrote on; `answered`: the decision the owner answered
 * moments ago (the message may change that answer); `sentAt`: when the owner sent it (for latency). */
type OwnerTask = (text: string, o: { message?: string; running?: boolean; reply?: string; answered?: string; sentAt?: string; thread?: boolean; channel?: string }) => Promise<void>;
let ownerTask: OwnerTask | null = null;

const today = () => new Date().toLocaleDateString("sv-SE");

let mirror: ((e: Event) => void) | null = null; // cloud bridge: copies primary events to the Cloudflare hub
export const setMirror = (fn: (e: Event) => void) => { mirror = fn; };

export function appendEvent(e: Omit<Event, "id" | "ts"> & Partial<Pick<Event, "id" | "ts">>, opts: { mirror?: boolean } = {}): Event {
  mkdirSync(FEED_DIR, { recursive: true });
  const ev: Event = { id: crypto.randomUUID(), ts: new Date().toISOString(), ...e };
  // results and cards of work started in a channel are not tagged with it: they show in the main chat, and the
  // channel's digest picks them up through its task refs (the owner reads conclusions in the main chat, 2026-11-26)
  if (opts.mirror !== false) mirror?.(ev);
  appendFileSync(join(FEED_DIR, `${today()}.jsonl`), JSON.stringify(ev) + "\n");
  for (const ws of sockets) ws.send(JSON.stringify(ev));
  return ev;
}

export function feed(since?: string, limit = 300): Event[] {
  if (!existsSync(FEED_DIR)) return [];
  const files = readdirSync(FEED_DIR).sort().slice(-7);
  const evs = files.flatMap((f) => readFileSync(join(FEED_DIR, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Event));
  return evs.filter((e) => !since || e.ts > since).slice(-limit);
}

/** The channel's last few hours as plain lines, oldest first: what a new chat message ("不行", "这个细节记下来") refers to.
 * The message being handled (the owner's last event, `text`) is left out. */
export function recentChat(text = "", opts: { limit?: number; hours?: number; channel?: string } = {}): string[] {
  const since = new Date(Date.now() - (opts.hours ?? 6) * 3600_000).toISOString();
  const all = feed(since, 2000).filter((e) => e.kind !== "login" && e.text?.trim()), st = taskStore();
  // inside a project: what its page shows, so "this is wrong" finds the result it is about
  let evs = opts.channel ? channelDigest(all, channelRefs(st, opts.channel)?.refs ?? [], opts.channel, 200) : all.filter((e) => !e.channel).slice(-200);
  const last = evs.at(-1);
  if (last?.from === "owner" && last.text.trim() === text.trim()) evs = evs.slice(0, -1);
  // another machine sends its results to the Worker, never to this feed: the finished task has them. One the owner closed names no
  // machine: it said what it had to before. In the main chat only what they asked for, or a busy fleet hides the conversation
  const me = hostName(loadConfig());
  const far = taskHistory(st, { limit: 100, channel: opts.channel }).tasks.filter((t) => t.host && t.host !== me && (t.state === "done" || (t.state === "failed" && /^owner/.test(t.source ?? ""))) && t.finished && Date.parse(t.finished) > Date.parse(since) && t.summary && !t.quiet
    && (opts.channel || /^owner/.test(t.source ?? "")) && !all.some((e) => e.ref === t.id && e.from !== "owner" && Date.parse(e.ts) >= Date.parse(t.finished!)));
  evs = [...evs.slice(-(opts.limit ?? 12)), ...far.slice(0, 5).map((t): Event => ({ id: t.id, ts: new Date(t.finished!).toISOString(), from: `Noob@${t.host}`, kind: "system", ref: t.id, text: `${t.title}\n${t.summary}` }))].sort((x, y) => x.ts.localeCompare(y.ts));
  return evs.map((e) => {
    const who = e.from === "owner" ? "owner" : e.from;
    const t = e.text.length > 700 ? `${e.text.slice(0, 700)}…` : e.text;
    return `[${hm(e.ts)}] ${who}${e.ref ? ` (${e.ref})` : ""}: ${t.replace(/\n+/g, " ⏎ ")}`;
  });
}


/** Replies the daemon should process (same shape as Slack/Discord replies), oldest first; they stay queued until
 * `ackInbound(n)` drops the first n once handled, so a restart in between hands them to the next daemon. */
export function pendingInbound(): Inbound[] {
  try { return JSON.parse(readFileSync(INBOUND, "utf8")); } catch { return []; }
}
export const ackInbound = (n: number) => queue(pendingInbound().slice(n));
/** A decision answer from the chat brain: an open card is answered; one answered minutes ago is amended. */
export function answerFromChat(id: string, answer: string, amend: boolean, channel?: string) {
  enqueue({ id, answer, source: amend ? "chat-amend" : "chat", ...(channel ? { channel } : {}) });
  if (!amend) lastAnswer = { id, at: Date.now() };
}

/** Store a local file as media; returns a server-relative URL. */
export function storeMedia(path: string): string {
  mkdirSync(MEDIA, { recursive: true });
  const name = `${Date.now()}-${basename(path).replace(/[^\w.\-]/g, "_")}`;
  writeFileSync(join(MEDIA, name), readFileSync(path));
  return `/media/${name}`;
}

/** Workers (not primary) upload media to the primary server. */
export async function uploadMedia(path: string, cfg: Cfg): Promise<string | null> {
  const url = cfg.server?.url;
  if (!url) return null;
  const fd = new FormData();
  fd.append("file", Bun.file(path), basename(path));
  try {
    const r = await fetch(`${url.replace(/\/$/, "")}/api/media`, { method: "POST", body: fd, headers: { Authorization: `Bearer ${cfg.server?.token}` } });
    if (!r.ok) { console.error(`uploadMedia ${url}: HTTP ${r.status}`); return null; }
    return ((await r.json()) as any).url;
  } catch (e) {
    console.error(`uploadMedia ${url}: ${e}`);
    return null;
  }
}

/** Workers forward events to the primary so the chat timeline is complete. */
export async function forwardEvent(e: Omit<Event, "id" | "ts">, cfg: Cfg) {
  const url = cfg.server?.url;
  if (!url) return false;
  try {
    const r = await fetch(`${url.replace(/\/$/, "")}/api/events`, {
      method: "POST", body: JSON.stringify(e), headers: { Authorization: `Bearer ${cfg.server?.token}`, "Content-Type": "application/json" },
    });
    if (!r.ok) { console.error(`forwardEvent ${url}: HTTP ${r.status}`); return false; }
    return true;
  } catch (e) {
    console.error(`forwardEvent ${url}: ${e}`);
    return false;
  }
}

/** The last journal lines of each task, for its timeline: every line under each T- id it names.
 *  Cached by the last two journal files' (mtime, size) when settled (>2s old) so status() every 3s skips re-reading them. */
let journalCache: { key: string; map: Map<string, string[]> } | null = null;
function journalLines(): Map<string, string[]> {
  const dir = P("journal");
  if (!existsSync(dir)) return new Map();
  const files = readdirSync(dir).filter((f) => JOURNAL_DAY.test(f)).sort().slice(-2);
  const nowMs = Date.now();
  let cacheable = true;
  const parts: string[] = [dir];
  for (const f of files) {
    try {
      const st = statSync(`${dir}/${f}`);
      if (nowMs - st.mtimeMs < 2000) cacheable = false;
      parts.push(`${f}:${st.mtimeMs}:${st.size}`);
    } catch { cacheable = false; }
  }
  const key = parts.join("|");
  if (cacheable && journalCache?.key === key) return journalCache.map;
  const by = new Map<string, string[]>();
  for (const f of files) for (const raw of readFileSync(`${dir}/${f}`, "utf8").split("\n")) {
    if (!raw.startsWith("- ")) continue;
    const l = `${f.slice(0, 10)} ${raw.slice(2)}`;
    for (const id of new Set(l.split(" "))) if (id.startsWith("T-")) {
      let arr = by.get(id);
      if (!arr) by.set(id, arr = []);
      arr.push(l);
    }
  }
  journalCache = cacheable ? { key, map: by } : null;
  return by;
}

/** Parsed task files by path, re-read only when the file changes. The cloud bridge builds status() every few seconds on
 *  the primary: re-reading thousands of finished tasks each time took longer than the gap between two calls and starved
 *  the daemon tick that shares this thread. */
const parsedTasks = new Map<string, { m: number; s: number; meta: Record<string, string>; request: string; runs: ReturnType<typeof parseTaskBody>["runs"]; noChange: boolean }>();
function parsedTask(path: string) {
  const { mtimeMs: m, size: s } = statSync(path);
  const hit = parsedTasks.get(path);
  if (hit && hit.m === m && hit.s === s) return hit;
  const { meta, body } = readDoc(path);
  const parsed = parseTaskBody(meta.title, body);
  const t = { m, s, meta, ...parsed, noChange: isNoChangeRoutine(meta.source, parsed.runs.at(-1)?.summary ?? "") };
  parsedTasks.set(path, t);
  return t;
}

/** Journal lines' leading marks → a step kind the app draws with its own icon. */
const STEP_KINDS: [string[], string][] = [
  [["💬"], "chat"], [["▶"], "start"], [["✅", "✔"], "done"], [["❌", "💥"], "fail"], [["⏸", "📨"], "decision"],
  [["↻", "♻️", "🔁", "↩️"], "retry"], [["↳"], "followup"], [["🧩"], "delegated"], [["⚖️", "👤"], "judge"], [["✏️"], "edit"],
];

function taskState(folder: string, m: Record<string, string>): { state: string; needs?: string } {
  let state = folder;
  if (state === "waiting" && m.after_run) state = "inbox";
  if (state === "waiting" && (m.wake_at || m.wait_kind)) state = "parked"; // waiting on something slow (CI, a release), not on sub-tasks
  // queued, but no online machine can run it (a task that needs Windows while none is up): it waits for one, not for a turn
  const needs = state === "inbox" && m.parked && m.requires ? String(m.requires) : undefined;
  if (needs) state = "nohost";
  return { state, needs };
}

/** What the app shows for a task: its request, state, timeline and results. */
export function taskView(path: string, folder: string, log = new Map<string, string[]>()) {
  const { meta: m, request, runs } = parsedTask(path);
  const steps = (log.get(m.id) ?? []).slice(-12)
    .map((l) => {
      const x = l.match(/^(\S+) (\d\d:\d\d) `([^`]+)` (.*)$/);
      if (!x) return { text: l };
      const raw = x[4].trim();
      const lead = raw.match(/^[^\p{L}\p{N}\[(`]+/u)?.[0]?.trim() ?? "";
      const kind = STEP_KINDS.find(([marks]) => marks.some((m) => lead.startsWith(m)))?.[1] ?? "note";
      const text = raw.slice(lead.length).replace(new RegExp(`^${m.id}\\b[:：]?\\s*`), "").trim();
      return { day: x[1], time: x[2], host: x[3], kind, text };
    });
  const { state, needs } = taskState(folder, m);
  return { id: m.id, title: m.title, agent: m.agent, host: m.claimed_by, state, needs, waiting_on: m.waiting_on, wake_at: m.wake_at, started: m.started, created: m.created, cli: m.cli_used, model: m.model,
    plan: state === "failed" || state === "blocked" ? taskPlan(m) : undefined,
    finished: m.finished, updated: m.finished ?? m.started ?? m.created, attempt: m.attempt, decision: m.decision, ...taskOrigin(m, state, runs.at(-1)?.summary), ...taskProducts(m), request, runs, steps };
}

type TaskView = ReturnType<typeof taskView>;
type FinishedSummary = { id: string; title?: string; host?: string; state: string; finished?: string; updated: string; runs: ReturnType<typeof parseTaskBody>["runs"] };

const taskStore = () => localStore({ acts: {}, status: () => ({}), feed: () => [] });

/** Per host: what it runs now, what it finished lately, and (for this machine) its AI accounts. */
/** The fleet's primary: the one [fleet] primary names, else this machine (only the primary serves the API). */
const primaryHost = (cfg: Cfg | null) => String(cfg?.fleet?.primary ?? "") || (cfg ? hostName(cfg) : "");

function beats() { try { return onlineHosts(loadConfig()); } catch { return []; } }
function activeProgress(t: { id: string; host?: string; started?: string }, hosts: HostBeat[]) {
  const a = agentActivity.get(t.id) ?? hosts.find((h) => h.host === t.host)?.activity?.[t.id];
  if (!a || (t.started && Date.parse(a.at) < Date.parse(t.started))) return {}; // heartbeat from a previous run
  const { findings, ...activity } = a;
  return { activity, findings };
}

function hostViews(active: (TaskView & ReturnType<typeof activeProgress>)[], finished: FinishedSummary[], cfg: Cfg | null, hosts: HostBeat[]) {
  const me = cfg ? hostName(cfg) : "";
  const primary = primaryHost(cfg);
  const ran = (t: FinishedSummary, h: string) => t.host === h || t.runs.some((r) => r.host === h);
  return hosts.map(({ activity: _, ...h }) => {
    const recent: { id: string; title?: string; state: string; finished: string }[] = [];
    for (const t of finished) {
      if (!ran(t, h.host)) continue;
      recent.push({ id: t.id, title: t.title, state: t.state, finished: t.finished ?? t.updated });
      if (recent.length >= 8) break;
    }
    return {
      ...h,
      primary: h.host === primary,
      os: h.caps.find((c) => c.startsWith("os:"))?.slice(3),
      arch: h.caps.find((c) => c.startsWith("arch:"))?.slice(5),
      clis: h.caps.filter((c) => c.startsWith("cli:")).map((c) => c.slice(4)),
      // every machine reports its own accounts in its heartbeat; this machine's are read live
      accounts: (() => { try {
        const list = (cfg && h.host === me ? accountsInfo(cfg) : (h.accounts ?? [])) as AccountInfo[];
        return cfg ? list.map((a) => ({ ...a, model: startModel(a.cli, cliCommand(a.cli, cfg!)) })) : list;
      } catch { return undefined; } })(),
      running: active.filter((t) => t.host === h.host).map((t) => ({ id: t.id, title: t.title, agent: t.agent, started: t.started, activity: t.activity })),
      recent,
    };
  });
}

export function status() {
  const log = journalLines();
  const folders = ["proposed", "inbox", "active", "waiting", "blocked", "failed", "done"] as const;
  const filesBy = Object.fromEntries(folders.map((f) => [f, list(P("tasks", f), /^T-.*\.md$/)])) as Record<(typeof folders)[number], string[]>;
  // a running task carries its agent's latest sign of life (from the heartbeat of the machine running it)
  let cfg: Cfg | null = null;
  try { cfg = loadConfig(); } catch {}
  const hosts = (() => { try { return onlineHosts(cfg ?? {}); } catch { return []; } })();
  const active = filesBy.active.map((p) => taskView(p, "active", log))
    .map((t) => ({ ...t, ...activeProgress(t, hosts) }));
  const activeIds = new Set(active.map((a) => a.id));
  const livePaths = new Set<string>(filesBy.active);
  type LightTask = FinishedSummary & { path: string; folder: string; source?: string; quiet?: boolean };
  const others: LightTask[] = [];
  for (const f of ["done", "failed", "blocked", "waiting", "inbox"] as const) {
    for (const p of filesBy[f]) {
      livePaths.add(p);
      const { meta: m, runs, noChange } = parsedTask(p);
      const { state } = taskState(f, m);
      others.push({
        path: p, folder: f, id: m.id, title: m.title, host: m.claimed_by, state, source: m.source,
        finished: m.finished, updated: m.finished ?? m.started ?? m.created ?? "",
        quiet: (state === "done" && noChange) || undefined, runs,
      });
    }
  }
  if (parsedTasks.size > livePaths.size + 64) {
    for (const k of parsedTasks.keys()) if (!livePaths.has(k)) parsedTasks.delete(k);
  }
  others.sort((a, b) => b.updated.localeCompare(a.updated));
  const good = new Map<string, string>(); // automation → when it last went well: a failure before that is over
  for (const t of others) { const a = routineOf(t.source); if (a && t.state === "done" && !good.has(a)) good.set(a, t.updated); }
  const rest = others.filter((t) => !activeIds.has(t.id));
  const open = rest.filter((t) => ["inbox", "nohost", "waiting", "parked", "blocked"].includes(t.state));
  const openSet = new Set(open);
  const ended = rest.filter((t) => !openSet.has(t) && !t.quiet && !(t.state === "failed" && t.updated < (good.get(routineOf(t.source)) ?? "")));
  const cutoff3d = Date.now() - 3 * 86_400_000;
  const failed = ended.slice(20).filter((t) => t.state === "failed" && Date.parse(t.updated) > cutoff3d)
    .slice(0, 50); // shortcut: the newest 50, the Worker keeps the status in one row of at most 2 MB; count them instead if a storm must show whole
  const recent = [...open, ...ended.slice(0, 20), ...failed]
    .sort((a, b) => b.updated.localeCompare(a.updated))
    .map((t) => taskView(t.path, t.folder, log));
  return {
    tasks: Object.fromEntries(folders.map((f) => [f, filesBy[f].length])),
    active,
    // every open task (queued, waiting on sub-tasks or something slow, blocked), the newest finished ones that did something and
    // what failed in the last three days (the app's Problems, app/workbench.ts), unless its automation went well since; a task copied in two folders mid-sync shows once, as running
    recent,
    decisions: list(P("decisions", "open")).map((p) => { const m = readDoc(p).meta; return { id: m.id, kind: m.kind ?? "decision", question: m.question, held: !!m.held, task: m.task }; }),
    channels_revision: JSON.stringify(channels()),
    hosts: hostViews(active, others.filter((t) => t.state === "done" || t.state === "failed"), cfg, hosts),
    /** The owner's latest "update every machine" (each host reports its progress on it in `hosts[].update`). */
    update: (() => { try { return { at: String(JSON.parse(readFileSync(UPDATE_REQUEST(), "utf8")).at ?? "") }; } catch { return undefined; } })(),
  };
}

// ---------------------------------------------------------------- settings (UI-adjustable, shared via data repo)
const SETTABLE = ["clis", "router", "autonomy", "routines", "host", "idle", "judge", "resources", "notify_prefs", "commands", "media_days", "mcp_servers", "fleet", "slack", "discord", "claude_accounts"]; // claude_accounts: { <account>: { label, priority, enabled } }; whitelisted (fleet: only host_priority and host_tags; slack: only its rules, never a token) top-level keys

/** An automation's name in the fleet's language: the owner's own, else what the shipped ones are called. */
export const routineTitle = (r: any): string => String(r.desc || L(TITLES[r.name]?.en ?? "", TITLES[r.name]?.zh ?? "")).trim();

/** The Slack rules the app may set: tokens are shared keys (Settings → Slack), never settings that sync. `full` fills
 *  in the defaults for the view. */
function slackRules(v: any, full = false) {
  const o: Record<string, unknown> = {};
  if (full) o.enabled = slackOn(v);
  else if (typeof v?.enabled === "boolean") o.enabled = v.enabled;
  if (Array.isArray(v?.channels)) o.channels = v.channels.map(String).filter((c: string) => /^[A-Z0-9]{6,15}$/.test(c)).slice(0, 50);
  else if (full) o.channels = [];
  if (Number.isFinite(Number(v?.daily_limit)) && v?.daily_limit !== undefined) o.daily_limit = Math.max(0, Math.min(50, Math.round(Number(v.daily_limit))));
  else if (full) o.daily_limit = 10;
  // empty = Noob's own signature (src/slack.ts `signature`); the old default mark reads as empty
  if (typeof v?.signature === "string") o.signature = v.signature === OLD_MARK ? "" : v.signature.slice(0, 120);
  else if (full) o.signature = "";
  if (v?.cli !== undefined) o.cli = watchCli(v.cli);
  return o;
}

export function settingsView() {
  const cfg = loadConfig();
  let last: Record<string, string> = {};
  try { last = JSON.parse(readFileSync(P("logs", "routine-state.json"), "utf8")); } catch {}
  const saved = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const own = (table: any, area: string) => table?.areas?.[area] ?? null;
  return {
    current: saved,
    effective: {
      tz: localTimeZone(),
      agents: [], // apps from before skills list the fleet's roles from here
      autonomy: cfg.autonomy?.level ?? "onboarding",
      /** The CLIs of work nobody set a list for, in order. */
      clis: allowedClis({}, cfg),
      // `clis` and `autonomy` are what applies; `*_own` is what the owner set for this automation, null when it follows the default
      routines: (cfg.routine ?? []).map((r: any) => {
        const meta = { source: `routine:${r.name}`, channels: r.project ? String(r.project) : "" };
        return {
          name: r.name, desc: routineTitle(r) || String(r.prompt ?? "").split(/(?<=[.。])\s/)[0].slice(0, 120).trim() || undefined,
          titles: r.desc ? undefined : TITLES[r.name], // the app has a language of its own
          every: r.every, enabled: r.enabled !== false, builtin: !!r.builtin, custom: !!r.custom, readonly: !!r.readonly,
          prompt: r.prompt, project: r.project, requires: r.requires, only_if: r.only_if, on_change: !!r.signal, each: (r.scheduler ?? (r.kind === "learn" ? "each" : "")) === "each", task: !r.kind || r.kind === "learn",
          last: last[r.name], next: r.enabled === false ? undefined : nextRun(r.every, scheduleBase(last[r.name], r.created)),
          clis: r.cli ? [r.cli] : allowedClis(meta, cfg), clis_own: own(cfg.clis, r.name), autonomy: level(cfg, meta), autonomy_own: own(cfg.autonomy, r.name),
        };
      }),
      max_parallel: cfg.host?.max_parallel ?? null,
      media_days: mediaDays(cfg),
      slack: { ...slackStatus(), rules: slackRules(cfg.slack ?? {}, true), manifest: SLACK_MANIFEST },
      discord: { ...discordStatus(), rules: discordRules(cfg.discord ?? {}, true), permissions: DISCORD_PERMISSIONS },
      hosts: knownHosts().map((host) => ({ host, priority: hostPriority(cfg, host), primary: host === primaryHost(cfg), tags: ownerTags(cfg, host), caps: beatCaps(host) })),
      tag_glossary: TAG_GLOSSARY,
    },
    options: {
      clis: [["claude"], ["codex", "claude"], ["claude", "codex"], ["codex"], ["agy", "claude"], ["claude", "agy"], ["agy"], ["claude", "codex", "agy"]],
      autonomy: ["onboarding", "assisted", "autonomous"],
    },
  };
}

let settingsHook: ((summary: string) => Promise<void>) | null = null;
export const onSettingsSaved = (fn: (summary: string) => Promise<void>) => { settingsHook = fn; };

/** The caps a machine last reported in its heartbeat (detected and owner tags included). */
const beatCaps = (host: string): string[] => { try { return JSON.parse(readFileSync(P("fleet", "hosts", `${host}.json`), "utf8")).caps ?? []; } catch { return []; } };
/** Every machine that has ever sent a heartbeat (fleet/hosts/<host>.json), online or not. */
const knownHosts = () => (existsSync(P("fleet", "hosts")) ? readdirSync(P("fleet", "hosts")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort() : []);

/** Only a short label, a bounded integer priority and an on/off switch per account name; null clears that field (or the whole entry). */
export function accountPrefsPatch(v: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [n, p] of Object.entries(v && typeof v === "object" && !Array.isArray(v) ? v : {})) {
    if (!/^[a-z0-9_.-]{1,40}$/.test(n)) continue;
    const e: Record<string, unknown> = {};
    const x = (p ?? {}) as Record<string, unknown>;
    if (typeof x.label === "string") e.label = x.label.trim().slice(0, 40);
    if (x.priority === null) e.priority = 0;
    else if (x.priority !== undefined && Number.isFinite(Number(x.priority))) e.priority = Math.max(-99, Math.min(99, Math.round(Number(x.priority))));
    if (typeof x.enabled === "boolean") e.enabled = x.enabled;
    out[n] = e;
  }
  return out;
}

/** A card answer commits its settings together with the card. A direct save calls the hook below. */
export function writeSettings(patch: Record<string, unknown>) {
  guardRules(); // the owner's change must not carry an agent's along
  const cur = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const deep = (a: any, b: any): any => {
    const o = { ...a };
    for (const [k, v] of Object.entries(b ?? {})) o[k] = v && typeof v === "object" && !Array.isArray(v) ? deep(o[k] ?? {}, v) : v;
    return o;
  };
  const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => SETTABLE.includes(k)));
  if ("fleet" in clean) {
    // only the machine priority and tags are set from the app; other [fleet] keys (primary, …) stay in config.toml
    const table = (clean.fleet as any)?.host_priority, tagTable = (clean.fleet as any)?.host_tags;
    const prio: Record<string, number> = {}, tags: Record<string, string[]> = {};
    for (const [h, v] of Object.entries(table && typeof table === "object" ? table : {})) if (/^[\w.-]+$/.test(h) && Number.isFinite(Number(v))) prio[h] = Math.max(-99, Math.min(99, Math.round(Number(v))));
    // a tag list replaces that machine's list; host:/os:/arch:/cli: are facts, not tags
    for (const [h, v] of Object.entries(tagTable && typeof tagTable === "object" ? tagTable : {})) if (/^[\w.-]+$/.test(h)) tags[h] = ownerTags({ fleet: { host_tags: { [h]: v } } }, h).filter((t) => !/^-?(host|os|arch|cli):/.test(t)).slice(0, 20);
    const fleet: Record<string, unknown> = {};
    if (Object.keys(prio).length) fleet.host_priority = prio;
    if (Object.keys(tags).length) fleet.host_tags = tags;
    if (Object.keys(fleet).length) clean.fleet = fleet; else delete clean.fleet;
  }
  if ("slack" in clean) clean.slack = slackRules(clean.slack);
  if ("discord" in clean) clean.discord = discordRules(clean.discord); // rules only; the bot token is a shared key
  if ("claude_accounts" in clean) clean.claude_accounts = accountPrefsPatch(clean.claude_accounts);
  if ("mcp_servers" in clean) {
    // the whole list replaces the saved one. The app checks each entry first; here an entry that still fails
    // (a literal secret above all: the data repo syncs through the cloud) is left out rather than failing the save,
    // which arrives through the cloud inbox and would otherwise be retried forever.
    const list: McpServer[] = [];
    for (const s of mcpServers(clean.mcp_servers)) if (!mcpProblem(s, list)) list.push(s);
    clean.mcp_servers = list;
  }
  const next = deep(cur, clean);
  if (clean.routines) {
    const known = new Set(loadConfig().routine.map((r: any) => r.name));
    for (const name of Object.keys(clean.routines)) {
      const r = next.routines[name];
      if (r?.every && r.prompt && !r.removed && !known.has(name)) r.created = new Date().toISOString();
    }
  }
  writeFileSync(P("settings.json"), JSON.stringify(next, null, 2) + "\n");
  acceptRule("settings.json");
  return clean;
}

export async function saveSettings(patch: Record<string, unknown>) {
  const clean = writeSettings(patch);
  await settingsHook?.(JSON.stringify(clean));
  return settingsView();
}

const ID = /^\s*([DLP]-[A-Z]?\d{4,})\b[\s:：,，\-]*([\s\S]*)$/;

/** Owner said something (local chat or via the cloud inbox): answer an open D-/P-/L- item, or hand it to lead. */
let lastAnswer: { id: string; at: number } | null = null;
let cancelHook: ((tid: string, done?: boolean) => Promise<string>) | null = null;
export const setCancelTask = (fn: (tid: string, done?: boolean) => Promise<string>) => { cancelHook = fn; };
/** The owner cancels a task (queued, waiting, blocked, proposed or running). */
/** done: the owner finished it himself (merged by hand, …): it ends as done, not cancelled. */
export const cancelTask = async (tid: string, done = false) => (cancelHook ? cancelHook(tid, done) : "not available");
let retryHook: ((tid: string, cli?: string) => Promise<"ok" | "not failed">) | null = null;
export const setRetryTask = (fn: (tid: string, cli?: string) => Promise<"ok" | "not failed">) => { retryHook = fn; };
/** The owner retries a failed task, optionally pinned to one runner for that run only. */
export const retryTask = async (tid: string, cli?: string): Promise<"ok" | "not failed" | "not available"> => (retryHook ? retryHook(tid, cli) : "not available");
let restoreHook: ((tid: string) => Promise<{ ok: true; state: string } | { error: string }>) | null = null;
export const setRestoreTask = (fn: (tid: string) => Promise<{ ok: true; state: string } | { error: string }>) => { restoreHook = fn; };
/** The owner undoes a cancel: puts a cancelled task back to its prior state (or the queue). */
export const restoreTask = async (tid: string): Promise<{ ok: true; state: string } | { error: string }> => (restoreHook ? restoreHook(tid) : { error: "not available" });
let opHook: ((op: any) => Promise<unknown>) | null = null;
export const setApplyOp = (fn: (op: any) => Promise<unknown>) => { opHook = fn; };
/** A write the cloud MCP server handed over (create/amend/cancel a task, remember, …): performed here, where the data lives. */
export const applyOp = async (op: any) => (opHook ? opHook(op) : null);
let updateHook: (() => Promise<number>) | null = null;
export const setUpdateFleet = (fn: () => Promise<number>) => { updateHook = fn; };
type RunRoutine = (name: string) => Promise<{ id: string; queued: boolean } | string>;
let routineHook: RunRoutine | null = null;
export const setRunRoutine = (fn: RunRoutine) => { routineHook = fn; };
/** The owner runs an automation now (Automations → Run now): the new task's id, or why there is none, told in the chat. */
export async function runRoutineNow(name: string): Promise<{ id?: string; queued?: boolean; error?: string }> {
  const r = routineHook ? await routineHook(name) : "not available";
  if (typeof r !== "string") return r;
  appendEvent({ from: "hub", kind: "system", text: L(`Automation ${name} was not started: ${r}`, `自动化 ${name} 没有启动：${r}`) });
  return { error: r };
}
/** The owner asks every machine to update to the latest code (the designated cloud host also redeploys the Worker and the web app). */
export async function updateFleet(): Promise<string> {
  if (!updateHook) return "not available";
  const n = await updateHook();
  appendEvent({ from: "hub", kind: "system", text: L(`Told ${n} machine(s) to update to the latest code: idle ones update now, busy ones restart after their tasks finish; the designated cloud host also redeploys.`, `已通知 ${n} 台机器更新到最新代码：空闲的马上更新，有任务在跑的等跑完再重启；指定的云端发布机器同时重新发布线上。`) });
  return "ok";
}
/** The owner pins how a machine signs in to a CLI (machine page): written to fleet/auth.json, which every machine
 *  reads before picking an account, so the switch reaches it with its next pull. */
export async function setHostAuth(host: unknown, cli: unknown, mode: unknown): Promise<string> {
  if (typeof host !== "string" || !/^[\w.-]{1,64}$/.test(host)) return "host required";
  if (!isAgentCli(cli)) return "cli must be claude, codex or agy";
  if (!validMode(mode)) return "mode must be auto, oauth, api or an account name";
  await locked(async () => {
    await _pull().catch(() => {});
    let all: Record<string, Record<string, string>> = {};
    try { all = JSON.parse(readFileSync(AUTH_FILE(), "utf8")) ?? {}; } catch {}
    all[host] = { ...(all[host] ?? {}), [cli]: mode as string };
    if (mode === "auto") delete all[host][cli];
    if (!Object.keys(all[host]).length) delete all[host];
    mkdirSync(dirname(AUTH_FILE()), { recursive: true });
    writeFileSync(AUTH_FILE(), JSON.stringify(all, null, 2));
    await _commitPush(`fleet: ${host} ${cli} signs in with ${mode}`, { force: true });
  });
  return "ok";
}
const AMEND_MS = 5 * 60_000;

// ---------------------------------------------------------------- the owner's images (attachments of a chat message)
// Downloaded next to the data repo (not into it: the repo syncs through git / the Worker's files API, which is no place
// for screenshots), one directory per message, and named by absolute path in the task so Claude / Codex can open them.
export const ATTACH_DIR = join(DATA, "..", "attachments");
export type FetchAttachment = (path: string) => Promise<Uint8Array | null>;
/** The local server's own media ("/media/<file>" in MEDIA). */
export const localMedia: FetchAttachment = async (p) => {
  const f = join(MEDIA, basename(p));
  return existsSync(f) && statSync(f).isFile() ? new Uint8Array(readFileSync(f)) : null;
};

/** How long images and other media are kept: one of MEDIA_DAYS (settings `media_days`), 7 by default. */
export const MEDIA_DAYS = [7, 14, 30, 90];
export const mediaDays = (cfg: Cfg) => (MEDIA_DAYS.includes(Number(cfg.media_days)) ? Number(cfg.media_days) : 7);

/** Delete media and downloaded attachments older than `days` (by modification time); returns how many entries went. */
export function pruneMedia(days: number, dirs = [MEDIA, ATTACH_DIR], now = Date.now()): number {
  const cutoff = now - days * 86_400_000;
  let n = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const f = join(dir, name);
      try { if (statSync(f).mtimeMs < cutoff) { rmSync(f, { recursive: true, force: true }); n++; } } catch {}
    }
  }
  return n;
}

/** Download a message's attachments into ATTACH_DIR/<key>/; returns the absolute paths saved (failures are skipped). */
export async function saveAttachments(key: string, paths: string[], fetchOne: FetchAttachment = localMedia, root = ATTACH_DIR): Promise<string[]> {
  const dir = join(root, key.replace(/[^\w.\-]/g, "_"));
  const out: string[] = [];
  for (const p of paths) {
    const bytes = await fetchOne(p).catch(() => null);
    if (!bytes) { console.error(`attachment ${p}: download failed`); continue; }
    mkdirSync(dir, { recursive: true });
    const f = join(dir, basename(p).replace(/[^\w.\-]/g, "_") || `image-${out.length + 1}`);
    writeFileSync(f, bytes);
    out.push(f);
  }
  return out;
}

/** The owner's text with the saved images listed for the agent (a message of images only gets a placeholder text). */
export function withAttachments(text: string, files: string[], missing = 0): string {
  if (!files.length && !missing) return text;
  const lines = files.map((f) => `- ${f}`);
  if (missing) lines.push(`- (${missing} more image(s) could not be downloaded)`);
  // pasted long text (.md/.txt) goes inline: the chat brain may have no file access on this host, and the text is the message
  const pasted = files.filter((f) => /\.(md|txt)$/i.test(f)).map((f) => {
    let body = "";
    try { body = readFileSync(f, "utf8"); } catch { return ""; }
    if (body.length > PASTED_MAX) body = `${body.slice(0, PASTED_MAX)}\n…(truncated, full text in ${f})`;
    return `\n\n--- pasted text (${basename(f)}) ---\n${body.trim()}\n--- end of pasted text ---`;
  }).join("");
  return `${text.trim() || (pasted ? "(the owner pasted a long text, below)" : "(see the attached images)")}${pasted}\n\nAttached images from the owner (absolute paths on the primary host; open them to see; a .md is a long text the owner pasted, already included above):\n${lines.join("\n")}`;
}
const PASTED_MAX = 60_000;

export async function handleOwnerMessage(
  text: string, reply_to?: string, noAmend = false,
  att: { paths?: string[]; key?: string; fetch?: FetchAttachment; sentAt?: string; thread?: boolean; channel?: string } = {},
) {
  const replyTask = reply_to && TASK_ID.test(reply_to) ? reply_to : undefined;
  const running = !!replyTask && existsSync(P("tasks", "active", `${replyTask}.md`));
  if (att.paths?.length) {
    const files = await saveAttachments(att.key ?? crypto.randomUUID(), att.paths, att.fetch);
    text = withAttachments(text, files, att.paths.length - files.length);
  }
  // A message addressed to a task can quote a card id. Never parse that as a card answer.
  const m = replyTask ? null : text.match(ID);
  const id = m?.[1] ?? (reply_to && /^[DLP]-[A-Z]?\d{4,}$/.test(reply_to) ? reply_to : null);
  const answer = (m ? m[2] : text).trim();
  // a card with items takes their numbers, all or none; words ("just the docs one", "1 no 2 yes") go to the brain, which sees the items
  const words = !!ownerTask && !!id && (id.startsWith("P-") ? !/^(all|none)\b|^[\d\s,，]+$/i.test(answer) : openMenu(id) && answer !== IGNORE && !isPick(answer));
  if (id && !words && !wordsToAnsweredCard(id, answer)) {
    enqueue({ id, answer, source: "chat", ...(att.channel ? { channel: att.channel } : {}) });
    if (id.startsWith("D-")) lastAnswer = { id, at: Date.now() };
  } else if (ownerTask && id?.startsWith("D-") && !words) {
    // words to a card that is already answered (a reply on an old card, or "D-0001 <sentence>"): not an answer, a new
    // message about that card's work. As an answer it was dropped ("already answered"), and the owner's request with it.
    await ownerTask(answer, { reply: id, sentAt: att.sentAt, ...(att.channel ? { channel: att.channel } : {}), ...(att.key ? { message: att.key } : {}) });
  } else if (ownerTask) {
    // everything else goes to the chat brain: it answers, looks things up, and creates or adjusts work through the tools
    const answered = !words && !noAmend && !replyTask && lastAnswer && Date.now() - lastAnswer.at < AMEND_MS ? lastAnswer.id : undefined;
    await ownerTask(words ? `${id} ${answer}` : text, { message: att.key, running, reply: replyTask, answered, sentAt: att.sentAt, thread: !!(att.thread && replyTask), ...(att.channel ? { channel: att.channel } : {}) });
  }
}

/** An open D- card whose items are picked by number. */
function openMenu(id: string) {
  const card = P("decisions", "open", `${id}.md`);
  return id.startsWith("D-") && existsSync(card) && !!readDoc(card).meta.proposals;
}

/** The card was answered already and `text` is more than that answer again (a bare letter, the same words, 忽略):
 *  the owner is saying something new, which must reach the brain instead of being ignored as a duplicate answer. */
export function wordsToAnsweredCard(id: string, text: string): boolean {
  if (!id.startsWith("D-") || existsSync(P("decisions", "open", `${id}.md`))) return false;
  const closed = P("decisions", "closed", `${id}.md`);
  if (!existsSync(closed)) return false; // unknown here (not synced yet): the tick decides
  const t = text.trim(), was = String(readDoc(closed).meta.answer ?? "").trim();
  return !!t && !/^[A-Za-z]$/.test(t) && t !== "忽略" && t.toLowerCase() !== was.toLowerCase();
}

export const setOwnerTask = (fn: OwnerTask) => { ownerTask = fn; };

// ---------------------------------------------------------------- local search & file history (mirrors the Worker's /api/search and /api/files/*)
const LOCAL_HISTORY_KEEP = 30;
const historyDbPath = (root = DATA) => join(root, "..", "file-history.sqlite");
const sha256 = (b: Uint8Array | null) => (b ? new Bun.CryptoHasher("sha256").update(b).digest("hex") : "");
const hostOrLocal = () => { try { return hostName(loadConfig()); } catch { return "local"; } };

function readHead(abs: string, max: number): Uint8Array | null {
  let fd = -1;
  try {
    fd = openSync(abs, "r");
    const buf = Buffer.allocUnsafe(max);
    const n = readSync(fd, buf, 0, max, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } catch { return null; } finally { if (fd >= 0) try { closeSync(fd); } catch {} }
}

function withHistoryDb<T>(root: string, create: boolean, fn: (db: Database) => T): T | undefined {
  const file = historyDbPath(root);
  if (!create && !existsSync(file)) return undefined;
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create });
  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, version INTEGER NOT NULL,
        hash TEXT NOT NULL, content BLOB, ts TEXT NOT NULL, by TEXT NOT NULL, msg TEXT NOT NULL, task TEXT);
      CREATE INDEX IF NOT EXISTS history_path ON history (path, seq);`);
    return fn(db);
  } finally { db.close(); }
}

function recordRow(db: Database, path: string, content: Uint8Array | null, by: string, msg: string, ts: string, task?: string): { seq: number; version: number } {
  const hash = sha256(content), del = content == null ? 1 : 0;
  const last = db.query("SELECT seq, version, hash, content IS NULL AS deleted FROM history WHERE path = ? ORDER BY seq DESC LIMIT 1").get(path) as { seq: number; version: number; hash: string; deleted: number } | null;
  if (last && last.hash === hash && last.deleted === del) return { seq: last.seq, version: last.version };
  const version = (last?.version ?? 0) + 1;
  const tid = by === "owner" ? null : (task || taskOfMsg(msg) || null);
  const row = db.query("INSERT INTO history (path, version, hash, content, ts, by, msg, task) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq")
    .get(path, version, hash, content, ts, by, msg.slice(0, 500), tid) as { seq: number };
  db.query("DELETE FROM history WHERE path = ? AND seq NOT IN (SELECT seq FROM history WHERE path = ? ORDER BY seq DESC LIMIT ?)").run(path, path, LOCAL_HISTORY_KEEP);
  return { seq: row.seq, version };
}

/** Record one readable page's version in the machine-local history store (no-op if unchanged). */
export function recordLocalHistory(path: string, content: Uint8Array | null, by: string, msg: string, root = DATA, ts = new Date().toISOString(), task?: string) {
  if (!validPath(path) || !readable(path)) return null;
  return withHistoryDb(root, true, (db) => recordRow(db, path, content, by, msg, ts, task)) ?? null;
}

/** Snapshot changed readable pages (memory/lessons.md, knowledge/*, policies/*, …) into local history on commit. */
export function snapshotLocalHistory(msg: string, by: string, root = DATA, only?: { path: string; bytes: Uint8Array | null }[]) {
  const ts = new Date().toISOString();
  const fromItems = only ? [...new Set(only.flatMap((c) => { const m = c.path.match(/^tasks\/(?:done|failed|blocked|waiting|active)\/(T-[^/]+)\.md$/); return m ? [m[1]] : []; }))] : [];
  const task = by === "owner" ? undefined : taskOfMsg(msg) ?? (fromItems.length === 1 ? fromItems[0] : undefined);
  if (only) {
    const mine = only.filter((c) => validPath(c.path) && readable(c.path));
    if (!mine.length) return;
    withHistoryDb(root, true, (db) => { for (const c of mine) recordRow(db, c.path, c.bytes, by, msg, ts, task); });
    return;
  }
  const live = new Map<string, string>();
  const walk = (rel: string) => {
    let names: string[] = [];
    try { names = readdirSync(join(root, rel)).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const r = rel + n, abs = join(root, r);
      let st;
      try { st = statSync(abs); } catch { continue; }
      if (st.isDirectory()) walk(r + "/");
      else if (st.isFile() && st.size <= 1_500_000) live.set(r, abs);
    }
  };
  for (const pre of READABLE) walk(pre);
  if (!live.size && !existsSync(historyDbPath(root))) return;
  withHistoryDb(root, true, (db) => {
    for (const [rel, abs] of live) {
      try { recordRow(db, rel, new Uint8Array(readFileSync(abs)), by, msg, ts, task); } catch {}
    }
  });
}

export type FileHistoryEntry = { seq: number; version: number; hash: string; ts: string; by: string; msg: string; deleted: boolean; size: number; task?: string; content?: string | null };

export function fileHistory(path: string, opts: { limit?: number; content?: boolean; root?: string } = {}): FileHistoryEntry[] | null {
  if (!validPath(path) || !readable(path)) return null;
  const root = opts.root ?? DATA, limit = Math.min(500, Math.max(1, Number(opts.limit) || 50)), withContent = !!opts.content;
  const rows = (withHistoryDb(root, false, (db) =>
    db.query(
      withContent
        ? "SELECT seq, version, hash, content, ts, by, msg, task FROM history WHERE path = ? ORDER BY seq DESC LIMIT ?"
        : "SELECT seq, version, hash, content IS NULL AS deleted, COALESCE(LENGTH(content), 0) AS size, ts, by, msg, task FROM history WHERE path = ? ORDER BY seq DESC LIMIT ?",
    ).all(path, limit) as any[],
  ) ?? []);
  const abs = join(root, path);
  if (existsSync(abs)) {
    try {
      const st = statSync(abs);
      if (st.isFile()) {
        const cur = new Uint8Array(readFileSync(abs)), h = sha256(cur);
        const topDeleted = withContent ? rows[0]?.content == null : !!rows[0]?.deleted;
        if (!rows.length || rows[0].hash !== h || topDeleted) {
          rows.unshift(withContent
            ? { seq: 0, version: (rows[0]?.version ?? 0) + 1, hash: h, content: cur, ts: st.mtime.toISOString(), by: hostOrLocal(), msg: "", task: null }
            : { seq: 0, version: (rows[0]?.version ?? 0) + 1, hash: h, deleted: 0, size: cur.length, ts: st.mtime.toISOString(), by: hostOrLocal(), msg: "", task: null });
          rows.splice(limit);
        }
      }
    } catch {}
  }
  return rows.map((r) => {
    const task = (typeof r.task === "string" && r.task) || (r.by !== "owner" ? taskOfMsg(r.msg) : undefined);
    if (!withContent) {
      return { seq: Number(r.seq), version: Number(r.version), hash: String(r.hash ?? ""), ts: String(r.ts ?? ""), by: String(r.by ?? ""), msg: String(r.msg ?? ""),
        deleted: !!r.deleted, size: Number(r.size ?? 0), ...(task ? { task } : {}) };
    }
    const c: Uint8Array | null = r.content == null ? null : r.content instanceof Uint8Array ? r.content : new Uint8Array(r.content);
    return { seq: Number(r.seq), version: Number(r.version), hash: String(r.hash ?? ""), ts: String(r.ts ?? ""), by: String(r.by ?? ""), msg: String(r.msg ?? ""),
      deleted: c == null, size: c?.length ?? 0, ...(task ? { task } : {}), content: c ? b64enc(c) : null };
  });
}

export function revertLocalFile(path: string, target: { seq?: number; version?: number }, root = DATA): { status: number; data: Record<string, unknown> } {
  if (!validPath(path) || !EDITABLE.test(path)) return { status: 400, data: { error: "this file cannot be edited here" } };
  const bySeq = Number.isInteger(target.seq) && target.seq! > 0, byVer = Number.isInteger(target.version) && target.version! >= 0;
  if (!bySeq && !byVer) return { status: 400, data: { error: "{path, seq|version} required" } };
  const out = withHistoryDb(root, false, (db) => {
    const h = (bySeq
      ? db.query("SELECT version, content FROM history WHERE path = ? AND seq = ? LIMIT 1").get(path, target.seq!)
      : db.query("SELECT version, content FROM history WHERE path = ? AND version = ? ORDER BY seq DESC LIMIT 1").get(path, target.version!)) as { version: number; content: Uint8Array | null } | null;
    if (!h) return null;
    const abs = join(root, path);
    if (existsSync(abs)) try {
      const st = statSync(abs);
      if (st.isFile()) recordRow(db, path, new Uint8Array(readFileSync(abs)), hostOrLocal(), "", st.mtime.toISOString());
    } catch {}
    const content = h.content == null ? null : h.content instanceof Uint8Array ? h.content : new Uint8Array(h.content);
    if (content) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); }
    else rmSync(abs, { force: true });
    if (path.startsWith("policies/") && root === DATA) acceptRule(path);
    const rec = recordRow(db, path, content, "owner", `revert ${path} to v${h.version}`, new Date().toISOString());
    return { path, version: rec.version };
  });
  return out ? { status: 200, data: out } : { status: 404, data: { error: `no history for ${path}` } };
}

/** Plain scan of the local feed and uploaded media reports, newest first, 20 each. */
export function searchLocal(query: string, opts: { feedDir?: string; mediaDir?: string } = {}): SearchResult {
  const words = queryWords(query);
  if (!words.length) return { messages: [], reports: [] };
  const feedDir = opts.feedDir ?? FEED_DIR, mediaDir = opts.mediaDir ?? MEDIA;
  const messages: SearchMessage[] = [];
  if (existsSync(feedDir)) {
    for (const f of readdirSync(feedDir).filter((n) => n.endsWith(".jsonl")).sort().reverse()) {
      if (messages.length >= 20) break;
      const lines = readFileSync(join(feedDir, f), "utf8").split("\n");
      for (let i = lines.length - 1; i >= 0 && messages.length < 20; i--) {
        if (!lines[i]) continue;
        let ev: Event;
        try { ev = JSON.parse(lines[i]) as Event; } catch { continue; }
        if (!isSearchableEvent(ev) || !textHasAll(ev.text, words)) continue;
        messages.push({ id: ev.id, ts: ev.ts, from: ev.from, text: matchLine(ev.text, words),
          ...(ev.ref ? { ref: ev.ref } : {}), ...(ev.channel ? { channel: ev.channel } : {}) });
      }
    }
  }
  const reports: SearchReport[] = [];
  if (existsSync(mediaDir)) {
    const entries = readdirSync(mediaDir).filter((n) => isTextReport(n)).flatMap((name) => {
      const abs = join(mediaDir, name);
      try {
        const st = statSync(abs);
        if (!st.isFile()) return [];
        const stamp = /^(\d{13})-/.exec(name)?.[1];
        return [{ name, abs, sort: stamp ? Number(stamp) : st.mtimeMs, ts: st.mtime.toISOString() }];
      } catch { return []; }
    }).sort((a, b) => b.sort - a.sort);
    for (const e of entries) {
      if (reports.length >= 20) break;
      const head = readHead(e.abs, REPORT_INDEX_BYTES), sample = head ? reportSample(head) : null;
      if (!sample) continue;
      const title = docTitle(sample) || attachmentName(e.name);
      if (!textHasAll(`${title}\n${sample}`, words)) continue;
      reports.push({ path: `/media/${e.name}`, title, line: matchLine(sample, words, true), ts: e.ts });
    }
  }
  return { messages, reports };
}

export function listDataFiles(prefix: string, root = DATA) {
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  if (!readable(prefix)) return null;
  const byMap = new Map<string, string>();
  withHistoryDb(root, false, (db) => {
    const rows = db.query(`SELECT h.path, h.by FROM history h
      INNER JOIN (SELECT path, MAX(seq) AS seq FROM history WHERE path >= ? AND path < ? GROUP BY path) m ON h.seq = m.seq`)
      .all(prefix, prefixEnd(prefix)) as { path: string; by: string }[];
    for (const r of rows) if (r.by) byMap.set(r.path, r.by);
  });
  const usedMap = usedBy(localStore({ acts: {}, status: () => ({}), feed: () => [], root }).lines("tasks/"), prefix);
  const dec = new TextDecoder();
  const out: { path: string; title?: string; size: number; updated: string; version: number; by?: string; used?: string[] }[] = [];
  const walk = (rel: string) => {
    let names: string[] = [];
    try { names = readdirSync(join(root, rel)).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".")) continue;
      const r = rel + n, abs = join(root, r), st = statSync(abs);
      if (st.isDirectory()) walk(r + "/");
      else if (out.length < 2000) {
        const head = readHead(abs, 2048);
        const title = head ? pageTitle(dec.decode(head)) : undefined;
        const by = byMap.get(r), used = usedMap.get(r);
        out.push({ path: r, ...(title ? { title } : {}), size: st.size, updated: st.mtime.toISOString(), version: Math.floor(st.mtimeMs),
          ...(by ? { by } : {}), ...(used?.length ? { used } : {}) });
      }
    }
  };
  walk(prefix);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}
export function readDataFile(path: string, root = DATA) {
  if (!validPath(path) || !readable(path)) return null;
  try {
    const st = statSync(join(root, path));
    if (!st.isFile()) return undefined;
    return { path, content: readFileSync(join(root, path), "utf8"), size: st.size, updated: st.mtime.toISOString(), version: Math.floor(st.mtimeMs) }; // stands in for the Worker's version
  } catch { return undefined; }
}

export function startServer(cfg: Cfg, onOwnerTask: OwnerTask) {
  if (process.env.NODE_ENV !== "test") void ensureWebClient(); // served as soon as it lands
  const s = cfg.server ?? {};
  if (s.enabled === false) return;
  if (!s.token) { console.error("server: set [server].token in config.local.toml to enable the chat API"); return; }
  ownerTask = onOwnerTask;
  const auth = (req: Request) => {
    const h = req.headers.get("authorization") ?? "";
    const q = new URL(req.url).searchParams.get("token");
    const t = h.startsWith("Bearer ") ? h.slice(7) : q ?? "";
    const want = new TextEncoder().encode(String(s.token)), got = new TextEncoder().encode(t);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const json = (d: unknown, status = 200) => Response.json(d, { status });

  const server = Bun.serve<{ status?: boolean }>({
    hostname: s.host ?? "0.0.0.0",
    port: s.port ?? 8787,
    async fetch(req, srv) {
      const url = new URL(req.url);
      // The NSH client's web package (from the latest release, or `app/build-web.sh`) when present; else web/index.html.
      if (existsSync(join(NSH_WEB, "index.html")) && !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/media/")) {
        const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
        const f = join(NSH_WEB, rel);
        if (!rel.includes("..") && existsSync(f) && statSync(f).isFile()) return new Response(Bun.file(f));
      }
      if (url.pathname === "/" || url.pathname === "/index.html")
        return new Response(Bun.file(join(import.meta.dir, "..", "web", "index.html")));
      if (url.pathname === "/manifest.webmanifest")
        return new Response(Bun.file(join(import.meta.dir, "..", "web", "manifest.webmanifest")));
      if (!auth(req)) return json({ error: "unauthorized" }, 401);
      if (url.pathname === "/api/stream" && srv.upgrade(req, { data: { status: url.searchParams.get("v") === "2" } })) return undefined as unknown as Response;
      if (url.pathname.startsWith("/media/")) {
        const f = join(MEDIA, basename(url.pathname));
        if (!existsSync(f)) return json({ error: "not found" }, 404);
        const file = Bun.file(f);
        return mediaResponse(req, file, file.type, basename(f));
      }
      if (url.pathname === "/api/feed") return json({ events: feed(url.searchParams.get("since") ?? undefined) });
      if (url.pathname === "/api/search" && req.method === "GET") return json(searchLocal(url.searchParams.get("q") ?? ""));
      if (url.pathname === "/api/status") return json({ ...status(), skills: await localSkills() });
      if (url.pathname === "/api/files/list" && req.method === "GET") {
        const files = listDataFiles(url.searchParams.get("prefix") ?? "");
        return files ? json({ files }) : json({ error: "prefix not readable" }, 403);
      }
      if (url.pathname === "/api/files/read" && req.method === "GET") {
        const f = readDataFile(url.searchParams.get("path") ?? "");
        return f ? json(f) : f === null ? json({ error: "path not readable" }, 403) : json({ error: "not found" }, 404);
      }
      if (url.pathname === "/api/files/history" && req.method === "GET") {
        const path = url.searchParams.get("path") ?? "";
        if (!validPath(path)) return json({ error: "path required" }, 400);
        const history = fileHistory(path, { limit: Number(url.searchParams.get("limit")) || 50, content: url.searchParams.get("content") === "1" });
        return history ? json({ history }) : json({ error: "path not readable" }, 403);
      }
      if (url.pathname === "/api/files/revert" && req.method === "POST") {
        const b = (await req.json().catch(() => null)) as { path?: string; seq?: number; version?: number } | null;
        const r = await locked(async () => {
          const out = revertLocalFile(String(b?.path ?? ""), { seq: b?.seq, version: b?.version });
          if (out.status === 200) await _commitPush(`revert ${b!.path}`);
          return out;
        });
        return json(r.data, r.status);
      }
      if (url.pathname === "/api/files/search" && req.method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        if (!q.trim()) return json({ files: [] });
        const files = SEARCHED.flatMap((pre) => listDataFiles(pre)!).map((f) => ({ ...f, text: readDataFile(f.path)?.content ?? "" }));
        return json({ files: searchFiles(files, q) });
      }
      if (url.pathname === "/api/files/write" && req.method === "POST") {
        const b = (await req.json().catch(() => null)) as { path: string; content: string; version?: number } | null, bad = editProblem(b);
        if (bad || !b) return json({ error: bad }, 400);
        const r = await locked(async () => {
          const cur = readDataFile(b.path)?.version ?? 0;
          if (cur !== (Number(b.version) || 0)) return { error: "the file changed meanwhile", version: cur };
          if (existsSync(P(b.path))) try {
            const st = statSync(P(b.path));
            if (st.isFile()) recordLocalHistory(b.path, new Uint8Array(readFileSync(P(b.path))), hostOrLocal(), "", DATA, st.mtime.toISOString());
          } catch {}
          mkdirSync(dirname(P(b.path)), { recursive: true });
          writeFileSync(P(b.path), b.content);
          if (b.path.startsWith("policies/")) acceptRule(b.path);
          recordLocalHistory(b.path, new TextEncoder().encode(b.content), "owner", `owner edited ${b.path}`);
          await _commitPush(`owner edited ${b.path}`);
          const now = readDataFile(b.path)!;
          return { path: b.path, version: now.version, updated: now.updated };
        });
        return json(r, "error" in r ? 409 : 200);
      }
      if (url.pathname === "/api/secrets" && req.method === "GET") return json({ secrets: localSecretList() });
      if (url.pathname === "/api/secrets" && req.method === "PUT") {
        const b = (await req.json().catch(() => ({}))) as { name?: unknown; value?: unknown };
        const r = await localSecretPut(loadConfig(), b.name, b.value);
        return "error" in r ? json(r, 400) : json(r);
      }
      if (url.pathname === "/api/secrets/reveal" && req.method === "POST") {
        const r = await localSecretReveal(loadConfig(), ((await req.json().catch(() => ({}))) as { names?: unknown }).names);
        return "error" in r ? json(r, 400) : Response.json(r, { headers: { "Cache-Control": "no-store" } });
      }
      if (url.pathname === "/api/settings" && req.method === "GET") return json(settingsView());
      if (url.pathname === "/api/settings" && req.method === "PUT") return json(await saveSettings((await req.json()) as Record<string, unknown>));
      if (url.pathname === "/api/tasks" && req.method === "GET") {
        return json(taskHistory(taskStore(), historyQuery(url.searchParams)));
      }
      if (url.pathname === "/api/tasks/get" && req.method === "GET") {
        const t = taskInfo(taskStore(), url.searchParams.get("id") ?? "");
        if (!t) return json({ error: "not found" }, 404);
        const refs = new Set([t.id, ...t.decisions]);
        const active = t.state === "active" ? activeProgress(t, beats()) : {};
        const log = t.state === "active" ? liveRuns.get(t.id)?.withLog(t, t.runs.length) : undefined;
        return json({ ...t, ...active, ...log, events: feed("", 2000).filter((e) => e.ref && refs.has(e.ref)) });
      }
      if (url.pathname === "/api/tasks/cancel" && req.method === "POST") {
        const { id, done } = (await req.json().catch(() => ({}))) as { id?: string; done?: boolean };
        if (!id || !/^T-[\w]*\d{4}$/.test(id)) return json({ error: "id required" }, 400);
        return json({ ok: true, result: await cancelTask(id, done === true) });
      }
      if (url.pathname === "/api/tasks/retry" && req.method === "POST") {
        const { id, cli } = (await req.json().catch(() => ({}))) as { id?: unknown; cli?: unknown };
        if (typeof id !== "string" || !TASK_ID.test(id)) return json({ error: "id required" }, 400);
        const r = await retryTask(id, isAgentCli(cli) ? cli : undefined);
        return r === "ok" ? json({ ok: true }) : json({ error: r }, r === "not failed" ? 409 : 503);
      }
      if (url.pathname === "/api/tasks/restore" && req.method === "POST") {
        const { id } = (await req.json().catch(() => ({}))) as { id?: unknown };
        if (typeof id !== "string" || !TASK_ID.test(id)) return json({ error: "id required" }, 400);
        const r = await restoreTask(id);
        return "ok" in r ? json(r) : json(r, r.error === "not cancelled" ? 409 : 503);
      }
      if (url.pathname === "/api/channels" && req.method === "GET") {
        const last = new Map(feed("", 5000).flatMap((e) => (e.channel ? [[e.channel, e.ts] as const] : [])));
        return json(channelsView(taskStore(), undefined, undefined, (slug) => last.get(slug)));
      }
      if (url.pathname === "/api/channels/feed" && req.method === "GET") {
        const c = channelRefs(taskStore(), url.searchParams.get("slug") ?? "");
        return c ? json(channelFeed(feed("", 5000), c, feedLimit(url.searchParams.get("limit")))) : json({ error: "not found" }, 404);
      }
      if (url.pathname === "/api/channels" && req.method === "POST") {
        const e = channelEdit(await req.json().catch(() => null));
        if (typeof e === "string") return json({ error: e }, 400);
        const r = await locked(async () => { const r = updateChannel(e.slug, e); if (typeof r !== "string") await _commitPush(`channel ${e.slug}`); return r; });
        return typeof r === "string" ? json({ error: r }, 404) : json({ ok: true, slug: e.slug, channel: r });
      }
      if (url.pathname === "/api/routines/run" && req.method === "POST") {
        const r = await runRoutineNow(String(((await req.json().catch(() => ({}))) as { name?: unknown }).name ?? ""));
        return r.error ? json(r, 409) : json({ ok: true, ...r });
      }
      if (url.pathname === "/api/briefing/feedback" && req.method === "POST") {
        const { agent, useful } = (await req.json().catch(() => ({}))) as { agent?: unknown; useful?: unknown };
        if (!AREA.test(String(agent ?? "")) || typeof useful !== "boolean") return json({ error: "agent and useful required" }, 400);
        await locked(async () => { briefFeedback(String(agent), useful); await _commitPush(`briefing feedback ${agent}`); });
        return json({ ok: true });
      }
      if (url.pathname === "/api/skills" || url.pathname.startsWith("/api/skills/")) {
        const r = await skillStore(url.pathname + url.search, { method: req.method, ...(req.method === "POST" ? { body: await req.json().catch(() => null) } : {}) }, true);
        return r ? json(r.json, r.status) : json({ error: "the skill store cannot be reached" }, 503);
      }
      if (url.pathname === "/api/fleet/update" && req.method === "POST") return json({ ok: true, result: await updateFleet() });
      if (url.pathname === "/api/slack/check" && req.method === "POST") return json({ ok: true, check: await checkSlack(loadConfig()) });
      if (url.pathname === "/api/fleet/auth" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as { host?: unknown; cli?: unknown; mode?: unknown };
        const r = await setHostAuth(b.host, b.cli, b.mode);
        return r === "ok" ? json({ ok: true }) : json({ error: r }, 400);
      }
      if (url.pathname === "/api/media" && req.method === "POST") {
        const f = (await req.formData()).get("file") as File | null;
        if (!f) return json({ error: "file required" }, 400);
        mkdirSync(MEDIA, { recursive: true });
        const name = `${Date.now()}-${f.name.replace(/[^\w.\-]/g, "_")}`;
        await Bun.write(join(MEDIA, name), f);
        return json({ url: `/media/${name}` });
      }
      if (url.pathname === "/api/uploads" && req.method === "POST") { // the owner's images for a message
        const f = (await req.formData().catch(() => null))?.get("file") as File | null;
        if (!f || typeof f === "string") return json({ error: "file required" }, 400);
        const bytes = new Uint8Array(await f.arrayBuffer());
        const type = sniffImage(bytes.subarray(0, 16), f.type);
        const bad = uploadProblem(type, f.size);
        if (bad) return json({ error: bad.error }, bad.status);
        mkdirSync(MEDIA, { recursive: true });
        const name = uploadId(f.name);
        await Bun.write(join(MEDIA, name), bytes);
        return json({ url: `/media/${name}` });
      }
      if (url.pathname === "/api/events" && req.method === "POST") return json(appendEvent(await req.json() as Event));
      if (url.pathname === "/api/messages" && req.method === "POST") {
        const { text = "", reply_to, attachments, thread: inThread, client_id, channel: inChannel } = (await req.json()) as { text?: string; reply_to?: string; attachments?: unknown; thread?: unknown; client_id?: unknown; channel?: unknown };
        const channel = typeof inChannel === "string" && inChannel ? channels().find((c) => c.slug === inChannel)?.slug : undefined;
        if (inChannel !== undefined && inChannel !== "" && !channel) return json({ error: "channel not found" }, 400);
        if (client_id !== undefined && (typeof client_id !== "string" || !/^[\w:-]{1,100}$/.test(client_id)))
          return json({ error: "bad client_id" }, 400);
        if (client_id) {
          const previous = feed("", Infinity).find((e) => e.kind === "owner" && e.client_id === client_id);
          if (previous) return json(previous);
        }
        const files = ownerAttachments(attachments);
        if (files === null) return json({ error: "bad attachments" }, 400);
        if (files.some((p) => !existsSync(join(MEDIA, basename(p))))) return json({ error: "attachment not found" }, 400);
        if (!text.trim() && !files.length) return json({ error: "text required" }, 400);
        const thread = inThread === true && /^T-/.test(reply_to ?? "");
        const ev = appendEvent({ from: "owner", kind: "owner", text, ref: reply_to, ...(client_id ? { client_id: client_id as string } : {}), ...(files.length ? { attachments: files } : {}), ...(thread ? { thread } : {}), ...(channel ? { channel } : {}) });
        await handleOwnerMessage(text, reply_to, false, { paths: files, key: ev.id, sentAt: ev.ts, thread, channel: ev.channel });
        return json(ev);
      }
      return json({ error: "not found" }, 404);
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        if (!ws.data?.status) return;
        void pushStatus(true); // the dashboard as of now (even unchanged), then on every change while this client watches
        statusTimer ??= setInterval(pushStatus, STATUS_PUSH_MS);
      },
      close(ws) { sockets.delete(ws); void pushStatus(); }, // the last watcher leaving also stops the timer
      message(ws, m) { if (m === "ping") ws.send("pong"); }, // the app's heartbeat (the cloud hub auto-answers it)
    },
  });
  console.log(`hub server on http://${server.hostname}:${server.port}  (phone: tailscale serve --bg ${server.port})`);
  return server;
}

export const hostLabel = (cfg: Cfg) => hostName(cfg);
