// noob: the server's shapes and the pure logic of the timeline (no UI, no I/O), shared by App.tsx and the tests.
import { settles } from "./answers";
import { L } from "./i18n";

export type Kind = "notice" | "decision" | "menu" | "proposals" | "login" | "owner" | "system";

export type HubEvent = {
  id: string;
  client_id?: string;
  ts: string;
  from: string;
  kind: Kind;
  text: string;
  ref?: string;
  priority?: string;
  /** Said inside a task's own conversation: on the task page, not in the main channel. */
  thread?: boolean;
  /** Said in a channel (its slug): shown there only, never in the main chat. */
  channel?: string;
  options?: string[];
  attachments?: string[];
  /** What the agent asked to have drawn under the text: anything at all until readBlocks (blocks.ts) has read it. */
  blocks?: unknown;
  /** A decision: earlier ones like it that are settled, best match first (at most 3), found by the words they share. */
  similar?: { id: string; question: string; answer: string; at: string }[];
  /** A list to approve: what each number stands for. Absent on older lists, which only have their text. */
  items?: ProposalItem[];
};
/** One thing Noob offers to do. With `every` it is an automation, approved into Settings; without, a task. */
export type ProposalItem = { n: number; title: string; why?: string; project?: string; every?: string;
  /** The automation it switches on or changes, when there is one already; after the approval, the one it became. */
  automation?: string };

export type HostInfo = {
  host: string;
  caps: string[];
  /** The fleet's primary: it runs the server, routines and the judge. */
  primary?: boolean;
  seen?: string;
  busy?: number;
  stats?: { loadRatio?: number; load1?: number; cores?: number; memFreePct?: number; diskFreeGB?: number; diskFreePct?: number; [k: string]: unknown };
  os?: string;
  arch?: string;
  /** Its private IPv4 address on the local network, when the machine found one. */
  lan?: string;
  clis?: string[];
  accounts?: { cli: string; name: string; label?: string; state: "ok" | "cooldown" | "login" | "off"; until?: string; model?: string;
    /** How it signs in, as whom (email or API host, never a secret), the owner's pinned mode, and whether the next run uses it. */
    auth?: "oauth" | "api"; identity?: string; mode?: "auto" | "oauth" | "api" | (string & {}); active?: boolean }[];
  running?: { id: string; title: string; agent: string; started?: string; activity?: Activity }[];
  recent?: { id: string; title: string; state?: string; finished?: string }[];
  /** The code the machine runs: its git commit, and that commit on GitHub. */
  rev?: string;
  rev_url?: string;
  /** Its progress on the owner's latest "update every machine". */
  update?: { at: string; ts: string; state: string; detail?: string; from?: string };
  /** How many tasks it may run at once, and how many more it would take now. */
  slots?: number; free?: number;
};

/** A running agent's latest sign of life, and (Claude) the step it took. */
export type Activity = { at: string; step?: string; steps?: number; model?: string;
  /** The agent's plan for the run, in order. */
  plan?: PlanItem[];
  /** The command behind `step`, when it runs one; `step` is then what the agent says it is for. */
  command?: string;
  /** The owner's latest message the agent has taken in while it runs (HubEvent.id). */
  heard?: string };
export type PlanItem = { text: string; state: "done" | "active" | "todo"; /** When it became done. */ at?: string };
/** One line of a run's log: what was done, the command if there was one, and the plan item it belongs to. */
export type LogLine = { at: string; text: string; command?: string; item?: string; /** Which run, counted from 0. */ run?: number };
export type Pull = { url: string; title: string; state: "draft" | "open" | "merged" | "closed" };

/** "最近：Bash · gh pr checks 814 · 2 分钟前"; quiet for 10+ minutes reads as such (the fleet stops it at 20 and runs it again). */
export function activityLine(a: Activity | undefined, now = Date.now()): { text: string; quiet: boolean } | null {
  if (!a?.at) return null;
  const min = Math.max(0, Math.floor((now - Date.parse(a.at)) / 60_000));
  const when = min < 1 ? L("just now", "刚刚") : L(`${min} min ago`, `${min} 分钟前`);
  if (min >= 10) return { text: L(`Quiet for ${min} min${a.step ? `, last step: ${a.step}` : ""}; after 20 min it is stopped and run again`, `已经 ${min} 分钟没有动静${a.step ? `，最后一步：${a.step}` : ""}；20 分钟没动静会自动中止并接着跑`), quiet: true };
  return { text: a.step ? L(`Latest: ${a.step} · ${when}`, `最近：${a.step} · ${when}`) : L(`Output · ${when}`, `最近有输出 · ${when}`), quiet: false };
}

export type TaskInfo = {
  id: string; title: string; agent: string; host?: string; state?: string;
  /** state "nohost": what the task needs that no online machine has ("os:windows"). */
  needs?: string;
  started?: string; created?: string; finished?: string; updated?: string; attempt?: string; decision?: string; cli?: string; model?: string;
  request?: string;
  /** history rows: the latest run's summary, one line. */
  summary?: string;
  /** state "active": its agent's latest sign of life. */
  activity?: Activity;
  /** Where it came from ("owner", "routine:deps", "followup:T-0001"), the projects it belongs to, and the skill versions
   *  its runs opened ("deliver-change@3,website/launch@1"). */
  source?: string; channels?: string[]; skills?: string;
  /** An automation's run that found nothing to do: kept in the history, left out of the results. */
  quiet?: boolean;
  runs?: { ts: string; host: string; cli: string; status: string; summary: string }[];
  steps?: { day?: string; time?: string; host?: string; kind?: string; text: string }[];
  /** The owner's message it was made from (HubEvent.id). */
  message?: string;
  /** What it has produced so far: files changed in its checkout, and its pull requests. */
  changes?: { files: number; added?: number; removed?: number }; pulls?: Pull[];
  /** The last plan of its latest run, kept after the run. */
  plan?: PlanItem[];
  /** What the agent found while still at work, oldest first. */
  findings?: { at: string; text: string }[];
  /** A follow-up in an automation's history (`followups=1`): the run it came from. */
  parent?: string;
  /** GET /api/tasks/get only: every step of its runs, oldest first. `log_more`: older ones were left out. */
  log?: LogLine[]; log_more?: boolean;
};

