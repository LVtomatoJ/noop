import "./test-isolation";
// noob core — shared files as the world (stigmergy; synced via the owner's Worker, src/sync.ts), task queue, agent runner, journal, memory.
import { OFFLINE_AFTER_MINUTES } from "../cloud/src/budget";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { machineName } from "./machine";
import { basename, dirname, join, relative, resolve } from "node:path";
import { AGENT, clisFor } from "./work";
import * as sync from "./sync";
import { recoverMemory, snapshotMemory } from "./integrity";
import { BUILTIN_ROUTINES } from "./builtin-routines";

/** Framework code (this repo, self-updating). */
export const CODE = resolve(import.meta.dir, "..");
/** Machine-local home: $NOOB_HOME, else the folder of an older install (~/.noop, ~/.agent-hub), else ~/.noob. */
export function homeDir(): string {
  if (process.env.NOOB_HOME) return resolve(process.env.NOOB_HOME.replace(/^~/, homedir()));
  for (const d of [".noop", ".agent-hub"]) if (existsSync(join(homedir(), d))) return join(homedir(), d);
  return join(homedir(), ".noob");
}
export const HOME_DIR = homeDir();
/** Where agents work: task worktrees and scratch. */
export const WORK_DIR = join(HOME_DIR, "work");
/** Fleet state: local mirror of the files shared by all machines through the owner's Worker (tasks, journal, decisions, agents, memory, config). */
export const DATA = resolve((process.env.HUB_DATA || join(HOME_DIR, "data")).replace(/^~/, homedir()));
export const ROOT = DATA;
export const P = (...p: string[]) => join(DATA, ...p);
// sync state (noop.toml, sync.json) lives in HOME_DIR; a custom HUB_DATA (tests, extra mirrors) keeps its own next to it
sync.initSyncData(DATA, process.env.HUB_DATA && !process.env.NOOB_HOME ? dirname(DATA) : HOME_DIR);

// ------------------------------------------------------------------ config
export type Cfg = Record<string, any>;

function merge(a: any, b: any): any {
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {}))
    out[k] = v && typeof v === "object" && !Array.isArray(v) && typeof out[k] === "object" ? merge(out[k], v) : v;
  return out;
}

/** Owner-facing text in the fleet's language: `[owner] language = "en"` in config.toml gives English, otherwise Simplified Chinese. */
export const isEnglish = (): boolean => /^en/i.test(String(loadConfig().owner?.language ?? ""));
export const L = (en: string, zh: string): string => (isEnglish() ? en : zh);

export function loadConfig(): Cfg {
  const read = (f: string) => (existsSync(P(f)) ? Bun.TOML.parse(readFileSync(P(f), "utf8")) : {});
  // noop.toml = machine-local bootstrap (Worker url + machine token), outside DATA because DATA itself comes from the Worker
  // settings.json = changes made from the UI (shared via the data repo), applied over config.toml; config.local.toml wins last
  const { autonomy: _a, gates: _g, judge: _j, clis: _c, routine: _r, discord: _d, slack, ...boot } = sync.readHubToml(); // the owner's rules are never read from there (src/guard.ts)
  if (slack) boot.slack = { app_token: slack.app_token, user_token: slack.user_token }; // of these only the tokens (docs/slack.md)
  const ui = existsSync(P("settings.json")) ? JSON.parse(readFileSync(P("settings.json"), "utf8")) : {};
  const local = read("config.local.toml") as Cfg;
  const cfg: Cfg = merge(merge(merge(boot, read("config.toml")), ui), local);
  // built-in routines (src/builtin-routines.ts) unless config.toml defines one of the same name
  cfg.routine = Array.isArray(cfg.routine) ? cfg.routine : [];
  for (const b of BUILTIN_ROUTINES) if (!cfg.routine.some((r: any) => r.name === b.name)) {
    const r: Record<string, unknown> = { ...b, builtin: true };
    if (r.agent && !existsSync(P("agents", String(r.agent)))) r.agent = "lead"; // a fleet that never had that role
    cfg.routine.push(r);
  }
  // from the UI: { routines: { <name>: { enabled, every, prompt, … } } } changes a routine of that name, or is one
  for (const r of cfg.routine) Object.assign(r, ui.routines?.[r.name] ?? {}, r.kind === "learn" ? { agent: "apprentice" } : {}); // learning always ran as that role
  for (const [name, r] of Object.entries<any>(ui.routines ?? {}))
    if (r?.every && r?.prompt && !r.removed && !cfg.routine.some((x: any) => x.name === name)) cfg.routine.push({ ...r, name, custom: true });
  cfg.notify ??= {};
  // the owner's own Cloudflare hub (noob cloud deploy) is the fixed address for clients and workers,
  // overriding any legacy LAN [server].url left in config.toml from initial setup unless pinned in config.local.toml
  if (cfg.cloud?.url) {
    cfg.server ??= {};
    if (!local.server?.url) cfg.server.url = cfg.cloud.url;
    if (!local.server?.public_url) cfg.server.public_url = cfg.cloud.url;
  }
  // public hub URL published by the primary's tunnel (fleet/hub.json) → workers and push links use it unless pinned locally
  if (existsSync(P("fleet", "hub.json"))) try {
    const { url } = JSON.parse(readFileSync(P("fleet", "hub.json"), "utf8"));
    cfg.server ??= {};
    if (url && !cfg.server.url) cfg.server.url = url;
    if (url && !cfg.server.public_url) cfg.server.public_url = url;
  } catch {}
  const envMap: Record<string, string> = {
    slack_bot_token: "HUB_SLACK_BOT_TOKEN", slack_channel: "HUB_SLACK_CHANNEL", slack_webhook: "HUB_SLACK_WEBHOOK",
    discord_bot_token: "HUB_DISCORD_BOT_TOKEN", discord_channel: "HUB_DISCORD_CHANNEL", discord_webhook: "HUB_DISCORD_WEBHOOK",
  };
  for (const [k, env] of Object.entries(envMap)) if (process.env[env]) cfg.notify[k] = process.env[env];
  return cfg;
}

export const hostName = (cfg: Cfg): string =>
  process.env.HUB_HOST || cfg.host?.name || machineName();

export const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD local
export const hhmm = () => new Date().toLocaleTimeString("sv-SE").slice(0, 5);
/** "11:08" for any UTC timestamp, in this machine's time zone: stored in UTC, read by people in local time. */
export const hm = (at: string | number | Date = new Date()) => new Date(at).toLocaleTimeString("sv-SE", { hour12: false }).slice(0, 5);
/** This machine's zone name, for prompts and labels ("Asia/Shanghai"). */
export const localTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

// ------------------------------------------------------------------ data sync (src/sync.ts)
// All data mutations are serialized so parallel workers in one daemon never race on the mirror.
let chain: Promise<unknown> = Promise.resolve();
export function locked<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

