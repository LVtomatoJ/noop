// The connection to a hub: the saved address and session, the live feed and status, and the demo switch.
import { platform, host, setColorScheme, Storage, signal, untracked, effect, lifecycle } from "nsh";
import { isDemo, DEMO_URL, DEMO_TOKEN, type Socket, hubFetch, openSocket } from "./demo";
import { normalizeUrl, type HubEvent, type Status, merge, wsUrl, type Attachment, type SettingsView } from "./hub";
import { LANG_KEY, lang, L } from "./i18n";
import { themePref } from "./look";
import { failure } from "./parts";
import { revealed, PRIVATE_KEY } from "./settings/parts";

// Email sign-in code length (cloud/src/index.ts CODE_LEN): letters and digits, case-insensitive.
export const CODE_LEN = 8;

export type Config = { url: string; token: string };
/** `token` holds the login session (sent as `Bearer`, and `?token=` on the WebSocket and media URLs). */
export const KEYS = { url: "hub.url", token: "hub.token", email: "hub.email", theme: "hub.theme", seen: "hub.lastSeen", notifyOff: "hub.notifyOff", draft: "hub.draft", drafts: "hub.drafts", home: "hub.home" };
/** iOS and Android draw the pages' headers (title, back, swipe back); the desktops and the web show the app's. */
export const systemHeader = platform.os === "ios" || platform.os === "android";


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

/** Where the app was served from on the web (nsh.json `web.host`); nothing elsewhere. */
async function pageInfo(): Promise<Page> {
  try {
    if (!host.available()) return {};
    return ((await host.call("page")) ?? {}) as Page;
  } catch {
    return {};
  }
}

/** The owner's server got a new address on 2026-12-25; the old one keeps answering. */
const MOVED = { from: "https://noop.lvtomatoj.stream", to: "https://noob.lvtomatoj.stream" };

type Boot = { config: Config | null; suggested: string; served: boolean; email: string; ref: string | null };

export async function loadConfig(): Promise<Boot> {
  const page = await pageInfo();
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
/** Signed in: park the real session and open the on-device demo. In the demo: restore the parked session. */
export async function toggleDemo(cur: Config) {
  if (isDemo(cur.url)) {
    const url = await Storage.getItem(REAL.url);
    const token = await Storage.getItem(REAL.token);
    if (!url || !token) return;
    await Storage.removeItem(REAL.url);
    await Storage.removeItem(REAL.token);
    await Storage.setItem(KEYS.url, url);
    await Storage.setItem(KEYS.token, token);
    switchHub({ url, token });
  } else {
    await Storage.setItem(REAL.url, cur.url);
    await Storage.setItem(REAL.token, cur.token);
    await Storage.setItem(KEYS.url, DEMO_URL);
    await Storage.setItem(KEYS.token, DEMO_TOKEN);
    switchHub({ url: DEMO_URL, token: DEMO_TOKEN });
  }
}
export const demoLabel = (cur: Config) => (isDemo(cur.url) ? L("Back to my hub", "回到我的服务器") : L("Switch to demo", "切换到演示"));

type Conn = "connecting" | "live" | "offline" | "unauthorized" | "blocked";
/** The Worker's IP allow-list (HUB_ALLOW_IPS) turned this device away; `ip` is its address as the Worker saw it. */
export const ipBlocked = (status: number, data: unknown): string | null =>
  status === 403 && (data as { error?: unknown })?.error === "ip_blocked" ? String((data as { ip?: unknown }).ip ?? "?") : null;

/** Failed reconnects in a row before the owner hears about it; anything shorter recovers silently. */
const OFFLINE_AFTER = 5;
/** Heartbeat: a socket can die silently (sleep, network switch, idle NAT timeout) and never fire `close`, leaving the
 * chat "live" but frozen. Ping on this interval; no frame back within STALE_AFTER means the socket is dead. */
const PING_EVERY = 25_000;
const STALE_AFTER = 60_000;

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
  let feedInFlight: Promise<void> | null = null;
  let statusInFlight: Promise<void> | null = null;
  let statusAt = 0;
  let openedOnce = false;

  const last = () => {
    const evs = untracked(events);
    return evs.length ? evs[evs.length - 1].ts : "";
  };

  function loadFeed() {
    if (feedInFlight) return feedInFlight;
    const run = (async () => {
      const since = last();
      try {
        const r = await hubFetch(`${cfg.url}/api/feed${since ? `?since=${encodeURIComponent(since)}` : ""}`, { headers });
        if (r.status === 401) return conn.set("unauthorized");
        const body = (await r.json()) as { events: HubEvent[] };
        const ip = ipBlocked(r.status, body);
        if (ip) { blockedIp.set(ip); return conn.set("blocked"); } // retried with the socket: the device may change networks
        if (untracked(conn) === "blocked") conn.set("connecting");
        events.update((evs) => merge(evs, body.events));
      } catch {
        /* the socket's retries decide when this counts as offline */
      } finally {
        loaded.set(true);
      }
    })().finally(() => { if (feedInFlight === run) feedInFlight = null; });
    return (feedInFlight = run);
  }

  // a Worker no primary has reported to yet leaves these out
  const setStatus = (s: Status) => {
    statusAt = Date.now();
    status.set({ ...s, tasks: s.tasks ?? { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 0 }, active: s.active ?? [], decisions: s.decisions ?? [], hosts: s.hosts ?? [] });
  };

  function loadStatus() {
    if (statusInFlight) return statusInFlight;
    const run = (async () => {
      try {
        const r = await hubFetch(`${cfg.url}/api/status`, { headers });
        if (r.ok) setStatus((await r.json()) as Status);
      } catch {
        /* the feed reports the connection */
      }
    })().finally(() => { if (statusInFlight === run) statusInFlight = null; });
    return (statusInFlight = run);
  }

  function stream() {
    if (disposed || untracked(conn) === "unauthorized") return;
    const ws = openSocket(wsUrl(cfg.url, cfg.token));
    socket = ws;
    ws.onopen = () => {
      const reconnect = openedOnce;
      openedOnce = true;
      failures = 0;
      lastFrame = Date.now();
      conn.set("live");
      // Initial boot already requested /api/status alongside /api/feed; only re-fetch on reconnect or if stale/unloaded.
      if (reconnect || !untracked(status) || Date.now() - statusAt > 5_000) void loadStatus();
    };
    ws.onmessage = (m: { data: unknown }) => {
      if (ws === socket) lastFrame = Date.now();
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
      if (++failures >= OFFLINE_AFTER && untracked(conn) !== "unauthorized" && untracked(conn) !== "blocked") conn.set("offline");
      clearTimeout(retry);
      retry = setTimeout(async () => {
        await loadFeed();
        stream();
      }, 3000);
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

  async function logout() {
    try {
      await hubFetch(`${cfg.url}/api/auth/logout`, { method: "POST", headers });
    } catch {
      /* forgotten locally either way */
    }
  }

  /** Drops a silently dead socket and reconnects at once, catching up on what was missed. */
  function revive() {
    const dead = socket;
    socket = null;
    try { dead?.close(); } catch { /* already gone */ }
    clearTimeout(retry);
    void loadFeed().then(stream);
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
  let prevState = untracked(lifecycle);
  effect(() => {
    const state = lifecycle();
    const resumed = prevState !== "active" && state === "active";
    prevState = state;
    if (!resumed) return;
    untracked(() => {
      if (disposed) return;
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
    socket?.close();
  };
  return { events, status, conn, blockedIp, loaded, send, settings, api, logout, dispose, cfg };
}