const ATTACHED = /\n*Attached images from the owner \(absolute paths[^\n]*\n((?:- [^\n]*(?:\n|$))+)/;

/**
 * A task request made from a chat message lists the owner's images as host paths for the agent (server `withAttachments`).
 * The app cannot open those: it drops the list from the text and shows the images from the server's media instead, which
 * keeps the same file names.
 */
export function requestAttachments(request: string): { text: string; attachments: string[] } {
  const m = request.match(ATTACHED);
  if (!m) return { text: request, attachments: [] };
  const attachments = m[1].split("\n").map((l) => l.replace(/^- /, "").trim())
    .filter((l) => l.startsWith("/") && !l.startsWith("("))
    .map((l) => `/media/${l.slice(l.lastIndexOf("/") + 1)}`);
  return { text: request.replace(m[0], m.index! + m[0].length < request.length ? "\n\n" : "").trim(), attachments };
}

/** A task is one chronological conversation, including results missing from the live feed. */
export function taskConversation(task: TaskInfo, events: HubEvent[]): HubEvent[] {
  const all = [...events];
  const same = (text: string) => all.some((e) => e.text.trim() === text.trim());
  // The notice that reported a run repeats its summary, with the task title on the line before it and
  // "Waiting on"/"等待: …" after it when the run parked; compare inside the event text too, or the result shows twice.
  const shown = (text: string) => { const s = text.trim(); return !!s && (same(s) || all.some((e) => e.text.includes(s))); };
  // The message the task was made from is the request, whole and with its images; the request is cut and lists host paths.
  if (task.request && !events.some((e) => e.id === task.message)) {
    const { text, attachments } = requestAttachments(task.request);
    if (!same(text)) all.push({
      id: `request:${task.id}`, ts: task.created ?? task.started ?? events[0]?.ts ?? "1970-01-01T00:00:00Z",
      from: "owner", kind: "owner", ref: task.id, text, ...(attachments.length ? { attachments } : {}),
    });
  }
  for (const [i, run] of (task.runs ?? []).entries()) {
    if (!run.summary || shown(run.summary)) continue;
    all.push({ id: `run:${task.id}:${i}:${run.ts}`, ts: run.ts, from: `${task.agent}@${run.host}`,
      kind: "notice", ref: task.id, text: run.summary });
  }
  return all.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

export type Status = {
  channels_revision?: string;
  tasks: Record<"proposed" | "inbox" | "active" | "blocked" | "failed" | "done", number>;
  active: TaskInfo[];
  recent?: TaskInfo[];
  decisions: { id: string; kind: string; question?: string; held: boolean; task?: string }[];
  hosts: HostInfo[];
  /** The owner's latest "update every machine" request. */
  update?: { at: string };
  /** The skill store: `rev` moves with every change, `pending` changes wait for the owner. Absent on an older Worker. */
  skills?: { rev: number; mode: "review" | "auto"; pending: number };
  /** The server's view of the primary; it is what pushes everything above. */
  hub?: { online: boolean; seen?: string };
};

/** The skill versions a task's runs opened. */
export const skillsOf = (t: { skills?: string }): { id: string; version: number }[] =>
  (t.skills ?? "").split(",").flatMap((x) => { const m = x.trim().match(/^(.+)@(\d+)$/); return m ? [{ id: m[1], version: Number(m[2]) }] : []; });
/** The automation a task is a run of, if it is one. */
export const automationOf = (t: { source?: string }): string | undefined => t.source?.match(/^(?:approved:)?routine:(.+)$/)?.[1];

/** An item id the owner answers: decisions, proposals (lists to approve) and logins. */
export const ITEM_ID = /^[DLP]-[A-Z]?\d{4,}$/;
const LEADING_ID = /^\s*([DLP]-[A-Z]?\d{4,})\b(.*)$/s;

/** Events that ask the owner something, shown as a card with buttons. */
export function isAsk(e: HubEvent): boolean {
  return !!e.ref && ITEM_ID.test(e.ref) && ["decision", "menu", "proposals", "login"].includes(e.kind);
}

/** The asks as they stand now: a task that asks again refreshes its card, and the refreshed card comes as a new event with the same id. */
export function asksOf(events: HubEvent[]): HubEvent[] {
  const last = new Map<string, HubEvent>();
  for (const e of events) if (isAsk(e)) last.set(e.ref!, e);
  return events.filter((e) => isAsk(e) && last.get(e.ref!) === e);
}

/** A sign-in waits while its link is good, 30 minutes (startLogin in src/accounts.ts); the hub's list of open cards never has
 *  it. It is over sooner once its machine says so: "claude-work logged in, …", a notice that names the card, or a later
 *  report in which no account there needs one. The minute is for clocks that differ. */
export function loginOpen(e: HubEvent, s: Status | null, events: HubEvent[], now = Date.now()): boolean {
  const sent = Date.parse(e.ts), h = s?.hosts.find((x) => x.host === e.from.split("@")[1]);
  if (now - sent >= 30 * 60_000 || (h?.accounts && Date.parse(h.seen ?? "") > sent + 60_000 && !h.accounts.some((a) => a.state === "login"))) return false;
  return !events.some((x) => {
    if (x.kind !== "notice" || x.ts <= e.ts) return false;
    const m = x.from === e.from && x.text.match(/^([^-\s]+)-(.+?) (?:logged in, |登录成功)/);
    return x.text.includes(e.ref!) || (!!m && e.text.includes(m[1]) && [`"${m[2]}"`, `「${m[2]}」`].some((name) => e.text.includes(name)));
  });
}

/** The one-tap answers of an ask: numbers (and all / none) for menus and proposals, letters for decisions. */
export function choicesOf(e: HubEvent): string[] {
  const o = e.options ?? [];
  if (e.kind === "menu" || e.kind === "proposals") {
    const nums = o.map((x) => (x.match(/^\s*(\d+|all|none)\b/i) ?? [])[1]).filter((x): x is string => !!x);
    const rank = (x: string) => (/^\d+$/.test(x) ? 0 : x.toLowerCase() === "all" ? 1 : 2);
    return [...new Set(nums.map((x) => (/^\d+$/.test(x) ? x : x.toLowerCase())))].sort((a, b) => rank(a) - rank(b));
  }
  return [...new Set(o.map((x) => (x.match(/^\s*([A-Z])\s*[:：.]/) ?? [])[1]).filter((x): x is string => !!x))];
}

/** These words alone are an answer the card offers: an option's letter or number, and for a list several numbers, all or none. */
export function offers(e: HubEvent, text: string): boolean {
  const said = text.trim().toLowerCase(), list = e.kind === "menu" || e.kind === "proposals";
  if (list && /^(all|none|全部|都不要)$/.test(said)) return true;
  const picks = said.split(/\s*[,，]\s*/), has = (e.options ?? []).map((o) => o.match(/^\s*([a-z]|\d+)(?![\w-])/i)?.[1].toLowerCase());
  return (list || picks.length === 1) && picks.every((p) => has.includes(p));
}

/** The line the server adds under a card's text, "Recommended: *B*" or "建议：*B*". The last one: the agent's own words above it may have such a line too. */
const recommendLine = (text: string) => [...text.matchAll(/^(?:建议：|Recommended: )\*([^*\n]+)\*$/gm)].at(-1);

/** The option the team recommends, if any. */
export function recommended(e: HubEvent): string | null {
  const text = e.text ?? "";
  const m = recommendLine(text) ?? [...text.matchAll(/(?:建议：|Recommended: )\*?([^*\s　]+)/g)].at(-1);
  return m?.[1].trim().match(/^(?:all|none|[A-Za-z]|\d+)(?=$|[\s:：.)、,，(（])/i)?.[0] ?? null;
}

/** Its choices in the order its page shows them: the recommended one first. */
export const offered = (e: HubEvent) => { const rec = recommended(e); return choicesOf(e).sort((a, b) => Number(b === rec) - Number(a === rec)); };

/** A card's text without the line that names the recommended option, which carries a mark instead. A line that says more than which one stays. */
export function cardText(text: string): string {
  const m = recommendLine(text);
  return (m && /^\s*(?:-|all|none|[A-Za-z]|\d+(?:\s*[,，]\s*\d+)*)\s*$/i.test(m[1]) ? text.slice(0, m.index!).trimEnd() + text.slice(m.index! + m[0].length) : text).trimEnd();
}

export const choiceLabel = (c: string) => (c === "all" ? L("All", "全部") : c === "none" ? L("None", "都不要") : c);

/** The ids the owner has already answered, from the owner's own messages. */
export function answeredIds(events: HubEvent[]): Set<string> {
  const done = new Set<string>(), lists = new Set(events.filter((e) => e.items?.length).map((e) => e.ref));
  for (const e of events) {
    if (e.kind !== "owner") continue;
    if (e.ref && settles(e.ref, lists.has(e.ref), e.text)) done.add(e.ref);
    const m = e.text.match(LEADING_ID);
    if (m && settles(m[1], lists.has(m[1]), m[2])) done.add(m[1]);
  }
  return done;
}

export { answerOf } from "./answers";

export const TAGS = (): Partial<Record<Kind, string>> => ({ decision: L("Decide", "需要决定"), menu: L("Next", "下一步"), proposals: L("Approve", "待批准"), login: L("Login", "登录") });

export const isHub = (from: string) => /^hub/.test(from);
export const isVideo = (url: string) => /\.(mp4|webm|mov)(\?|$)/i.test(url);
/** A sound file: played inline in its message by an audio card, never handed to the image decoder or the browser. */
export const isAudio = (url: string) => /\.(wav|mp3|m4a|aac|ogg|oga|opus|flac)(\?|$)/i.test(url);

const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
export const timeOf = (iso: string) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** A moment with its date, e.g. "Dec 5 16:02" / "12 月 5 日 16:02"; the year only when it is not this year. */
export function dateTimeOf(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const mon = MONTHS[d.getMonth()], m = d.getMonth() + 1, day = d.getDate(), y = d.getFullYear();
  const date = y === now.getFullYear() ? L(`${mon} ${day}`, `${m} 月 ${day} 日`) : L(`${mon} ${day}, ${y}`, `${y} 年 ${m} 月 ${day} 日`);
  return `${date} ${timeOf(iso)}`;
}
/** The same, or only its time when it is today; "" for no date. */
export const clock = (iso: string, now = new Date()) => (Number.isNaN(Date.parse(iso)) ? "" : dayKey(iso) === dayKey(now.toISOString()) ? timeOf(iso) : dateTimeOf(iso, now));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function dayLabel(key: string, now = new Date()): string {
  if (key === dayKey(now.toISOString())) return L("Today", "今天");
  const y = new Date(now.getTime() - 86400000);
  if (key === dayKey(y.toISOString())) return L("Yesterday", "昨天");
  const [yy, mm, dd] = key.split("-").map(Number);
  const mon = MONTHS[mm - 1];
  return yy === now.getFullYear() ? L(`${mon} ${dd}`, `${mm} 月 ${dd} 日`) : L(`${mon} ${dd}, ${yy}`, `${yy} 年 ${mm} 月 ${dd} 日`);
}

/** Days as whole numbers, so the gap between two day keys is a subtraction. */
const dayNumber = (key: string) => { const [y, m, d] = key.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; };

/** A run of days in a newest-first list: `newest` and `oldest` are day keys, equal for a single day. */
export type DayGroup<T> = { key: string; newest: string; oldest: string; items: T[] };

/**
 * Groups a newest-first list by day. A day with fewer than `min` items joins the
 * nearer of its neighbouring groups (by days apart; the newer one on a tie), so the
 * list isn't cut into many tiny sections.
 */
export function groupByDay<T>(items: T[], dateOf: (t: T) => string, min = 3): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const t of items) {
    const d = dateOf(t) ? dayKey(dateOf(t)) : "";
    const last = groups[groups.length - 1];
    if (last && last.oldest === d) last.items.push(t);
    else groups.push({ key: d, newest: d, oldest: d, items: [t] });
  }
  for (;;) {
    const i = groups.findIndex((g) => g.items.length < min);
    if (i < 0 || groups.length < 2) break;
    const gap = (a: string, b: string) => (a && b ? Math.abs(dayNumber(a) - dayNumber(b)) : Infinity);
    const before = i > 0 ? gap(groups[i - 1].oldest, groups[i].newest) : Infinity;
    const after = i < groups.length - 1 ? gap(groups[i].oldest, groups[i + 1].newest) : Infinity;
    const j = before <= after ? i - 1 : i; // merge groups[j] and groups[j + 1]
    const a = groups[j], b = groups[j + 1];
    groups.splice(j, 2, { key: `${a.newest}~${b.oldest}`, newest: a.newest, oldest: b.oldest, items: [...a.items, ...b.items] });
  }
  return groups;
}