export const hasRemote = async () => (await sync.syncMode()) === "remote";

export const pull = (opts?: Parameters<typeof sync.pull>[0]) => locked(() => _pull(opts));
/** Apply remote changes to DATA (remote wins on paths edited on both sides, except mergeable appends). */
export const _pull = (opts?: Parameters<typeof sync.pull>[0]): Promise<boolean> => { beforeSync(); return sync.pull(opts); };

/** Commit every local change via the Worker's compare-and-swap; false if we lost a race (or are offline). */
export const commitPush = (msg: string, opts?: { force?: boolean }) => locked(() => _commitPush(msg, opts));
export const _commitPush = (msg: string, opts?: { force?: boolean }): Promise<boolean> => { beforeSync(); return sync.commitPush(msg, opts); };
/** Runs before every sync (src/guard.ts undoes what an agent changed in the owner's rules). */
let beforeSync = () => {};
export const setBeforeSync = (fn: () => void) => { beforeSync = fn; };

/** Discard local edits and re-pull. */
export const resetToUpstream = () => sync.resetToUpstream();

// ------------------------------------------------------------------ markdown docs w/ front-matter
export type Doc = { meta: Record<string, string>; body: string };

export function readDoc(path: string): Doc {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

/** Model output is untrusted: a field the spec says is a string can arrive as a number, object or nothing at all.
 *  Coerce at the door so one malformed field cannot abort a whole run (it used to take the daemon down). */
export const asText = (v: unknown): string =>
  typeof v === "string" ? v : v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

export function writeDoc(path: string, meta: Record<string, string | undefined>, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  const head = Object.entries(meta).filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${String(v).replace(/\n/g, " ")}`).join("\n");
  writeFileSync(path, `---\n${head}\n---\n${asText(body).trimEnd()}\n`);
}

export const list = (dir: string, re = /\.md$/) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => join(dir, f)) : [];

/** "…/decisions/open/D-0001.md" → "D-0001". Always use this (not split("/")): on Windows list() returns
 *  backslash paths, so splitting on "/" yields the whole path — that silently broke every chat reply to a card. */
export const fileId = (path: string) => (path.split(/[\\/]/).pop() ?? path).replace(/\.md$/, "");

/** Non-primary hosts mint IDs with a host letter (T-M0001) so two machines never create the same ID. */
let idTag = "";
export const setIdTag = (tag: string) => { idTag = tag; };

export function nextId(prefix: string, dir: string): string {
  let max = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      const m = e.name.match(new RegExp(`^${prefix}-${idTag}(\\d+)`));
      if (m) max = Math.max(max, +m[1]);
    }
  };
  if (existsSync(dir)) walk(dir);
  // the local mirror can lag other hosts: never hand out an id whose file already exists in any state folder
  const taken = (id: string) => existsSync(dir) && readdirSync(dir, { withFileTypes: true })
    .some((e) => e.isDirectory() ? existsSync(join(dir, e.name, `${id}.md`)) : e.name === `${id}.md`);
  let n = max + 1;
  while (taken(`${prefix}-${idTag}${String(n).padStart(4, "0")}`)) n++;
  return `${prefix}-${idTag}${String(n).padStart(4, "0")}`;
}

/**
 * Whether `host` is the fleet's primary (runs routines, the judge, the server, mints untagged ids). Named by
 * [fleet] primary; with none named, a host is the primary only while it is alone: once another host's heartbeat
 * is in the data, it is a worker, so a machine that joined before its config synced never takes over.
 */
export function isPrimary(cfg: Cfg, host = hostName(cfg)): boolean {
  if (cfg.fleet?.primary) return cfg.fleet.primary === host;
  return !list(P("fleet", "hosts"), /\.json$/).some((p) => basename(p, ".json") !== host);
}

/** Automatic cloud deployment can run on a credentialed host without moving fleet coordination. */
export function isCloudDeployHost(cfg: Cfg, host = hostName(cfg)): boolean {
  const deployHost = String(cfg.cloud?.deploy_host ?? "").trim();
  return deployHost ? deployHost === host : isPrimary(cfg, host);
}

/** Id tag for a host: "" on the primary, else [host].id_tag or the host name's first letter, upper-cased. */
export function idTagFor(cfg: Cfg, host: string): string {
  if (isPrimary(cfg, host)) return "";
  return String(cfg.host?.id_tag ?? (host.replace(/[^a-z]/gi, "").charAt(0) || "W")).toUpperCase();
}

// ------------------------------------------------------------------ tasks
export type TaskOpts = {
  agent?: string; cli?: string; host?: string; requires?: string; soft_pins?: string; prefer?: string; weight?: string; repo?: string; priority?: string; source?: string;
  /** The projects whose autonomy level counts (kept as `gate_channels`), where that is not simply the task's: a run may file its follow-up under any project, not start it under that one's level. */
  gate?: string;
  propose?: boolean;
  extra?: Record<string, string>;
};

/** Agent CLIs Noob can run tasks on. */
export const AGENT_CLIS = ["claude", "codex", "agy"] as const;
export type AgentCli = (typeof AGENT_CLIS)[number];
export const isAgentCli = (c: unknown): c is AgentCli => typeof c === "string" && (AGENT_CLIS as readonly string[]).includes(c);

/** Plain-word capability tags every host and planner shares. Detected ones are found on the machine; the rest only the owner
 *  sets (Settings → Machines, `fleet.host_tags`). Tasks name them in `requires`, e.g. "android" or "os:windows|windows-vm". */
export const TAG_GLOSSARY: Record<string, string> = {
  android: "Android emulator (adb + an AVD) for running and screenshotting Android builds",
  ios: "Xcode with iOS simulators for iOS builds, runs and screenshots",
  xcode: "Xcode installed (macOS/iOS builds, signing)",
  docker: "Docker available",
  "windows-vm": "a Windows guest on this machine for Windows builds and tests",
  bench: "quiet machine reserved for performance benchmarks",
  gpu: "real GPU and display for rendering / frame-rate measurement",
  appstore: "signed in to upload to App Store Connect",
};
/** Common spellings a model or person invents for a tag, so a task asking for "os:android" still finds the Android host. */
const TAG_ALIASES: Record<string, string> = {
  "os:android": "android", "android-emulator": "android", emulator: "android",
  "os:ios": "ios", "ios-simulator": "ios", simulator: "ios", "cli:xcodebuild": "xcode",
  "windows": "os:windows|windows-vm", "os:windows": "os:windows|windows-vm",
  macos: "os:macos", mac: "os:macos", osx: "os:macos", darwin: "os:macos", "os:mac": "os:macos", "os:darwin": "os:macos",
  linux: "os:linux",
};
/** Rewrites each requirement through the alias table ("os:android" → "android"); unknown words stay as written. */
export function normalizeRequires(req?: string): string {
  return [...new Set((req ?? "").split(",").map((r) => r.trim()).filter(Boolean)
    .map((r) => [...new Set(r.split("|").flatMap((x) => {
      const w = x.trim(), low = w.toLowerCase();
      return (TAG_ALIASES[low] ?? (w.startsWith("host:") ? w : low)).split("|"); // tags are lowercase; host names keep their case
    }))].join("|")))].join(",");
}
const tagWord = (t: unknown) => String(t ?? "").trim().toLowerCase().replace(/[^a-z0-9:._|-]/g, "").slice(0, 32);
/** The owner's tags for one machine (`fleet.host_tags`, settable from the app). A leading "-" hides a detected tag. */
export const ownerTags = (cfg: Cfg, host: string): string[] => {
  const v = cfg.fleet?.host_tags?.[host];
  return (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\s,]+/) : []).map(tagWord).filter(Boolean);
};
let detected: { at: number; tags: string[] } | null = null;
/** Tags found on this machine, re-checked every 10 minutes (installing Xcode or an emulator shows up without a restart). */
export function detectedTags(): string[] {
  if (detected && Date.now() - detected.at < 600_000) return detected.tags;
  const tags: string[] = [];
  try {
    const home = homedir();
    if (process.platform === "darwin" && Bun.which("xcodebuild") && existsSync("/Applications/Xcode.app")) tags.push("xcode", "ios");
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
      || [join(home, "Library/Android/sdk"), join(home, "Android/Sdk"), join(home, "AppData/Local/Android/Sdk")].find(existsSync);
    const avd = process.env.ANDROID_AVD_HOME || join(home, ".android", "avd");
    if ((Bun.which("emulator") || (sdk && existsSync(join(sdk, "emulator")))) && existsSync(avd) && readdirSync(avd).some((f) => f.endsWith(".avd"))) tags.push("android");
    if (Bun.which("docker")) tags.push("docker");
  } catch {}
  detected = { at: Date.now(), tags };
  return tags;
}

/** Capabilities of this machine: os:<linux|macos|windows>, host:<name>, detected tags (android, ios…), config [host].caps,
 *  and the owner's tags for it; "-tag" in the owner's list removes a detected one that is wrong. */
export function hostCaps(cfg: Cfg): string[] {
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  const clis = [...AGENT_CLIS, "gh", "cargo", "bun", "node"].filter((c) => Bun.which(c)).map((c) => `cli:${c}`);
  const owner = ownerTags(cfg, hostName(cfg));
  const hidden = owner.filter((t) => t.startsWith("-")).map((t) => t.slice(1));
  const extra = [...detectedTags(), ...(cfg.host?.caps ?? []), ...owner.filter((t) => !t.startsWith("-"))].filter((t) => !hidden.includes(t));
  return [...new Set([`os:${os}`, `host:${hostName(cfg)}`, `arch:${process.arch}`, ...clis, ...extra])];
}

/** One requirement; "a|b" means either cap will do (e.g. cli:bun|cli:node). */
export const capOk = (req: string, caps: string[]) => req.split("|").some((r) => caps.includes(r.trim()));

/** The first requirement no known host satisfies, all of them ("a+b") when each has a host but no single host has the set,
 *  or "" when the fleet cannot establish a missing capability. */
export function unrunnableReason(reqs: string[], hostCapsList: string[][]): string {
  if (!hostCapsList.length) return "";
  const norm = normalizeRequires(reqs.join(",")).split(",").filter(Boolean);
  return norm.find((r) => !hostCapsList.some((caps) => capOk(r, caps)))
    ?? (hostCapsList.some((caps) => norm.every((r) => capOk(r, caps))) ? "" : norm.join("+"));
}

/** Why no machine in `hosts` can take a task, for the owner: the tags nobody has, or which machine has which part of the
 *  set. "" when one of them, online or not, can. */
export function whyUnservable(meta: Record<string, string>, hosts: Pick<HostBeat, "host" | "caps">[]): string {
  if (!hosts.length || hosts.some((h) => matches(meta, h.caps))) return "";
  const reqs = taskReqs(meta);
  const having = (r: string) => hosts.filter((h) => capOk(r, h.caps)).map((h) => h.host);
  const nobody = reqs.filter((r) => !having(r).length);
  return nobody.length
    ? L(`no machine has ${nobody.map((r) => `"${r}"`).join(", ")}`, `没有机器带${nobody.map((r) => `「${r}」`).join("、")}标签`)
    : L(`no single machine has all of ${reqs.map((r) => `"${r}" (${having(r).join(", ")})`).join(", ")}`,
      `没有一台机器同时带${reqs.map((r) => `「${r}」（${having(r).join("、")}）`).join("和")}`);
}

/** Toolchain a repo needs, read from its manifest files. Empty when the repo dir is not on this machine. */
export function repoRequires(repo?: string): string[] {
  if (!repo) return [];
  const dir = resolve(repo.replace(/^~/, homedir()));
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  if (existsSync(join(dir, "Cargo.toml"))) out.push("cli:cargo");
  if (existsSync(join(dir, "package.json"))) out.push("cli:bun|cli:node");
  return out;
}

/** Everything a task needs of its machine: its tags, its host, and what its local repo needs. */
const taskReqs = (meta: Record<string, string>): string[] =>
  [meta.requires, meta.host && meta.host !== "any" ? `host:${meta.host}` : "", ...repoRequires(meta.repo)]
    .join(",").split(",").map((s) => s.trim()).filter(Boolean);

/** A task matches if every comma-separated requirement is in the host's caps (plus what its local repo needs). */
export const matches = (meta: Record<string, string>, caps: string[]): boolean => taskReqs(meta).every((r) => capOk(r, caps));

/** Hook set by the CLI so core stays free of policy imports. */
export let approvalGate: (source: string, channels?: string, filed?: string) => boolean = () => false;
export const setApprovalGate = (fn: typeof approvalGate) => { approvalGate = fn; };

/** Like asText, for the option fields of a task made from model output: absent stays absent, and a list (an agent
 *  told "leave requires empty" sent `[]`) joins into the comma-separated form the card stores. */
export const optText = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : Array.isArray(v) ? v.map(asText).join(",") : asText(v);

export function newTask(title: string, body = "", o: TaskOpts = {}): string {
  title = asText(title);
  body = asText(body);
  // followups are model-written JSON, so any of these can arrive as a list or a number instead of a string
  const requires = normalizeRequires(optText(o.requires)), repo = optText(o.repo);
  const id = nextId("T", P("tasks"));
  // work the owner asked for (directly or via a delegated parent) never needs re-approval
  const ask = o.extra?.origin !== "owner" && ("gate" in o ? approvalGate(o.source ?? "owner", o.gate, optText(o.extra?.channels) ?? "") : approvalGate(o.source ?? "owner", optText(o.extra?.channels)));
  const folder = o.propose || ask ? "proposed" : o.extra?.after_run ? "waiting" : "inbox";
  writeDoc(P("tasks", folder, `${id}.md`), {
    id, title, agent: optText(o.agent) || AGENT, cli: o.cli ?? "auto", host: optText(o.host) ?? "any",
    // stored at creation so hosts without the repo checked out still know what it needs
    requires: [...new Set([...(requires ?? "").split(","), ...repoRequires(repo)].map((x) => x.trim()).filter(Boolean))].join(","), prefer: o.prefer ?? "", weight: o.weight ?? "normal", repo: repo ?? "", priority: optText(o.priority) ?? "normal", source: o.source ?? "owner",
    created: now(), ...("gate" in o ? { gate_channels: o.gate ?? "" } : {}), ...(o.extra ?? {}),
  }, body || title);
  return id;
}

export const which = (bin: string) => Bun.which(bin) !== null;

/** The argv to spawn for `cmd`. On Windows an npm-installed CLI (`codex`) is a `.cmd` shim, and Bun refuses to pass an
 *  argument holding `"` (the TOML strings of `-c approval_policy="never"` or an MCP server) through cmd.exe, so every
 *  Codex run crashed before it started. Run the shim's Node entry point directly instead; anything else is unchanged. */
export function unshim(cmd: string[], platform: string = process.platform, find: (bin: string) => string | null = Bun.which): string[] {
  if (platform !== "win32" || !cmd.length) return cmd;
  const bin = find(cmd[0]!);
  if (!bin || !/\.(cmd|bat)$/i.test(bin)) return cmd;
  let text = "";
  try { text = readFileSync(bin, "utf8"); } catch { return cmd; }
  const entry = text.match(/"%(?:dp0%|~dp0)\\?([^"%]+\.[cm]?js)"/i)?.[1];
  if (!entry) return cmd;
  const dir = dirname(bin);
  const node = existsSync(join(dir, "node.exe")) ? join(dir, "node.exe") : find("node") ?? "node";
  return [node, join(dir, entry), ...cmd.slice(1)];
}

/** Which CLI runs a task, strongest first:
 *  1. a CLI pinned on the task itself (`noob add --cli …`, a routine's `cli`): the owner naming one for this task;
 *  2. the owner's list for this automation or project (work.ts clisFor): policy for that work, not a suggestion;
 *  3. `cli_hint`, what the planner (an AI call, see planInbox) suggested for this task — a hint, so it may not
 *     override policy. It used to be written into `cli`, which made every planned task look owner-pinned;
 *  4. otherwise either CLI, Claude first.
 *  The owner's list is checked before the hint on purpose: work set to codex-only in the app must not have that
 *  silently undone by the planner picking Claude for a task it calls "hard". */
export function allowedClis(meta: Record<string, string>, cfg: Cfg): string[] {
  if (meta.cli && meta.cli !== "auto") return [meta.cli];
  const set = clisFor(meta, cfg);
  if (set) return set;
  if (isAgentCli(meta.cli_hint)) return [meta.cli_hint];
  const pref = Array.isArray(cfg.clis?.preference) ? cfg.clis.preference.filter(isAgentCli) : [];
  return pref.length ? pref : [...AGENT_CLIS];
}

/** What the planner may write back about the CLI: only a `cli_hint`, and only when the task is not pinned and the owner
 *  set no list for its work (`set`) — either of those would overrule the suggestion anyway.
 *  `available` is the set of CLIs installed on some online host (see fleetClis): a hint naming a CLI no machine has
 *  would narrow allowedClis to a CLI nobody can run, and the task would sit in the inbox forever. */
export function cliHintPatch(meta: Record<string, string>, set: unknown, suggestion: unknown, available: string[]): Record<string, string> {
  const pinned = meta.cli && meta.cli !== "auto";
  const hint = isAgentCli(suggestion) ? suggestion : "";
  if (pinned || (Array.isArray(set) && set.length) || !hint || !available.includes(hint)) return {};
  return { cli_hint: hint };
}

/** The CLI a community/DM watch task (Settings → Slack / Discord `cli`) runs on: an agent CLI, or "auto" (the
 *  member's own policy). A setting, so the owner can move the watches between models without a code change. */
export const watchCli = (v: unknown): string => (isAgentCli(v) ? v : "auto");

/** How a CLI is called in the app and in notices. */
export const cliName = (cli: string) => (cli === "claude" ? "Claude" : cli === "codex" ? "Codex" : cli === "agy" ? "Antigravity" : cli);

/** The agent CLIs installed on at least one of these hosts, read from their `cli:*` caps. */
export function fleetClis(caps: string[][]): string[] {
  return [...AGENT_CLIS].filter((c) => caps.some((cs) => cs.includes(`cli:${c}`)));
}

/** May quota/login failover switch this task to `cli`? Not when the owner pinned one runner for this retry, or when the
 *  owner's list for this work leaves that CLI out: work set to ["claude"] waits for Claude instead of silently running on
 *  Codex. Without a list any CLI may take over. */
export function failoverAllowed(meta: Record<string, string>, cfg: Cfg): (cli: string) => boolean {
  if (meta.cli_restore !== undefined && meta.cli && meta.cli !== "auto") return (cli) => cli === meta.cli;
  const set = clisFor(meta, cfg);
  return (cli) => !set || set.includes(cli);
}

export function chooseCli(meta: Record<string, string>, cfg: Cfg): string | null {
  return allowedClis(meta, cfg).find(which) ?? null;
}

// ------------------------------------------------------------------ fleet presence (heartbeats)
/** A coordinator can keep scheduling and judging without claiming any work. */
export const workerDisabled = (cfg: Cfg): boolean =>
  (cfg.host?.max_parallel ?? 1) <= 0;

export type HostBeat = { host: string; caps: string[]; seen: string; busy: number; version: string; stats?: any;
  /** How many tasks it may run at once, and how many more it would take now. */ slots?: number; free?: number;
  /** True when this host has disabled task execution; older heartbeats omit it. */ worker_disabled?: boolean;
  /** The noob code this host runs: its commit and that commit's page. */ rev?: string; rev_url?: string;
  /** Its private IPv4 address on the local network; absent when none can be found. */ lan?: string;
  /** How this host is doing with the owner's latest "update every machine". */ update?: UpdateState;
  /** Per running task: when its agent last showed a sign of life and what it was doing. */ activity?: Record<string, Activity>;
  /** Its AI accounts: how each signs in, as whom, its state, and which one runs next (src/accounts.ts accountsInfo). */ accounts?: unknown[] };

/** A running agent's latest sign of life and what it is doing. */
export type Activity = { at: string; /** When the agent last read a message the owner sent into the run. */ heard?: string; step?: string; command?: string; steps: number;
  /** The model actually answering (Claude reports it in its stream; Codex: the one it was started with). */ model?: string;
  plan?: PlanItem[]; findings?: { at: string; text: string }[] };
export type PlanItem = { text: string; state: "done" | "active" | "todo"; at?: string };
/** This process's running agents (written by runAgent, published in the heartbeat). */
export const agentActivity = new Map<string, Activity>();

/** One host's progress on an update request (`at` names the request), shown per machine in Settings › 版本. */
export type UpdateState = {
  at: string; ts: string;
  state: "updating" | "waiting" | "restarting" | "deploying" | "done" | "current" | "failed";
  detail?: string;
  /** The commit it ran when the update started (a restart onto another commit means it updated). */ from?: string;
};
const STARTED = Date.now();
const UPDATE_STATE = () => join(HOME_DIR, "update-state.json"); // machine-local: survives the restart it reports on
export function setUpdateState(u: Omit<UpdateState, "ts">) {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(UPDATE_STATE(), JSON.stringify({ ...u, ts: now() }, null, 2));
}
/** This host's update progress; a restart that finished turns "restarting" into "done" (or "failed" on the same commit). */
export function updateState(): UpdateState | undefined {
  let u: UpdateState;
  try { u = JSON.parse(readFileSync(UPDATE_STATE(), "utf8")); } catch { return undefined; }
  // written by the process before this one: the restart it waited for has happened
  if ((u.state === "restarting" || u.state === "waiting") && Date.parse(u.ts) < STARTED) {
    const rev = runningRev().rev;
    if (rev && rev !== u.from) setUpdateState({ at: u.at, state: "done", detail: rev.slice(0, 7), from: u.from });
    else setUpdateState({ at: u.at, state: "failed", detail: L("Still on the old code after restart", "重启后仍是旧代码"), from: u.from });
    return updateState();
  }
  return u;
}

/** The commit of the code this process runs (read once: an update restarts the daemon) and its GitHub page. */
let codeRev: { rev?: string; rev_url?: string } | undefined;
export function runningRev(): { rev?: string; rev_url?: string } {
  if (codeRev) return codeRev;
  const git = (...a: string[]) => { try { return Bun.spawnSync(["git", "-C", CODE, ...a], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim(); } catch { return ""; } };
  const rev = git("rev-parse", "HEAD") || undefined;
  const repo = git("remote", "get-url", "origin").match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?$/)?.[1];
  return (codeRev = { rev, rev_url: rev && repo ? `https://github.com/${repo}/commit/${rev}` : undefined });
}

/** The owner's "update every machine" (fleet/update.json, synced): each host updates once per request. */
export const UPDATE_REQUEST = () => P("fleet", "update.json");

type Iface = { address: string; family: string | number; internal: boolean };
/** Virtual adapters whose private addresses are not the machine's LAN address (VPN, proxy TUN, containers, VMs). */
const VIRTUAL_IFACE = /^(utun|tun|tap|wg|tailscale|zt|docker|br-|veth|virbr|vmnet|vboxnet|bridge|llw|awdl|anpi|ap\d|lo|vEthernet)/i;
const isPrivateV4 = (a: string) => /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
/** The machine's private IPv4 on its local network: ignores loopback, link-local, VPN/proxy tunnels (198.18.x, 100.64.x)
 *  and container/VM bridges; prefers wired/Wi-Fi adapters (en*, eth*, wl*). Undefined when nothing qualifies. */
export function lanAddress(ifaces: Record<string, Iface[] | undefined> = networkInterfaces()): string | undefined {
  const found = Object.entries(ifaces).flatMap(([name, list]) =>
    VIRTUAL_IFACE.test(name) ? [] : (list ?? []).filter((i) => (i.family === "IPv4" || i.family === 4) && !i.internal && isPrivateV4(i.address))
      .map((i) => ({ name, address: i.address })));
  const physical = (n: string) => /^(en|eth|wl|Ethernet|Wi-?Fi)/i.test(n) ? 0 : 1;
  return found.sort((a, b) => physical(a.name) - physical(b.name) || a.name.localeCompare(b.name, "en", { numeric: true }))[0]?.address;
}

let beatAccounts: ((cfg: Cfg) => unknown[]) | null = null;
/** accounts.ts imports core, so it hands its reporter in instead of being imported here. */
export const setBeatAccounts = (fn: (cfg: Cfg) => unknown[]) => { beatAccounts = fn; };

/** The heartbeat's `seen` is stamped in the server's time: other machines judge "online" by it, and a machine with a
 *  wrong clock otherwise drops off the fleet while it runs (T-12561). */
export function heartbeat(cfg: Cfg, busy: number, stats?: unknown, cap?: { slots: number; free: number }) {
  let accounts: unknown[] | undefined;
  try { accounts = beatAccounts?.(cfg); } catch {}
  const host = hostName(cfg);
  const f = P("fleet", "hosts", `${host}.json`);
  mkdirSync(dirname(f), { recursive: true });
  const hasAccount = !accounts || accounts.some((a) => (a as { active?: boolean }).active);
  const slots = cap ? { slots: cap.slots, free: hasAccount ? cap.free : 0 } : {};
  writeFileSync(f, JSON.stringify({ host, caps: hostCaps(cfg), seen: new Date(Date.now() + sync.clockSkewMs()).toISOString().replace(/\.\d+Z$/, "Z"), busy, version: "1", worker_disabled: workerDisabled(cfg) || undefined, stats, ...slots, ...runningRev(), lan: lanAddress(), update: updateState(), activity: agentActivity.size ? Object.fromEntries(agentActivity) : undefined, accounts } satisfies HostBeat, null, 2));
}

/** Caps of every machine that has ever written a heartbeat. Offline hosts stay listed, so a routine pinned to a
 *  capability only they have (a Linux build host that is asleep) is not mistaken for one nobody can satisfy. */
export const knownHostCaps = (): string[][] => knownHosts().map((h) => h.caps);
const knownHosts = (): HostBeat[] => list(P("fleet", "hosts"), /\.json$/).map((p) => ({ caps: [], ...JSON.parse(readFileSync(p, "utf8")) }) as HostBeat);
/** Every known machine that runs tasks, online or not. */
export const knownWorkers = (): HostBeat[] => knownHosts().filter((h) => !h.worker_disabled);

export function onlineHosts(cfg: Cfg): HostBeat[] {
  // heartbeats go up lazily (LAZY_PUSH_MS), so a shorter window would flap machines offline
  const staleMs = Math.max(cfg.fleet?.offline_after_minutes ?? 0, OFFLINE_AFTER_MINUTES) * 60_000;
  return list(P("fleet", "hosts"), /\.json$/).map((p) => JSON.parse(readFileSync(p, "utf8")) as HostBeat)
    .filter((h) => Date.now() - Date.parse(h.seen) < staleMs);
}

/** When each host last sent a heartbeat, online or not (ms). */
export const lastSeen = (): Map<string, number> =>
  new Map(list(P("fleet", "hosts"), /\.json$/).map((p) => JSON.parse(readFileSync(p, "utf8")) as HostBeat).map((h) => [h.host, Date.parse(h.seen)]));

/** Online hosts with task execution enabled. Use the local config even if our last heartbeat is stale. */
export function onlineWorkers(cfg: Cfg): HostBeat[] {
  const local = hostName(cfg);
  return onlineHosts(cfg).filter((h) => h.host === local ? !workerDisabled(cfg) : !h.worker_disabled);
}

const reqList = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

/** Should this host leave the task for a preferred, currently-online host? */
function yieldToPreferred(meta: Record<string, string>, caps: string[], cfg: Cfg): boolean {
  const prefer = reqList(meta.prefer);
  if (!prefer.length || prefer.every((r) => caps.includes(r))) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  if (Date.now() - Date.parse(meta.created) > waitMs) return false; // waited long enough
  return onlineHosts(cfg).some((h) => h.host !== hostName(cfg) && prefer.every((r) => h.caps.includes(r)));
}

/** The owner's machine priority (`fleet.host_priority`, e.g. { "omarchy-lb": 10, "macbook": -5 }; settable from settings.json).
 *  Higher goes first; unlisted machines are 0. It only orders machines that can all run a task: `requires` / `host:` pins
 *  and the task's own `prefer` still win. */
export const hostPriority = (cfg: Cfg, host: string): number => Number(cfg.fleet?.host_priority?.[host] ?? 0) || 0;

/** Device condition: an online machine counts as free for more work only with CPU and memory headroom. */
export const hostHasRoom = (h: HostBeat): boolean => {
  const s = h.stats;
  if (!s) return h.busy === 0;
  return heartPressure(s) < 0.75 && (s.memFreePct == null || s.memFreePct >= 15) && (s.diskFreeGB == null || s.diskFreeGB >= 5);
};

/** Leave the task for a higher-priority online machine that can run it and has room. Like `prefer`, the wait lapses after
 *  `prefer_wait_minutes`, so a busy or broken preferred machine never holds the queue. */
function yieldToPriority(meta: Record<string, string>, cfg: Cfg): boolean {
  const table = cfg.fleet?.host_priority;
  if (!table || !Object.keys(table).length) return false;
  const waitMs = (cfg.fleet?.prefer_wait_minutes ?? 10) * 60_000;
  const since = Date.parse(meta.planned || meta.created);
  if (!Number.isNaN(since) && Date.now() - since > waitMs) return false;
  const me = hostName(cfg), mine = hostPriority(cfg, me), prefer = reqList(meta.prefer);
  return onlineHosts(cfg).some((h) => h.host !== me && hostPriority(cfg, h.host) > mine && matches(meta, h.caps)
    && prefer.every((r) => h.caps.includes(r)) && hostHasRoom(h));
}

/** A host's CPU pressure as its heartbeat reports it (0-1): measured utilisation when known, else load/cores. */
const heartPressure = (s: any): number => (s?.cpuBusyPct == null ? (s?.loadRatio ?? 0) : s.cpuBusyPct / 100);

/** Heavy work goes to the least-loaded capable online host. When no host has heavy headroom the copy waits forever
 *  and nothing says so: evolve-deep T-0032 sat 9h behind the 25% free-memory gate on the only online host, which sat
 *  at 17% of 24 GB. Like yieldToPreferred, that gate lapses after `heavy_wait_minutes` — memory only: the CPU side
 *  still holds, and allowedParallel already refuses to dispatch anything below the hard memory floor. */
function yieldHeavy(meta: Record<string, string>, cfg: Cfg, myLoad: number, heavyOk: boolean): boolean {
  if (meta.weight !== "heavy") return false;
  if (!heavyOk) {
    const created = Date.parse(meta.created ?? "");
    if (Number.isNaN(created) || Date.now() - created < (cfg.resources?.heavy_wait_minutes ?? 60) * 60_000) return true;
    return myLoad >= (cfg.resources?.heavy_max_load ?? 0.5); // never start heavy work on a saturated host
  }
  const me = hostName(cfg);
  return onlineHosts(cfg).some((h) => h.host !== me && matches(meta, h.caps) && h.stats
    && heartPressure(h.stats) + 0.2 < myLoad && h.busy === 0);
}

/** `weight: exclusive` starts only on a host with 0 running tasks, and while it runs the host starts nothing else (see
 *  `exclusiveRunning`). Anti-starvation is kept simple and priority-based: when the best candidate this host could run is
 *  exclusive and the host is busy, the host starts nothing and drains; a lower-ranked exclusive task never holds the
 *  queue, it waits behind the others like any task.
 *  A task that requires `bench` is NOT exclusive any more (T-15718): it held the host for its whole run while it mostly
 *  read code and built, and every Linux/Windows-VM task queued behind it. Bench tasks run one at a time per host
 *  (`benchRunning`, so measurements never overlap, T-13698) beside ordinary tasks, and isolate each measurement with
 *  `noob bench -- <cmd>` (src/bench.ts), which pauses the other agents for that command only. */
export const isExclusive = (meta: Record<string, string>): boolean => meta.weight === "exclusive";

/** A measurement task: needs the quiet `bench` host and runs one at a time there. */
export const isBench = (meta: Record<string, string>): boolean => reqList(meta.requires).includes("bench");

/** The bench task currently running on this host, if any: no second one starts beside it. */
export function benchRunning(host: string, ids?: Set<string>): string | null {
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const m = readDoc(p).meta;
    if (m.claimed_by === host && isBench(m) && (!ids || ids.has(m.id))) return m.id;
  }
  return null;
}

