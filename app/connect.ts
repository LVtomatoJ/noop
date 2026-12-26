// The connection to a hub: the saved address and session, the live feed and status, and the demo switch.
import { computed, host, setColorScheme, Storage, signal, untracked, effect, lifecycle } from "nsh";
import { isDemo, DEMO_URL, DEMO_TOKEN, type Socket, hubFetch, openSocket } from "./demo";
import { asksOf, normalizeUrl, type HubEvent, type Status, merge, wsUrl, type Attachment, type SettingsView } from "./hub";
import { LANG_KEY, lang, L } from "./i18n";
import { themePref } from "./look";
import { failure } from "./parts";
import { revealed, PRIVATE_KEY } from "./settings/parts";

// Email sign-in code length (cloud/src/index.ts CODE_LEN): letters and digits, case-insensitive.
export const CODE_LEN = 8;

export type Config = { url: string; token: string };
/** `token` holds the login session (sent as `Bearer`, and `?token=` on the WebSocket and media URLs). */
export const KEYS = { url: "hub.url", token: "hub.token", email: "hub.email", theme: "hub.theme", seen: "hub.lastSeen", notifyOff: "hub.notifyOff", draft: "hub.draft", drafts: "hub.drafts", home: "hub.home" };

// ---------------------------------------------------------------- settings & connection

type Page = { origin?: string; theme?: string | null; ref?: string | null };

/** A function of the page's host (host.js on the web: push, badge, ...); null where there is none or it failed. */
export async function hostCall<T>(name: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    if (!host.available()) return null;
    return ((await host.call(name, args ?? {})) ?? null) as T | null;
  } catch {
    return null;
  }
}

/** The owner's server got a new address on 2026-12-25; the old one keeps answering. */
const MOVED = { from: "https://noop.lvtomatoj.stream", to: "https://noob.lvtomatoj.stream" };

type Boot = { config: Config | null; suggested: string; served: boolean; email: string; ref: string | null };

export async function loadConfig(): Promise<Boot> {
  const page = (await hostCall<Page>("page")) ?? {};
  if (page.theme === "light" || page.theme === "dark") setColorScheme(page.theme);
  else {
    const saved = await Storage.getItem(KEYS.theme);
    if (saved === "light" || saved === "dark") { setColorScheme(saved); themePref.set(saved); }
  }
  const saved = await Storage.getItem(LANG_KEY);
  if (saved === "en" || saved === "zh") lang.set(saved);
  revealed.set((await Storage.getItem(PRIVATE_KEY)) === "1");
  let url = (await Storage.getItem(KEYS.url)) ?? "";
  const token = (await Storage.getItem(KEYS.token)) ?? "";
  if (!url && page.origin) url = page.origin;
  if (url === MOVED.from && !page.origin) { // the same server and session; a page in the browser stays where it was opened
    url = MOVED.to;
    await Storage.setItem(KEYS.url, url);
    const read = await Storage.getItem(`hub.read:${MOVED.from}`);
    if (read) await Storage.setItem(`hub.read:${url}`, read);
  }
  const suggested = url || page.origin || "";
  const email = (await Storage.getItem(KEYS.email)) ?? "";
  return { config: url && token ? { url: normalizeUrl(url), token } : null, suggested, served: !!page.origin, email, ref: page.ref ?? null };
}

/** Where the real session waits while the owner looks around the demo, so one tap brings it back. */
export const REAL = { url: "hub.real.url", token: "hub.real.token" };
/** Set by App: swaps the connected hub without going through the login screen. */
export let switchHub: (c: Config) => void = () => {};
export const setSwitchHub = (f: typeof switchHub) => { switchHub = f; };
/** That session, if one waits there. */
export async function parked(): Promise<Config | null> {
  const url = await Storage.getItem(REAL.url), token = await Storage.getItem(REAL.token);
  return url && token ? { url, token } : null;
}
/** Signed in: park the real session and open the on-device demo. In the demo: restore the parked session; false without one. */
export async function toggleDemo(cur: Config): Promise<boolean> {
  if (isDemo(cur.url)) {
    const real = await parked();
    if (!real) return false;
    await Storage.removeItem(REAL.url);
    await Storage.removeItem(REAL.token);
    await Storage.setItem(KEYS.url, real.url);
    await Storage.setItem(KEYS.token, real.token);
    switchHub(real);
  } else {
    await Storage.setItem(REAL.url, cur.url);
    await Storage.setItem(REAL.token, cur.token);
    await Storage.setItem(KEYS.url, DEMO_URL);
    await Storage.setItem(KEYS.token, DEMO_TOKEN);
    switchHub({ url: DEMO_URL, token: DEMO_TOKEN });
  }
  return true;
}
/** `back`: a session is parked. */
export const demoLabel = (cur: Config, back: boolean) => (!isDemo(cur.url) ? L("Switch to demo", "切换到演示") : back ? L("Back to my server", "回到我的服务器") : L("Leave the demo", "离开演示"));