/** The heading of a day group: one day, or a range like "Nov 8 – Nov 6". */
export function dayRangeLabel(newest: string, oldest: string, now = new Date()): string {
  if (!newest) return L("Unknown date", "未知日期");
  return newest === oldest || !oldest ? dayLabel(newest, now) : `${dayLabel(newest, now)} – ${dayLabel(oldest, now)}`;
}

/** The timeline's rows: the events with a separator before each new day. */
export type Row = { key: string; day: string } | { key: string; event: HubEvent };
export function rows(events: HubEvent[]): Row[] {
  const out: Row[] = [];
  let last = "";
  for (const e of events) {
    const d = dayKey(e.ts);
    if (d !== last) out.push({ key: `day:${d}`, day: d });
    last = d;
    out.push({ key: e.id, event: e });
  }
  return out;
}

/** Merge newly fetched or pushed events into the timeline: no duplicates, ordered by time. */
export function merge(events: HubEvent[], incoming: HubEvent[]): HubEvent[] {
  if (!incoming.length) return events;
  const seen = new Set(events.map((e) => e.id));
  const add = incoming.filter((e) => !seen.has(e.id));
  if (!add.length) return events;
  const all = [...events, ...add];
  all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return all;
}

/** The time of a message sent now: the device's clock, but never before the newest message shown. A device a little behind
 *  the hub would otherwise sort what was just sent above it, out of sight, until the hub's own copy arrives. */