/** The exclusive task currently running on this host, if any (the tick loop starts nothing else while it runs). */
export function exclusiveRunning(host: string, ids?: Set<string>): string | null {
  for (const p of list(P("tasks", "active"), /^T-.*\.md$/)) {
    const m = readDoc(p).meta;
    if (m.claimed_by === host && isExclusive(m) && (!ids || ids.has(m.id))) return m.id;
  }
  return null;
}

/** `canStart` is asked last, for a task that passes every other gate: the daemon passes "this host has a usable account
 *  for it" (accounts.ts taskAccount), so a task no account here can run now stays in the inbox for another host instead
 *  of being claimed and put back — each such round trip is two commits to the Durable Object. */
export function pickTask(cfg: Cfg, myLoad = 0, heavyOk = true, running = 0, canStart: (meta: Record<string, string>) => boolean = () => true, benchBusy = false): string | null {
  const caps = hostCaps(cfg);
  const rank: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
  const cands = list(P("tasks", "inbox"), /^T-.*\.md$/)
    .map((p) => ({ p, m: readDoc(p).meta }))
    // the planner decides where a task runs first; unplanned tasks wait for it (at most plan_wait_minutes)
    .filter(({ m }) => (m.planned || Date.now() - Date.parse(m.created ?? "") > (cfg.fleet?.plan_wait_minutes ?? 3) * 60_000) && matches(m, caps) && chooseCli(m, cfg) && !yieldToPreferred(m, caps, cfg) && !yieldToPriority(m, cfg) && !yieldHeavy(m, cfg, myLoad, heavyOk) && !(benchBusy && isBench(m)) && canStart(m))
    .sort((a, b) => (rank[a.m.priority] ?? 2) - (rank[b.m.priority] ?? 2) || a.p.localeCompare(b.p));
  const top = cands[0];
  if (!top) return null;
  if (running > 0 && isExclusive(top.m)) return null; // drain this host for the waiting exclusive task
  return (running > 0 ? cands.find(({ m }) => !isExclusive(m)) : top)?.p ?? null;
}