type Conn = "connecting" | "live" | "offline" | "unauthorized" | "blocked";
/** The Worker's IP allow-list (HUB_ALLOW_IPS) turned this device away; `ip` is its address as the Worker saw it. */
export const ipBlocked = (status: number, data: unknown): string | null =>
  status === 403 && (data as { error?: unknown })?.error === "ip_blocked" ? String((data as { ip?: unknown }).ip ?? "?") : null;

/** Failed reconnects in a row before the owner hears about it; anything shorter recovers silently. */
const OFFLINE_AFTER = 5;
/** Between two tries, in ms: short breaks end in one of the first; after those each waits twice as long, up to the pace of the
 * status poll. An address that is turned away, or a network without WebSockets, costs the Worker some 2,200 requests a day, not 57,000. */
const RETRY_EVERY = 3000, RETRY_MOST = 120_000;
/** Heartbeat: a socket can die silently (sleep, network switch, idle NAT timeout) and never fire `close`, leaving the
 * chat "live" but frozen. Ping on this interval; no frame back within STALE_AFTER means the socket is dead. */
const PING_EVERY = 25_000;
const STALE_AFTER = 60_000;

/** What this device last knew of a server: the app opens with it where there is no connection. */
type Kept = { at: string; status: Status; events: HubEvent[] };
const keptKey = (url: string) => `hub.last:${url}`;
/** The end of the feed is enough to read on; every card that still waits is kept too. */
const KEEP_EVENTS = 40;
const KEEP_EVERY = 10_000;
/** Without an answer for this long, what is shown is said to be old. */
const SLOW = 4000;
/** What was searched and opened last there. */
export const searchKey = (url: string) => `hub.search:${url}`;
/** Signed out of a server: nothing of it stays on the device. */
export const forgetKept = async (url: string) => { await Storage.removeItem(keptKey(url)); await Storage.removeItem(searchKey(url)); };