export function sentAt(events: readonly { ts: string }[], now = Date.now()): string {
  let newest = 0;
  for (const e of events) newest = Math.max(newest, Date.parse(e.ts) || 0);
  return new Date(Math.max(now, newest + 1)).toISOString();
}

export const osOf = (h: HostInfo) => (h.caps.find((c) => c.startsWith("os:")) ?? "").slice(3);
export const loadOf = (h: HostInfo) => Math.max(0, Math.min(100, Math.round((h.stats?.loadRatio ?? 0) * 100)));

/** "http://x:8787/" → "http://x:8787"; adds http:// when no scheme is given. */
export function normalizeUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  if (u && !/^https?:\/\//i.test(u)) u = `http://${u}`;
  return u;
}

/** v=2: the hub also pushes {"$status": …} frames, so a connected client never polls /api/status. */
export const wsUrl = (base: string, token: string) =>
  `${base.replace(/^http/i, "ws")}/api/stream?v=2&token=${encodeURIComponent(token)}`;

/** Where an attachment is loaded from. Only the hub's own files: the address carries the owner's session, and events are stored as they come. */
export const mediaUrl = (base: string, token: string, path: string) =>
  /^(blob|data):/i.test(path)
    ? path // a local preview of an image not sent yet
    : path.startsWith("/media/") ? `${base}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : "";

// ---------------------------------------------------------------- attachments (images the owner sends with a message)

/** An image waiting in the composer (or in a held message): its bytes and a local URL that shows it. */
export type Attachment = { id: string; name: string; type: string; size: number; file: Blob; preview: string };

export const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACH_MAX_COUNT = 10;
const IMAGE_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif", bmp: "image/bmp",
};

/** The image type of a file, from its media type or else its name's extension; null when it is not an image (SVG is not taken). */
export function imageType(type: string | undefined, name: string): string | null {
  if (type && /^image\/[\w.+-]+$/i.test(type) && !/svg/i.test(type)) return type.toLowerCase();
  return IMAGE_EXT[(name.match(/\.(\w+)$/)?.[1] ?? "").toLowerCase()] ?? null;
}

/** A text file (Markdown, plain text) sent as a Markdown document: the name it goes by ("notes.txt" → "notes.md"), or null when it is not one. */
export function textDocName(type: string | undefined, name: string): string | null {
  const ext = (name.match(/\.(\w+)$/)?.[1] ?? "").toLowerCase();
  const byExt = ["md", "markdown", "txt", "text"].includes(ext);
  if (!byExt && !(type && /^text\/(markdown|x-markdown|plain)$/i.test(type.split(";")[0].trim()))) return null;
  const stem = (byExt ? name.slice(0, -ext.length - 1) : name.replace(/\.\w+$/, "")) || "pasted";
  return `${stem}.md`;
}

/** A paste this long goes with the message as a Markdown file, not into the box: it would bury the draft and the timeline. */
export const PASTE_FILE_CHARS = 4000;
export const PASTE_FILE_LINES = 80;
export function pasteAsFile(text: string): boolean {
  if (text.length > PASTE_FILE_CHARS) return true;
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0 && lines <= PASTE_FILE_LINES; i = text.indexOf("\n", i + 1)) lines++;
  return lines > PASTE_FILE_LINES;
}
/** `text` put in place of `start..end` of `value`; `at` is where the caret goes after it. */
export function insertText(value: string, text: string, sel: { start: number; end: number } | null): { value: string; at: number } {
  const start = Math.min(sel?.start ?? value.length, value.length);
  const end = Math.max(start, Math.min(sel?.end ?? start, value.length));
  return { value: value.slice(0, start) + text + value.slice(end), at: start + text.length };
}

/** Why a file cannot be attached ("" when it can). */
export function attachProblem(type: string | null, size: number, count: number): string {
  if (!type) return L("Only images can be sent", "只能发送图片");
  if (size > ATTACH_MAX_BYTES) return L("Images must be 10 MB or less", "图片不能超过 10 MB");
  if (count >= ATTACH_MAX_COUNT) return L(`Up to ${ATTACH_MAX_COUNT} images at a time`, `一次最多发送 ${ATTACH_MAX_COUNT} 张图片`);
  return "";
}

/** A `file:` URL as a local path ("file:///Users/a/My%20Shot.png" → "/Users/a/My Shot.png"; Windows drive paths too). */
export function filePath(uri: string): string {
  const p = decodeURIComponent(uri.replace(/^file:\/\/[^/]*/i, ""));
  return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
}

// ---------------------------------------------------------------- team settings (GET / PUT /api/settings)

export type Autonomy = "onboarding" | "assisted" | "autonomous" | (string & {});
/** An automation: a prompt that runs on a schedule or when something changes. `clis` and `autonomy` are what applies to
 *  it; `*_own` is what the owner set for it alone, null while it follows the default. Only name, every and enabled come
 *  from a primary older than skills. */
export type Automation = {
  name: string; desc?: string; every: string; enabled: boolean;
  /** What Noob calls one it ships, while the owner has not named it: `desc` is in the fleet's language, the app has its own. */
  titles?: { en: string; zh: string };
  /** Shipped with Noob / made in the app / looks but changes nothing. */
  builtin?: boolean; custom?: boolean; readonly?: boolean;
  prompt?: string; project?: string; requires?: string;
  /** "discord": runs only while the Discord watch is on. `on_change`: skipped while its signal is unchanged. `each`: every
   *  machine runs its own copy. `task` false: Noob's own housekeeping, no agent runs. */
  only_if?: string; on_change?: boolean; each?: boolean; task?: boolean;
  last?: string; next?: string;
  clis?: string[]; clis_own?: string[] | null; autonomy?: Autonomy; autonomy_own?: Autonomy | null;
};

export const automationTitle = (a: Automation): string => (a.titles ? L(a.titles.en, a.titles.zh) : a.desc) || a.name;

export type SettingsView = {
  current: Record<string, unknown>;
  effective: {
    /** The team's level, and the CLIs of all work without a list of its own, in order. */
    autonomy: Autonomy;
    clis?: string[];
    routines: Automation[];
    max_parallel: number | null;
    /** The time zone schedules are read in, the primary's ("Asia/Shanghai"). */
    tz?: string;
    media_days?: number;
    /** Machines and their task priority (higher takes tasks first; 0 by default). */
    hosts?: { host: string; priority: number; primary?: boolean; tags?: string[]; caps?: string[] }[];
    /** The primary's Slack connection and rules (src/slack.ts); absent on an older primary. */
    slack?: SlackView;
    /** The primary's Discord community watch (src/discord.ts); absent on an older primary. */
    discord?: DiscordView;
  };
  options: { clis: string[][]; autonomy: string[] };
};

const CLI_NAME: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
const CLI_LABELS = (): Record<string, string> => ({
  claude: L("Claude only", "仅 Claude"),
  "codex,claude": "Codex → Claude",
  "claude,codex": "Claude → Codex",
  codex: L("Codex only", "仅 Codex"),
  "agy,claude": "Antigravity → Claude",
  "claude,agy": "Claude → Antigravity",
  agy: L("Antigravity only", "仅 Antigravity"),
});
export const cliKey = (clis: string[]) => clis.join(",");
export const cliName = (cli: string) => CLI_NAME[cli] ?? cli;
export const cliLabel = (clis: string[]) => CLI_LABELS()[cliKey(clis)] ?? clis.map((c) => CLI_NAME[c] ?? c).join(" → ");
const AUTONOMY_LABELS = (): Record<string, string> => ({ onboarding: L("Onboarding", "学习期"), assisted: L("Assisted", "协助"), autonomous: L("Autonomous", "自主") });
export const autonomyLabel = (a: string) => AUTONOMY_LABELS()[a] ?? a;
const DAYS: Record<string, [string, string]> = { MON: ["Mon", "一"], TUE: ["Tue", "二"], WED: ["Wed", "三"], THU: ["Thu", "四"], FRI: ["Fri", "五"], SAT: ["Sat", "六"], SUN: ["Sun", "日"] };
/** A routine's schedule in words: "30m" → 每 30 分钟, "weekly FRI 17:00" → 每周五 17:00. */
export function everyLabel(every: string): string {
  const e = every.trim();
  let m = e.match(/^(\d+)\s*([mhd])$/);
  if (m) return m[1] === "1" ? { m: L("Every minute", "每分钟"), h: L("Hourly", "每小时"), d: L("Daily", "每天") }[m[2]]! : L(`Every ${m[1]} ${{ m: "min", h: "hours", d: "days" }[m[2]]}`, `每 ${m[1]} ${{ m: "分钟", h: "小时", d: "天" }[m[2]]}`);
  if (e === "hourly") return L("Hourly", "每小时");
  if ((m = e.match(/^daily\s+(\d\d?:\d\d)$/))) return L(`Daily ${m[1]}`, `每天 ${m[1]}`);
  if ((m = e.match(/^weekdays\s+(\d\d?:\d\d)$/))) return L(`Weekdays ${m[1]}`, `工作日 ${m[1]}`);
  if ((m = e.match(/^weekly\s+(\w{3})\s+(\d\d?:\d\d)$/i)) && DAYS[m[1].toUpperCase()]) {
    const [en, zh] = DAYS[m[1].toUpperCase()]!;
    return L(`Every ${en} ${m[2]}`, `每周${zh} ${m[2]}`);
  }
  return e;
}

/** The settings as the page shows them: what was saved (`current`) laid over what the primary last reported
 *  (`effective`). Through the cloud a save only updates `current` until the primary reports back, so every control
 *  that reads `effective` must find its saved value here, or it snaps back after "Saved". */
export function settingsShown(v: SettingsView): SettingsView {
  const current = (v.current ?? {}) as {
    clis?: { areas?: Record<string, string[] | null> };
    autonomy?: { level?: Autonomy; areas?: Record<string, Autonomy | null> };
    routines?: Record<string, (Partial<Automation> & { removed?: boolean }) | null>;
    host?: { max_parallel?: number };
    media_days?: number;
    fleet?: { host_priority?: Record<string, number>; host_tags?: Record<string, string[]> };
    slack?: Partial<SlackRules>;
    discord?: Partial<DiscordRules>;
  };
  const e = { ...v.effective, autonomy: v.effective?.autonomy ?? "onboarding", routines: v.effective?.routines ?? [] }; // a Worker no primary has reported to yet answers {}
  const dsaved = current.discord ?? {};
  const drules = e.discord && Object.fromEntries(Object.entries(dsaved).filter(([k, x]) => k in e.discord!.rules && x !== undefined && x !== null));
  const dstate = e.discord && typeof dsaved.enabled === "boolean" && dsaved.enabled !== e.discord.rules.enabled ? (dsaved.enabled ? "connecting" : "off") : e.discord?.state;
  const saved = current.slack ?? {};
  const rules = e.slack && Object.fromEntries(Object.entries(saved).filter(([k, x]) => k in e.slack!.rules && x !== undefined && x !== null));
  // turned on or off but the primary hasn't answered yet: say so instead of the old state
  const state = e.slack && typeof saved.enabled === "boolean" && saved.enabled !== e.slack.rules.enabled
    ? (saved.enabled ? "connecting" : "off") : e.slack?.state;
  const level = current.autonomy?.level ?? e.autonomy, general = current.clis?.areas?.general ?? e.clis;
  /** What the owner set for one area; null: they set it back to the default. */
  const own = <T,>(table: Record<string, T | null> | undefined, area: string, reported: T | null | undefined): T | null => (table && area in table ? table[area] : reported) ?? null;
  // an automation made a moment ago: the primary has not reported it yet
  const made: Automation[] = Object.entries(current.routines ?? {}).filter(([name, r]) => r?.prompt && r.every && !e.routines.some((x) => x.name === name))
    .map(([name, r]) => ({ enabled: true, custom: true, task: true, clis: general, autonomy: level, ...r, name, every: r!.every! }));
  return { ...v, options: { ...v.options, clis: v.options?.clis ?? [], autonomy: v.options?.autonomy ?? [] }, effective: { ...e,
    autonomy: level,
    clis: general,
    routines: [...e.routines, ...made].filter((r) => !current.routines?.[r.name]?.removed).map((r) => {
      const clis_own = own(current.clis?.areas, r.name, r.clis_own), autonomy_own = own(current.autonomy?.areas, r.name, r.autonomy_own);
      const saved = current.routines?.[r.name]; // null: set back to how it was shipped
      // the next run of a schedule the primary has not taken over yet would be the old one's
      return { ...r, ...saved, titles: saved?.desc ? undefined : r.titles, next: saved?.every && saved.every !== r.every ? undefined : r.next, clis_own, autonomy_own,
        clis: clis_own ?? (r.clis_own || cliKey(r.clis ?? []) === cliKey(e.clis ?? []) ? general : r.clis), autonomy: autonomy_own ?? (r.autonomy_own || r.autonomy === e.autonomy ? level : r.autonomy) };
    }),
    max_parallel: current.host?.max_parallel ?? e.max_parallel,
    media_days: current.media_days ?? e.media_days,
    // the cloud answers a save with the saved `current` but the previous `effective` until the primary pushes again
    hosts: e.hosts?.map((h) => ({ ...h, priority: current.fleet?.host_priority?.[h.host] ?? h.priority, tags: current.fleet?.host_tags?.[h.host] ?? h.tags })),
    slack: e.slack && { ...e.slack, state: state!, rules: { ...e.slack.rules, ...rules } },
    discord: e.discord && { ...e.discord, state: dstate!, rules: { ...e.discord.rules, ...drules } },
  } };
}

/** How long images are kept, in days: the choices and the one in force (7 by default). */
export const MEDIA_DAYS = [7, 14, 30, 90];
export const mediaDaysOf = (v: SettingsView | null | undefined): number => {
  const d = Number(v?.current?.media_days ?? v?.effective?.media_days);
  return MEDIA_DAYS.includes(d) ? d : 7;
};

export type SlackRules = { enabled: boolean; channels: string[]; daily_limit: number; signature: string };
/** One line of a Slack Check (src/slack.ts `checkSlack`): id "app_token", "user_token", "scope:<s>" or "channel:<ID>". */
export type SlackCheckItem = { id: string; status: "ok" | "warn" | "fail"; detail?: string; code?: string };
export type SlackCheck = { at: string; items: SlackCheckItem[] };
export type SlackView = {
  state: "off" | "setup" | "connecting" | "connected" | "error";
  team?: string; user?: string; error?: string;
  /** allowed channels' names by ID, when the Slack app may read them */
  names?: Record<string, string>;
  /** the last Check (Settings → Slack → Check), from the primary */
  check?: SlackCheck;
  received: number; replied: number; waiting: number;
  rules: SlackRules;
  manifest: unknown;
};
/** The page on api.slack.com that creates the Noob app from its manifest, filled in. */
export const slackCreateUrl = (manifest: unknown) => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
/** Channel IDs typed by the owner ("C0123ABCD, C0456" or links to them) → the IDs. */
export const slackChannels = (text: string): string[] => [...new Set((text.toUpperCase().match(/\b[CGD](?=[A-Z0-9]*\d)[A-Z0-9]{6,14}\b/g) ?? []))];
/** How Noob's default signature reads in Slack (src/slack.ts `signature`), for the settings preview. */
export const slackSignature = (user?: string) => `🤖 Noob · Opus 5.6 acting for @${user || "you"}`;

export type DiscordGuildRule = { id: string; name?: string; channels: string[] };
export type DiscordRules = { enabled: boolean; guilds: DiscordGuildRule[]; daily_limit: number; signature: string; keywords?: string[] };
export type DiscordView = {
  state: "off" | "setup" | "connecting" | "connected" | "error";
  bot?: string; app?: string; error?: string;
  /** servers the bot is in, with their text and forum channels (for the channel picker) */
  guilds?: { id: string; name: string; channels: { id: string; name: string; forum?: boolean }[] }[];
  received: number; replied: number; waiting: number;
  rules: DiscordRules;
  permissions: string;
};
/** The page that adds the bot to a server with the minimum permissions (src/discord.ts `inviteUrl`). */
export const discordInviteUrl = (app: string, permissions: string) => `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(app)}&scope=bot&permissions=${permissions}`;
/** Adds or removes one watched channel in the guild list the settings keep. */
export function toggleDiscordChannel(guilds: DiscordGuildRule[], guild: { id: string; name?: string }, channel: string, on: boolean): DiscordGuildRule[] {
  const list = guilds.map((g) => ({ ...g, channels: [...g.channels] }));
  let g = list.find((x) => x.id === guild.id);
  if (!g && on) list.push(g = { id: guild.id, ...(guild.name ? { name: guild.name } : {}), channels: [] });
  if (!g) return list;
  g.channels = on ? [...new Set([...g.channels, channel])] : g.channels.filter((c) => c !== channel);
  return list.filter((x) => x.channels.length);
}
export const discordSignature = () => "🤖 Noob · Opus 5.6 acting for the maintainers";

/** What the owner set for one area of work (an automation's name, a project's slug, "general"), or null while it follows
 *  the default. Areas that only config.toml names are reported with their automation (`clis_own`, `autonomy_own`). */
export const areaClis = (v: SettingsView | null, area: string): string[] | null => (v?.current as { clis?: { areas?: Record<string, string[] | null> } } | undefined)?.clis?.areas?.[area] ?? null;
export const areaAutonomy = (v: SettingsView | null, area: string): Autonomy | null => (v?.current as { autonomy?: { areas?: Record<string, Autonomy | null> } } | undefined)?.autonomy?.areas?.[area] ?? null;

/** The settings changes the app sends with PUT /api/settings. */
export const patches = {
  discord: (rules: Partial<DiscordRules>) => ({ discord: rules }),
  slack: (rules: Partial<SlackRules>) => ({ slack: rules }),
  /** An area is an automation's name or a project's slug; "general" is the CLI list of all other work. null: the default. */
  clis: (area: string, clis: string[] | null) => ({ clis: { areas: { [area]: clis } } }),
  autonomy: (area: string, level: string | null) => ({ autonomy: { areas: { [area]: level } } }),
  level: (level: string) => ({ autonomy: { level } }),
  routine: (name: string, change: Partial<Automation> & { removed?: boolean }) => ({ routines: { [name]: change } }),
  maxParallel: (n: number) => ({ host: { max_parallel: n } }),
  mediaDays: (days: number) => ({ media_days: days }),
  hostPriority: (host: string, priority: number) => ({ fleet: { host_priority: { [host]: priority } } }),
  /** The whole list: an array replaces the saved one. */
  commands: (list: Command[]) => ({ commands: list }),
};

// ---------------------------------------------------------------- commands (typed after "/" in the composer)

/** A command the owner saved: its name, and what it sends to the team. */
export type Command = { name: string; text: string };
/** What a command does: a built-in action of the app, or the owner's saved message. */
export type CommandItem = { id: string; name: string; detail: string; action?: "update-fleet"; text?: string };

export const BUILTIN_COMMANDS = (): CommandItem[] => [
  { id: "builtin:update-fleet", name: L("Update all machines", "更新所有机器"), detail: L("Every machine pulls the latest code and restarts", "所有机器拉取最新代码并重启"), action: "update-fleet" },
];

/** The owner's saved commands, as settings hold them (anything malformed is left out). */
export function savedCommands(view: SettingsView | null): Command[] {
  const list = (view?.current as { commands?: unknown } | undefined)?.commands;
  return Array.isArray(list) ? list.filter((c): c is Command => !!c && typeof c.name === "string" && typeof c.text === "string" && !!c.name.trim()) : [];
}

/** Built-ins first, then the saved ones; filtered by what follows the "/" (name or text contains it). */
export function commandItems(view: SettingsView | null, query = ""): CommandItem[] {
  const all = [...BUILTIN_COMMANDS(), ...savedCommands(view).map((c, i) => ({ id: `saved:${i}`, name: c.name, detail: c.text, text: c.text }))];
  const q = query.trim().toLowerCase();
  return q ? all.filter((c) => c.name.toLowerCase().includes(q) || c.detail.toLowerCase().includes(q)) : all;
}

/** The query of a draft that is a command being typed ("/更新" → "更新"), else null. */
export function slashQuery(draft: string): string | null {
  const m = draft.match(/^\/([^\n]*)$/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- notifications (PUT /api/settings notify_prefs; the rules are in notify.ts)

const NOTIFY_KIND_IDS = ["decision", "menu", "proposals", "login", "result"] as const;
export type NotifyKind = (typeof NOTIFY_KIND_IDS)[number];
export const NOTIFY_KINDS = (): [NotifyKind, string][] => [
  ["decision", L("Decisions", "决定")],
  ["menu", L("Suggested next steps", "下一步建议")],
  ["proposals", L("Proposals", "提议")],
  ["login", L("Login", "登录")],
  ["result", L("Results", "结果通知")],
];
export type QuietHours = { start: string; end: string } | null;
export type NotifyPrefs = { kinds: Record<NotifyKind, boolean>; quiet_hours: QuietHours; tz: string };

export const QUIET_PRESETS = (): { label: string; value: QuietHours }[] => [
  { label: L("Off", "不设"), value: null },
  { label: "22:00–08:00", value: { start: "22:00", end: "08:00" } },
  { label: "23:00–07:00", value: { start: "23:00", end: "07:00" } },
  { label: "00:00–09:00", value: { start: "00:00", end: "09:00" } },
];
export const quietKey = (q: QuietHours) => (q ? `${q.start}-${q.end}` : "off");

/** The saved preferences (every kind on and no quiet hours until the owner changes them, which then are in `tz`). */
export function notifyPrefsOf(view: SettingsView | null, tz: string): NotifyPrefs {
  const saved = (view?.current?.notify_prefs ?? {}) as Partial<NotifyPrefs>;
  const kinds = Object.fromEntries(NOTIFY_KIND_IDS.map((k) => [k, saved.kinds?.[k] ?? true])) as Record<NotifyKind, boolean>;
  return { kinds, quiet_hours: saved.quiet_hours ?? null, tz: (saved.quiet_hours && saved.tz) || tz };
}

// ---------------------------------------------------------------- the team's rules and memory (read-only views)

export type DataFile = { path: string; size: number; updated?: string; version?: number;
  /** Settled decision's question, else the page's first level-1 heading. */
  title?: string;
  /** Host or "owner" that last changed the page. */
  by?: string;
  /** Tasks whose runs were given this page (in the prompt or via recall) or observed opening it in a tool call, newest first. */
  used?: string[];
};
export type RuleItem = { path: string; title: string; detail: string };
/** `older` is history (archived memory, older precedents, former roles): folded under one row so the files in force stay on screen. */
export type RuleGroup = { key: string; title: string; hint: string; items: RuleItem[]; older: RuleItem[] };

/** Precedents shown before the fold; the rest (hundreds of closed cards) open on demand. */
export const RECENT_PRECEDENTS = 20;
/** Archived memory: superseded entries moved out verbatim (memory/archive/, principles-archive-*.md). Never inlined into prompts. */
const isArchived = (path: string) => /archive/i.test(path);

/** The prefixes listed, in the order shown. */
export const RULE_PREFIXES = ["memory/", "knowledge/", "policies/", "decisions/closed/", "agents/"] as const;

/** Memory files about the owner; the other ones hold experience. */
const ABOUT_OWNER = /^(?:owner|principles|preferences|taste|focus)\b/i;

/** The knowledge page's groups, from what /api/files/list returned for each prefix. */
export function groupRules(lists: Record<string, DataFile[]>): RuleGroup[] {
  const md = (pre: string) => (lists[pre] ?? []).filter((f) => /\.md$/i.test(f.path));
  const day = (f: DataFile) => (f.updated ? dayKey(f.updated) : ""); // the file's own day, local like the chat
  const item = (pre: string) => (f: DataFile): RuleItem => ({ path: f.path, title: f.path.slice(pre.length).replace(/\.md$/i, ""), detail: day(f) });
  const memory = md("memory/").map(item("memory/"));
  const live = memory.filter((it) => !isArchived(it.path)), about = live.filter((it) => ABOUT_OWNER.test(it.title));
  const newest = (a: DataFile, b: DataFile) => ((b.updated ?? "") < (a.updated ?? "") ? -1 : (b.updated ?? "") > (a.updated ?? "") ? 1 : a.path < b.path ? 1 : -1);
  const decisions = md("decisions/closed/").sort(newest).map(item("decisions/closed/"));
  return [
    { key: "owner", title: L("About you", "关于你"), hint: L("Your preferences, principles and current focus. Every task gets the start of owner and focus, and looks up the rest when it fits.", "你的偏好、原则和当前重点。每个任务都会看到 owner 和 focus 的开头，其余的用得上时会查。"), items: about, older: [] },
    { key: "knowledge", title: L("Projects", "项目知识"), hint: L("Facts about one project. Work on it finds them first.", "某个项目的事实，做这个项目时优先查到。"), items: md("knowledge/").map(item("knowledge/")), older: [] },
    { key: "experience", title: L("Experience", "经验"), hint: L("Lessons from finished work. Newer ones have replaced the older ones.", "做过的工作留下的教训。更早的已经被后来的取代。"), items: live.filter((it) => !about.includes(it)), older: memory.filter((it) => isArchived(it.path)) },
    { key: "policies", title: L("Rules", "规则"), hint: L("What is allowed and what waits for you. Only you change these.", "哪些可以做、哪些要等你。只有你能改。"), items: md("policies/").map(item("policies/")), older: [] },
    { key: "decisions", title: L("Past decisions", "以前的决定"), hint: L("Settled decisions, newest first; similar questions follow them.", "已经拍板的决定，最新的在前，之后同类问题照此处理。"), items: decisions.slice(0, RECENT_PRECEDENTS), older: decisions.slice(RECENT_PRECEDENTS) },
    { key: "roles", title: L("Old notes", "以前的笔记"), hint: L("Kept from an earlier version. Looked up when a task needs them.", "旧版本留下的，任务需要时才会查。"), items: [], older: md("agents/").map(item("agents/")) },
  ].filter((g) => g.key !== "roles" || g.older.length);
}

/** The markdown body without its YAML front matter. */
export const stripFrontMatter = (s: string) => s.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");

/** A task's hard requirement as words: "os:windows" → "Windows 机器". */
export function needsLabel(needs = ""): string {
  const os: Record<string, string> = { windows: "Windows", linux: "Linux", macos: "Mac", darwin: "Mac", ios: "iOS", android: "Android" };
  const parts = needs.split(",").map((x) => x.trim()).filter(Boolean);
  const o = parts.find((x) => x.startsWith("os:"));
  if (o && parts.length === 1) return L(`${os[o.slice(3)] ?? o.slice(3)} machine`, `${os[o.slice(3)] ?? o.slice(3)} 机器`);
  return L(`A machine with ${parts.join(" + ")}`, `有 ${parts.join(" + ")} 的机器`);
}

/** The same inside a sentence: "Waiting for a machine with docker". */
export const needsWords = (needs?: string) => needsLabel(needs).replace(/^A /, "a ");

/** Not finished and not running now: queued, waiting on sub-tasks or something slow, or waiting for a machine that can run it. */
export const isQueued = (state?: string) => state === "inbox" || state === "waiting" || state === "parked" || state === "nohost";

/** A machine's line under 版本 while (and after) an update runs; `busy` while it is still on the way. */
export type UpdateLine = { text: string; tone: "muted" | "ok" | "bad" | "busy"; busy: boolean };

/** How long a machine may stay silent on an update request before it reads as not responding (old code never reports). */
const UPDATE_SILENT_MS = 3 * 60_000;
/** After this long, a finished update is history: the rows go back to showing only the commit. */
const UPDATE_SHOWN_MS = 30 * 60_000;

export function updateLine(h: HostInfo, request: string | undefined, now = Date.now()): UpdateLine | null {
  if (!request) return null;
  const age = now - Date.parse(request);
  const u = h.update?.at === request ? h.update : undefined;
  if (!u) {
    if (age > UPDATE_SHOWN_MS) return null;
    return age < UPDATE_SILENT_MS
      ? { text: L("Waiting for a reply…", "等待响应…"), tone: "busy", busy: true }
      : { text: L("No reply: it may run an old version that doesn't report progress; update it by hand on that machine once", "没有响应：可能还在运行不会汇报进度的旧版本，需要在这台机器上手动更新一次"), tone: "bad", busy: false };
  }
  const settled = ["done", "current", "failed"].includes(u.state);
  if (settled && now - Date.parse(u.ts) > UPDATE_SHOWN_MS) return null;
  switch (u.state) {
    case "updating": return { text: L("Pulling and testing the new code…", "正在拉取并测试新代码…"), tone: "busy", busy: true };
    case "waiting": return { text: `${u.detail ?? L("Restarting once running tasks finish", "等运行中的任务跑完后重启")}…`, tone: "busy", busy: true };
    case "restarting": return { text: L("Restarting…", "正在重启…"), tone: "busy", busy: true };
    case "deploying": return { text: L("Redeploying…", "正在重新发布线上…"), tone: "busy", busy: true };
    case "done": return { text: L(`Updated to ${u.detail ?? h.rev?.slice(0, 7) ?? "latest"}`, `已更新到 ${u.detail ?? h.rev?.slice(0, 7) ?? "最新"}`), tone: "ok", busy: false };
    case "current": return { text: u.detail ? L(`Up to date · ${u.detail}`, `已是最新 · ${u.detail}`) : L("Up to date", "已是最新"), tone: "ok", busy: false };
    case "failed": return { text: L(`Update failed: ${u.detail ?? "unknown reason"}`, `更新失败：${u.detail ?? "原因未知"}`), tone: "bad", busy: false };
    default: return { text: u.state, tone: "muted", busy: false };
  }
}

/** The owner's own "update all machines" click, from the confirm until the hub reports the request: `prev` is the request the status showed before. */
export type FleetRequest = { since: number; prev?: string; error?: string };

/** The button's line between the click and the machines' own progress, so it is busy (not clickable again) at once; null once the hub has the request. */
export function requestLine(req: FleetRequest | null | undefined, s: Status | null | undefined, now = Date.now()): UpdateLine | null {
  if (!req) return null;
  if (req.error) return now - req.since < UPDATE_SHOWN_MS ? { text: L(`Couldn't start the update: ${req.error}. Try again.`, `没能发起更新：${req.error}，请重试。`), tone: "bad", busy: false } : null;
  if (s?.update?.at && s.update.at !== req.prev) return null; // the hub has it: each machine's line takes over
  if (now - req.since > UPDATE_SILENT_MS) return { text: L("The primary machine hasn't picked up the request yet: check that it is online, then try again.", "主控机还没接到更新请求：请确认它在线后重试。"), tone: "bad", busy: false };
  return { text: L("Asking every machine to update…", "正在通知所有机器更新…"), tone: "busy", busy: true };
}

/** The fleet's update as one line: "正在更新 · 1/3 完成", or null when nothing is on the way. */
export function updateSummary(s: Status | null | undefined, now = Date.now()): { text: string; busy: boolean } | null {
  const lines = (s?.hosts ?? []).map((h) => updateLine(h, s?.update?.at, now)).filter((l): l is UpdateLine => !!l);
  if (!lines.length) return null;
  const done = lines.filter((l) => l.tone === "ok").length, bad = lines.filter((l) => l.tone === "bad").length;
  const busy = lines.some((l) => l.busy);
  return { text: L(`${busy ? "Updating" : "Update finished"} · ${done}/${lines.length} done${bad ? ` · ${bad} with problems` : ""}`, `${busy ? "正在更新" : "更新结束"} · ${done}/${lines.length} 完成${bad ? ` · ${bad} 台有问题` : ""}`), busy };
}