/** Move inbox → active and push. The Worker's compare-and-swap commit is the distributed lock between machines. */
export const claim = (path: string, host: string) => locked(() => _claim(path, host));
async function _claim(path: string, host: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path);
  const { meta, body } = readDoc(path);
  const dest = P("tasks", "active", `${meta.id}.md`);
  writeDoc(dest, { ...meta, parked: undefined, unservable_since: undefined, claimed_by: host, started: now(), host_caps: hostCaps(loadConfig()).join(",") }, body);
  unlinkSync(path);
  if (await _commitPush(`[${host}] claim ${meta.id}: ${meta.title}`)) {
    // The winner may have claimed the task and already moved it on (waiting, done). The commit then conflicts only on the
    // queued copy we both deleted, the pull drops our claim, and the retry has nothing left to send: true without a claim.
    // The task is the winner's: starting it crashed the worker, and putting it back would run it twice.
    return existsSync(dest) && readDoc(dest).meta.claimed_by === host ? dest : null;
  }
  // undo only our claim (other pending local results stay queued); after a lost race the pull already applied the winner
  sync.revertLocal([relative(DATA, dest), relative(DATA, path)]);
  // A claim of ours restored from the sync base is a stale copy: its delete never reached the Worker, so the base still
  // holds it. Keeping it makes the reaper fire on every tick and rewrite the requeued copy from it, resetting the
  // attempt and stall counters. A lost race restores the winner's claim instead, which names another host (one daemon
  // per host: a claim naming this host that no run owns is stale by definition).
  const back = existsSync(dest) ? readDoc(dest).meta : null;
  if (back?.claimed_by === host) rmSync(dest, { force: true });
  // a task queued here and not pushed yet has no synced copy to revert to: put it back rather than delete it
  if (!readdirSync(P("tasks")).some((d) => existsSync(P("tasks", d, `${meta.id}.md`)))) writeFileSync(path, raw);
  return null;
}