export function createHub(cfg: Config) {
  const events = signal<HubEvent[]>([]);
  const status = signal<Status | null>(null);
  const conn = signal<Conn>("connecting");
  const blockedIp = signal("");
  const loaded = signal(false);
  const headers = { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" };
  let disposed = false;
  let socket: Socket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let lastFrame = 0;

  /** Until when what is shown was current: null while it is, "" where nothing was ever read. A short reconnect leaves it null. */
  const asOf = signal<string | null>(null);
  /** The last request got no answer, or one that turns this device away. */
  const cut = signal(true);
  let heard = ""; // when the server last answered
  let fresh = false; // the status shown came from the server, and nothing was missed since
  let mine = false; // the status shown came from the server in this run
  let kept: HubEvent[] = []; // from the device: only the end of the feed
  const hear = () => { heard = new Date().toISOString(); cut.set(false); };
  const isOld = () => !untracked(loaded) || Date.now() - Date.parse(heard) > STALE_AFTER;

  const last = () => {
    const evs = untracked(events);
    return evs.length && untracked(loaded) ? evs[evs.length - 1].ts : "";
  };

  async function loadFeed() {
    const since = last();
    const slow = setTimeout(() => { if (isOld()) void stopped(); }, SLOW);
    try {
      const r = await hubFetch(`${cfg.url}/api/feed${since ? `?since=${encodeURIComponent(since)}` : ""}`, { headers });
      if (r.status === 401) return conn.set("unauthorized");
      const body = (await r.json()) as { events: HubEvent[] };
      const ip = ipBlocked(r.status, body);
      if (ip) { blockedIp.set(ip); cut.set(true); conn.set("blocked"); return void stopped(); } // retried with the socket: the device may change networks
      if (untracked(conn) === "blocked") conn.set("connecting");
      events.update((evs) => merge(untracked(loaded) ? evs : evs.filter((e) => !kept.includes(e)), body.events));
      loaded.set(true);
      hear();
      if (untracked(asOf) !== null && untracked(conn) !== "offline") { if (fresh) asOf.set(null); else void loadStatus(); }
    } catch {
      // the socket's retries decide when a short break counts as offline; what is old already is said to be old at once
      cut.set(true);
      if (isOld()) void stopped();
    } finally {
      clearTimeout(slow);
    }
  }

  // a Worker no primary has reported to yet leaves these out
  const showStatus = (s: Status) => status.set({ ...s, tasks: s.tasks ?? { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 0 }, active: s.active ?? [], decisions: s.decisions ?? [], hosts: s.hosts ?? [] });
  const setStatus = (s: Status) => {
    hear();
    showStatus(s);
    mine = true;
    fresh = untracked(conn) !== "offline"; // without the socket the next change would be missed
    if (untracked(asOf) !== null && untracked(loaded)) asOf.set(fresh ? null : heard);
  };

  async function loadStatus() {
    try {
      const r = await hubFetch(`${cfg.url}/api/status`, { headers });
      if (r.ok) setStatus((await r.json()) as Status);
    } catch {
      /* the feed reports the connection */
    }
  }

  /** What is shown is no longer current: says until when it was. A launch without a connection shows what the device kept. */
  async function stopped() {
    fresh = false;
    if (untracked(asOf) !== null) return;
    let at = heard;
    if (!untracked(status)) try {
      const k = JSON.parse((await Storage.getItem(keptKey(cfg.url))) ?? "null") as Kept | null;
      if (k?.status && Array.isArray(k.events) && !untracked(status)) {
        at ||= k.at;
        showStatus(k.status);
        if (!untracked(loaded)) { kept = k.events; events.update((evs) => merge(kept, evs)); }
      }
    } catch { /* unreadable: as if nothing was kept */ }
    if (!disposed && !fresh && untracked(asOf) === null) asOf.set(at); // two requests may have failed at once
  }

  let keeping: ReturnType<typeof setTimeout> | undefined;
  function keep() {
    clearTimeout(keeping);
    keeping = undefined;
    const s = untracked(status), evs = untracked(events);
    if (disposed || !mine || !s || !untracked(loaded) || isDemo(cfg.url)) return;
    const open = new Set(s.decisions.map((d) => d.id)), now: Kept = { at: heard, status: s, events: merge(asksOf(evs).filter((e) => open.has(e.ref!)), evs.slice(-KEEP_EVENTS)) };
    Storage.setItem(keptKey(cfg.url), JSON.stringify(now)).catch(() => { /* the device is full: it opens without it */ });
  }
  effect(() => { status(); events(); if (loaded()) keeping ??= setTimeout(keep, KEEP_EVERY); });

  function stream() {
    if (disposed || untracked(conn) === "unauthorized" || (socket && socket.readyState < 2)) return;
    const ws = openSocket(wsUrl(cfg.url, cfg.token));
    socket = ws;
    ws.onopen = () => {
      failures = 0;
      lastFrame = Date.now();
      hear();
      trying.set(false);
      conn.set("live");
      loadStatus(); // whatever changed while disconnected; from here on the hub pushes it
    };
    ws.onmessage = (m: { data: unknown }) => {
      if (ws === socket) { lastFrame = Date.now(); hear(); }
      if (m.data === "pong") return;
      try {
        const d = JSON.parse(String(m.data)) as HubEvent & { $status?: Status };
        if (d.$status) setStatus(d.$status);
        else events.update((evs) => merge(evs, [d]));
      } catch {
        /* not JSON */
      }
    };
    ws.onclose = () => {
      if (disposed || ws !== socket) return; // a socket replaced by `revive` already reconnected
      socket = null;
      trying.set(false);
      if (++failures >= OFFLINE_AFTER && untracked(conn) !== "unauthorized" && untracked(conn) !== "blocked") { conn.set("offline"); void stopped(); }
      clearTimeout(retry);
      retry = setTimeout(async () => {
        await loadFeed();
        stream();
      }, Math.min(RETRY_MOST, RETRY_EVERY * 2 ** Math.max(0, failures - OFFLINE_AFTER)));
    };
  }

  /** Uploads one image the owner attaches; resolves with its media path ("/media/…"). */
  async function upload(a: Attachment): Promise<string> {
    const fd = new FormData();
    fd.append("file", a.file, a.name);
    const r = await hubFetch(`${cfg.url}/api/uploads`, { method: "POST", headers: { Authorization: headers.Authorization }, body: fd });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Image upload failed (${r.status})`, `图片上传失败（${r.status}）`));
    return ((await r.json()) as { url: string }).url;
  }

  async function send(text: string, replyTo: string | null, files: Attachment[] = [], thread = false, clientId?: string, channel?: string) {
    const attachments: string[] = [];
    for (const f of files) attachments.push(await upload(f));
    const r = await hubFetch(`${cfg.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text, ...(clientId ? { client_id: clientId } : {}), ...(replyTo ? { reply_to: replyTo } : {}), ...(attachments.length ? { attachments } : {}), ...(thread ? { thread } : {}), ...(channel ? { channel } : {}) }),
    });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Send failed (${r.status})`, `发送失败（${r.status}）`));
    const ev = (await r.json()) as HubEvent;
    if (ev?.id) events.update((evs) => merge(evs, [ev]));
    return ev?.id;
  }

  async function settings(patch?: Record<string, unknown>): Promise<SettingsView> {
    const r = await hubFetch(`${cfg.url}/api/settings`, patch ? { method: "PUT", headers, body: JSON.stringify(patch) } : { headers }).catch(() => { throw new Error(failure({ status: 0 })); });
    if (r.status === 401) conn.set("unauthorized");
    if (!r.ok) throw new Error(L(`Couldn’t ${patch ? "save" : "load"} settings (${r.status})`, `设置${patch ? "保存" : "读取"}失败（${r.status}）`));
    return (await r.json()) as SettingsView;
  }

  /** A JSON call of the hub's API: never throws (status 0 when unreachable); a 401 ends the session. */
  async function api(method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
    try {
      const r = await hubFetch(`${cfg.url}${path}`, method === "GET" ? { headers } : { method, headers, body: JSON.stringify(body ?? {}) });
      if (r.status === 401) conn.set("unauthorized");
      let data: Record<string, unknown> = {};
      try {
        data = ((await r.json()) ?? {}) as Record<string, unknown>;
      } catch {
        /* no body */
      }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: {} };
    }
  }

  /** Ends the session on its server, and the one parked behind the demo: this device forgets both. */
  async function logout() {
    for (const c of [cfg, await parked()]) if (c) try {
      await hubFetch(`${c.url}/api/auth/logout`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${c.token}` } });
    } catch {
      /* forgotten locally either way */
    }
  }

  /** Drops a silently dead socket and reconnects at once, catching up on what was missed. The next tries are quick again. */
  function revive() {
    const dead = socket;
    socket = null;
    failures = 0;
    try { dead?.close(); } catch { /* already gone */ }
    clearTimeout(retry);
    void loadFeed().then(stream);
  }
  /** The owner asked to connect now, instead of at the next turn. */
  const trying = signal(false);
  function reconnect() {
    if (disposed || untracked(trying)) return;
    trying.set(true);
    revive();
  }

  /** The socket's health: ping it, and replace it when nothing (pong or event) came back in time. */
  function heartbeat() {
    if (disposed || !socket || socket.readyState !== 1) return;
    if (Date.now() - lastFrame > STALE_AFTER) return revive();
    try { socket.send("ping"); } catch { revive(); }
  }

  loadFeed().then(stream);
  loadStatus();
  const pinger = setInterval(heartbeat, PING_EVERY);
  // back from the background (or a sleeping laptop): fetch what was missed and check the socket right away
  effect(() => {
    if (lifecycle() !== "active") return untracked(keep); // the system may end the app from here on
    untracked(() => {
      if (disposed) return;
      if (failures && !socket) return revive(); // the next try may be two minutes away
      void loadFeed();
      if (socket?.readyState !== 1 || Date.now() - lastFrame < PING_EVERY) return;
      const sent = Date.now();
      try { socket.send("ping"); } catch { return revive(); }
      setTimeout(() => !disposed && lastFrame < sent && revive(), 10_000); // a live socket answers well within this
    });
  });
  // the socket pushes the dashboard; only without it does the app poll, and slowly (Cloudflare free plan)
  const timer = setInterval(() => untracked(conn) !== "live" && loadStatus(), 120_000);
  const dispose = () => {
    disposed = true;
    clearInterval(timer);
    clearInterval(pinger);
    clearTimeout(retry);
    clearTimeout(keeping);
    socket?.close();
  };
  /** Nothing said now would arrive: an answer is not offered. False during a short reconnect, which it survives. */
  const offline = computed(() => asOf() !== null && cut());
  return { events, status, conn, asOf, offline, trying, reconnect, blockedIp, loaded, send, settings, api, logout, dispose, cfg };
}