// ------------------------------------------------------------------ journal & memory
export function journal(host: string, line: string) {
  const f = P("journal", `${today()}.md`);
  if (!existsSync(f)) writeFileSync(f, `# Journal ${today()}\n\n`);
  appendFileSync(f, `- ${hhmm()} \`${host}\` ${line}\n`);
}

/** Torn-write protection (src/integrity.ts). A crash can leave a file at full length but zero-filled; sync refuses to push such
 *  a file. Here: memory files in that state are restored from the last good copy (sync-base, then the daily snapshots) and the
 *  restore is journaled; any other damaged file sync skipped is journaled once; one snapshot of the memory files per day goes to
 *  <home>/memory-snapshots (outside the data folder, never synced). `full` checks every memory file (daemon start); otherwise only
 *  the files sync reported since the last call. Never throws: this must not take the daemon down. Call it inside `locked`. */
export function guardMemory(host: string, opts: { full?: boolean } = {}) {
  try {
    const alerts = sync.takeDamageAlerts();
    const only = opts.full ? undefined : [...new Set(alerts.map((a) => a.path))];
    const { restored, unrecovered } = recoverMemory(DATA, sync.syncBaseDir(), sync.snapshotDir(), only);
    for (const r of restored) journal(host, L(`🩹 ${r.path} was zero-filled by a crash; restored ${r.bytes} bytes from ${r.from} (edits after that copy are lost)`, `🩹 ${r.path} 被崩溃写成全零；已从 ${r.from} 恢复 ${r.bytes} 字节（该副本之后的改动已丢失）`));
    for (const u of unrecovered) journal(host, L(`⚠️ ${u.path} is damaged (${u.nul} of ${u.bytes} bytes are NUL) and no good copy exists; it is not synced`, `⚠️ ${u.path} 已损坏（${u.bytes} 字节里有 ${u.nul} 个 NUL）且没有可用的好副本；不会同步它`));
    const handled = new Set([...restored.map((r) => r.path), ...unrecovered.map((u) => u.path)]);
    for (const a of alerts) {
      if (handled.has(a.path)) continue;
      journal(host, a.side === "remote"
        ? L(`⚠️ the cloud copy of ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); the local copy replaces it on the next sync`, `⚠️ 云端的 ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；下次同步用本机副本覆盖它`)
        : L(`⚠️ ${a.path} is damaged (${a.nul} of ${a.bytes} bytes are NUL); it is not synced`, `⚠️ ${a.path} 已损坏（${a.bytes} 字节里有 ${a.nul} 个 NUL）；不会同步它`));
    }
    const snap = snapshotMemory(DATA, sync.snapshotDir(), today());
    if (snap.skipped.length) journal(host, L(`⚠️ memory snapshot skipped damaged files: ${snap.skipped.join(", ")}`, `⚠️ 记忆快照跳过了损坏的文件：${snap.skipped.join("、")}`));
  } catch (e) { console.error("memory guard failed", e); }
}

export const readIf = (p: string, tail = 12000) => (existsSync(p) ? readFileSync(p, "utf8").slice(-tail) : "");

/** The last `tail` characters of a file, for a prompt. A cut start is announced: the opening of a file is usually where
 *  its standing rules sit, and dropping it silently leaves the reader with no idea there is more to read. */
export function readTail(p: string, tail = 12000): string {
  if (!existsSync(p)) return "";
  const s = readFileSync(p, "utf8");
  if (s.length <= tail) return s;
  return `[… the first ${s.length - tail} of ${s.length} characters are cut; read ${p} for them]\n${s.slice(-tail)}`;
}

/** The memory files every prompt is built around: the owner's profile, current focus and the principles the judge decides
 *  by (sessions.ts tells the learner to record per-category rules there "so the judge can decide them next time"). */
export const MEMORY_KEEP = ["focus.md", "owner.md", "principles.md"];
/** memory/ for every task and judge prompt. Kept files go last, in MEMORY_KEEP order, so principles.md is the last one cut.
 *  At 12000 characters the window held focus.md (9.4k) and owner.md whole and only the first ~1000 characters of
 *  principles.md (15.9k): the judge decided with almost none of the owner's principles (T-16282, 2026-12-20). */
export const MEMORY_BUDGET = 16000;
export const readMemory = () => readAll(P("memory"), MEMORY_BUDGET, MEMORY_KEEP);

/** policies/ for every task and judge prompt. autonomy.md holds the must-ask list and the hard limits, and it sorts first by
 *  name, so once the folder outgrew the old 12000-character window it was the file cut away whole (15.5k on 2026-12-20,
 *  T-16282): keep it, and give the folder room for the rest. */
export const POLICY_KEEP = ["autonomy.md"];
export const POLICY_BUDGET = 18000;
export const readPolicies = () => readAll(P("policies"), POLICY_BUDGET, POLICY_KEEP);

/** Append-only logs (merged by line union across hosts) and archives of superseded entries: never inlined into a prompt
 *  or rules.md, only named, so they do not crowd out the files in force. */
export const MEMORY_LOGS = new Set(["lessons.md", "judge-feedback.md"]);
export const isMemoryArchive = (name: string) => /archive/i.test(name);

/** Every .md of a folder, joined, last `tail` characters. The files that fall into the cut part are named, so a folder
 *  that outgrows its budget does not lose whole files (the alphabetically first ones) without a trace. Files named in
 *  `keep` go last, in that order, so the cut takes the other files first instead of whichever sort first by name.
 *  Logs and archives are skipped (named only). A kept file that is cut loses its end, not its start: principles.md opens
 *  with its standing rules, and a tail cut had left every prompt with only its closing statistics (T-12079). */
export function readAll(dir: string, tail = 12000, keep: string[] = []): string {
  const rank = (name: string) => keep.indexOf(name); // -1 for the rest: they stay first, in name order
  const skipped: string[] = [];
  const files = list(dir).filter((p) => {
    const name = basename(p);
    if (!keep.includes(name) && (MEMORY_LOGS.has(name) || isMemoryArchive(name))) { skipped.push(name); return false; }
    return true;
  });
  const parts = files.map((p) => ({ name: basename(p), text: `### ${basename(p)}\n${readFileSync(p, "utf8").trim()}` }))
    .sort((a, b) => rank(a.name) - rank(b.name));
  const skipNote = skipped.length ? `[not inlined (logs and archives): ${skipped.join(", ")}; read them in ${dir}]\n` : "";
  const joined = parts.map((x) => x.text).join("\n\n");
  if (joined.length <= tail) return skipNote + joined;
  const cut = joined.length - tail;
  const gone: string[] = [];
  let partly = "";
  let shown = "";
  let at = 0;
  for (const x of parts) {
    const end = at + x.text.length;
    if (end <= cut) gone.push(x.name);
    else if (at < cut) {
      partly = x.name;
      const room = end - cut;
      if (keep.includes(x.name)) {
        const more = `\n[… the rest of ${x.name} is cut; read ${join(dir, x.name)}]`;
        const head = x.text.slice(0, Math.max(0, room - more.length));
        shown = head.slice(0, Math.max(head.lastIndexOf("\n"), 0)) + more; // end on a whole line
      } else shown = x.text.slice(-room);
      shown += joined.slice(end, end + 2) + joined.slice(end + 2);
    }
    at = end + 2; // the blank line between two files
  }
  if (!partly) shown = joined.slice(-tail);
  const note = `[… cut to the last ${tail} of ${joined.length} characters; not shown: ${gone.join(", ") || "none"}${partly ? `; partly shown: ${partly}` : ""}; read them in ${dir}]`;
  return `${skipNote}${note}\n${shown}`;
}

/** The hub's daily journal files; agents may leave other notes in journal/ that sort after them by name. */
export const JOURNAL_DAY = /^\d{4}-\d{2}-\d{2}\.md$/;
export const recentJournal = (days = 2) =>
  list(P("journal"), JOURNAL_DAY).slice(-days).map((p) => readFileSync(p, "utf8").slice(-4000)).join("\n");

export function precedents(n = 30): string {
  // the latest answers, not the last file names: by name every P-… batch and D-C… card sorts after every D-0… card
  const at = (m: Record<string, string>) => m.answered ?? m.created ?? "";
  return list(P("decisions", "closed")).map((p) => readDoc(p).meta)
    .filter((m) => !m.superseded_by && m.answered_by !== "system")
    .sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0)).slice(-n)
    .map((meta) => `- ${meta.id} [${meta.agent}] Q: ${meta.question}\n  → **${meta.answer}** (by ${meta.answered_by})`).join("\n");
}

/** The GitHub login `templates/config.toml` ships with. It is a real account, so signing "@your-github" pings a stranger
 *  on every comment an instance posts before its owner edits [owner] github. */
const TEMPLATE_GITHUB = "your-github";

export function signature(cfg: Cfg) {
  const gh = (cfg.owner?.github ?? "").trim().replace(/^@/, "");
  const who = gh && gh !== TEMPLATE_GITHUB ? `@${gh}` : "its owner"; // no login → no mention at all
  return `🤖 [Noob](https://github.com/LVtomatoJ/noob) · AI agent acting for ${who}`;
}

/** How a record's `agent` is shown: "Noob", or the name of the role that wrote it before skills. */
export function agentName(agent: string | undefined): string {
  if (!agent || agent === AGENT) return "Noob";
  const p = P("agents", agent, "profile.md");
  const m = existsSync(p) ? readFileSync(p, "utf8").match(/^Name:\s*(.+)$/m) : null;
  return m ? m[1].trim() : agent;
}

/** A prompt as a child's stdin, through a private file rather than a pipe. Bun writes a `Blob` stdin from the event
 *  loop, so a daemon busy in synchronous work (a sync scan of the data folder) leaves the pipe empty, and Claude's
 *  `-p` gives up after 3s without stdin ("Input must be provided ..."). A file is readable at once. Bun opens it during
 *  `spawn`, so call `done()` right after spawning: the child keeps its descriptor, the path disappears. */
export function promptStdin(text: string): { stdin: ReturnType<typeof Bun.file>; done: () => void } {
  const dir = join(HOME_DIR, "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `prompt-${crypto.randomUUID()}.txt`);
  writeFileSync(file, text, { mode: 0o600 });
  return { stdin: Bun.file(file), done: () => { try { rmSync(file, { force: true }); } catch {} } };
}
