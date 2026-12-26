// The app around its pages: the way to every place and back, what stands beside what, what belongs to no page (the notes,
// a dropped file, a lost answer), and an older server.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, status, hub, go, here } from "./testing";

const desk = { width: 1280, height: 900, platform: "macos" as const, storage: STORAGE };
const phone = { width: 390, height: 844, platform: "ios" as const, storage: STORAGE };
const PLACES = ["projects", "automations", "skills", "knowledge", "machines", "chat", "settings"] as const;
const project = (slug: string, name: string) => ({ slug, name, goal: `Goal of ${name}`, status: "active", created: ts(-900), last_activity: ts(5), stale: false, count: 0, refs: slug === "shop" ? ["T-0007"] : [], items: [], repos: [], notes: "" });
const view = { current: {}, effective: { autonomy: "assisted", clis: ["claude"], routines: [], max_parallel: 3 }, options: { clis: [["claude"], ["codex"]], autonomy: ["assisted"] } };
/** Everything the pages ask a current server for. */
const server = (posts: { text: string }[] = []) => ({
  ...hub(posts),
  [`GET ${URL}/api/settings`]: { body: view },
  [`GET ${URL}/api/channels`]: { body: { channels: [project("shop", "Shop"), project("site", "Site")] } },
  [`GET ${URL}/api/channels/feed?*`]: { body: { events: [] } },
  [`GET ${URL}/api/files/list?*`]: { body: { files: [] } },
  [`GET ${URL}/api/skills`]: { body: { skills: [], rev: 1, mode: "review" } },
  [`GET ${URL}/api/tasks?*`]: { body: { tasks: [], total: 0 } },
  [`GET ${URL}/api/tasks/get?*`]: { body: { ...status.active[0], state: "active", request: "截图检查 gallery", runs: [] } },
});

describe("the way to every place", () => {
  test("a window: from the sidebar, beside which no way back is needed; what a page opens leads back to it", async () => {
    const app = await open("./App.tsx", { ...desk, platform: "linux", network: server() });
    await app.waitFor("id:page-card"); // it opens with what waits
    for (const place of PLACES) {
      await app.press(`id:nav-${place}`);
      await app.waitUntil(() => app.accessibility(`id:nav-${place}`)?.selected === true && !app.shows("id:page-card"));
      expect(app.shows("id:back")).toBe(false);
    }
    await app.press("id:nav-chat");
    await app.press("id:task-chip-T-0005 >> nth=0");
    await app.waitFor("id:page-task");
    await app.press("id:page-task >> id:back");
    await app.waitUntil(() => !app.shows("id:page-task"));
    expect(app.shows("id:composer")).toBe(true);
  });

  for (const platform of ["macos", "windows", "web", "ios"] as const) test(`neither Escape nor the browser's or the system's back takes away what is picked in a list (${platform})`, async () => {
    const app = await open("./App.tsx", { ...desk, platform, network: server() });
    await app.waitFor("id:page-card");
    await app.press("id:running-T-0007");
    await app.waitFor("id:page-task");
    await app.waitUntil(() => !app.shows("id:page-card"));
    await app.keyboard.press("escape");
    await app.wait(300);
    expect(app.shows("id:page-task")).toBe(true); // an empty column would say nothing
    expect(await app.back().then(() => "went back", (e) => String(e))).toMatch(/nothing to go back from/);
    expect(app.shows("id:nothing-picked")).toBe(false);
  });

  for (const platform of ["ios", "android"] as const) test(`${platform}: by the tabs, the rest under Noob; the system's back returns to the tab`, async () => {
    const app = await open("./App.tsx", { ...phone, platform, network: server() });
    await app.waitFor("id:today");
    for (const place of ["projects", "automations", "today"]) {
      await app.press(`id:tab-${place}`);
      await app.waitUntil(() => app.accessibility(`id:tab-${place}`)?.selected === true);
    }
    await app.press("id:tab-noob");
    await app.waitFor("id:noob");
    for (const place of ["skills", "knowledge", "machines", "chat", "settings"]) {
      await app.press(`id:nav-${place}`);
      await app.waitFor(`id:page-${place}`);
      await app.back();
      await app.waitUntil(() => !app.shows(`id:page-${place}`));
      expect(app.shows("id:noob")).toBe(true);
    }
  });

  for (const [name, look] of [["a window", desk], ["a phone", phone]] as const) test(`${name}: a problem leads to where it is dealt with`, async () => {
    const wide = look === desk;
    const wrong = {
      ...status, active: [], decisions: [], hub: { online: false, seen: Date.now() - 3_600_000 },
      recent: [
        { id: "T-0011", title: "Publish the site", agent: "noob", state: "failed", updated: ts(50), summary: "The build broke" },
        ...["T-0012", "T-0013"].map((id) => ({ id, title: `Task ${id}`, agent: "noob", state: "nohost", needs: "os:windows", updated: ts(50) })),
      ],
      hosts: [{ ...status.hosts[0], running: [], accounts: [{ cli: "claude", name: "default", state: "cooldown", until: ts(120) }, { cli: "codex", name: "default", state: "login" }] }],
    };
    const app = await open("./App.tsx", { ...look, network: { ...server(), [`GET ${URL}/api/feed`]: { body: { events: [] } }, [`GET ${URL}/api/status`]: { body: wrong } } });
    await app.waitFor("id:problems");
    for (const [id, page] of [["primary", "id:page-machines"], ["T-0011", "id:page-task"], ["login:linux-box:codex:default", "id:page-host"], ["nohost:os:windows", "id:page-tasks"], ["quota:claude", "id:page-setting"]]) {
      await app.press(`id:problem-${id}`);
      await app.waitFor(page);
      if (!wide) { await app.back(); await app.waitUntil(() => !app.shows(page)); }
      expect(app.shows("id:problems")).toBe(true);
    }
  });

  test("the sidebar's projects: one opens in its place, another takes its place, and the chosen one is marked", async () => {
    const app = await open("./App.tsx", { ...desk, network: server() });
    await app.press("id:nav-projects");
    await app.waitFor("id:page-project"); // the first one opens with the place, which keeps the mark
    expect(app.accessibility("id:nav-projects")?.selected).toBe(true);
    for (const [slug, other] of [["shop", "site"], ["site", "shop"]]) {
      await app.waitFor(`id:side-project-${slug}`);
      await app.press(`id:side-project-${slug}`);
      await app.waitFor("id:page-project");
      await app.waitUntil(() => app.count("id:page-project") === 1);
      expect(app.accessibility(`id:side-project-${slug}`)?.selected).toBe(true);
      expect(app.accessibility(`id:side-project-${other}`)?.selected).toBe(false);
      expect(app.accessibility("id:nav-projects")?.selected).toBe(false);
    }
  });

  test("the sidebar's right-click menu marks the chat as read", async () => {
    const app = await open("./App.tsx", { ...desk, network: server() });
    await app.waitFor("id:nav-unread");
    await app.rightClick("id:nav-chat");
    await app.press("id:read-all");
    await app.waitUntil(() => !app.shows("id:nav-unread"));
  });
});

describe("the sidebar", () => {
  test("below 1024 it keeps to its icons and unfolds over the page; a pick, Escape or a wider window puts it away", async () => {
    const app = await open("./App.tsx", { ...desk, width: 900, network: server() });
    await app.waitFor("id:page-card");
    expect(app.layout("id:sidebar")!.width).toBeLessThan(100);
    expect(app.shows("text:Projects")).toBe(false); // no words beside the icons
    expect(app.shows("id:nav-today-count")).toBe(true);
    await app.press("id:nav-unfold");
    await app.waitFor("id:sidebar-over >> text:Projects");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:sidebar-over"));
    expect(app.shows("id:page-card")).toBe(true);
    await app.keyboard.press("mod+b");
    await app.press("id:sidebar-over >> id:nav-machines");
    await app.waitUntil(() => !app.shows("id:sidebar-over"));
    expect(app.accessibility("id:nav-machines")?.selected).toBe(true);
    await app.keyboard.press("mod+b");
    await app.waitFor("id:sidebar-over");
    await app.setViewport(1280, 900);
    await app.waitUntil(() => !app.shows("id:sidebar-over"));
    expect(app.layout("id:sidebar")!.width).toBeGreaterThan(200);
  });

  test("a column keeps a width that can be read, from the narrowest window with columns to a wide one", async () => {
    const app = await open("./App.tsx", { ...desk, network: server() });
    await app.waitFor("id:page-card");
    for (const width of [860, 940, 1023, 1024, 1100, 1280]) {
      await app.setViewport(width, 800);
      await app.waitFor("id:page-card");
      expect(app.layout("id:today-list")!.width).toBeGreaterThan(279);
      expect(app.layout("id:page-card")!.width).toBeGreaterThan(460);
    }
  });
});

describe("what belongs to no page", () => {
  test("handing over: by the button on a phone, by mod+n in a window; it is sent once, after it could be taken back", async () => {
    for (const look of [phone, desk]) {
      const posts: { text: string }[] = [], app = await open("./App.tsx", { ...look, network: server(posts), clock: {} });
      await app.waitFor("id:needs-you");
      await (look === phone ? app.press("id:tab-action") : app.keyboard.press("mod+n"));
      await app.waitFor("id:ask");
      await app.type("id:ask >> id:composer", "截图检查\n两个平台");
      await app.press("id:ask >> id:send");
      await app.waitFor("text:Handed over");
      expect(posts).toEqual([]);
      await app.clock!.runFor(8000);
      await app.waitUntil(() => posts.length === 1);
      expect(posts[0]).toMatchObject({ text: "截图检查\n两个平台" });
    }
  });

  for (const delay of [0, 4000]) test(`a job whose answer got lost for ${delay} ms, but which the server has, is said once and never as failed`, async () => {
    let receipt: any = null;
    const app = await open("./App.tsx", { ...desk, network: {
      ...server(),
      [`GET ${URL}/api/feed?*`]: () => ({ body: { events: receipt ? [receipt] : [] } }),
      [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => {
        const m = JSON.parse(r.body!);
        receipt = { id: "accepted", client_id: m.client_id, ts: new Date().toISOString(), from: "owner", kind: "owner", text: m.text };
        return { error: "response lost", delay };
      },
    }, clock: {} });
    await app.press("id:nav-chat");
    await app.type("id:composer", "receipt regression");
    await app.submit("id:composer");
    await app.clock!.runFor(5100);
    await app.waitUntil(() => receipt !== null);
    await app.clock!.runFor(10000); // the feed is read again both before and after the lost answer
    expect(app.shows("id:send-failed")).toBe(false);
    expect(app.shows("text:/^Not sent/")).toBe(false);
    expect(app.count("text:receipt regression")).toBe(1);
    expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/api/messages")).length).toBe(1);
  });

  test("a card that arrives while another place is open is named in a note, which leads to it and goes once it is answered", async () => {
    const later: unknown[] = [], card = (n: number) => ({ id: `n${n}`, ts: ts(59), from: "hub", kind: "decision", ref: `D-010${n}`, text: `Question ${n}?`, options: ["A: yes", "B: no"] });
    let decisions = status.decisions;
    const app = await open("./App.tsx", { ...desk, network: { ...server(), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }), [`GET ${URL}/api/status`]: () => ({ body: { ...status, decisions } }) }, clock: {} });
    const arrives = async (n: number) => { later.push(card(n)); decisions = [...decisions, { id: `D-010${n}`, kind: "decision", question: `Question ${n}?`, held: true }]; await app.clock!.runFor(31000); };
    await app.waitFor("id:page-card");
    await app.press("id:nav-machines");
    for (let i = 0; i < 4 && !app.shows("id:decision-notification"); i++) await arrives(i + 1);
    await app.press("id:decision-notification >> text:Look");
    await app.waitFor("id:page-card");
    expect(app.shows("id:decision-notification")).toBe(false);
  });

  test("a sign-in that arrives is named there too, though the server lists it nowhere", async () => {
    const later: unknown[] = [];
    const app = await open("./App.tsx", { ...desk, network: { ...server(), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }) }, clock: {} });
    await go(app, "machines");
    later.push({ id: "l1", ts: ts(59), from: "hub@studio", kind: "login", ref: "L-0003", text: "🔑 *L-0003* · Codex on studio needs to log in again\n1. Open: https://example.com/login" });
    for (let s = 0; s < 150 && !app.shows("id:decision-notification"); s++) await app.clock!.runFor(1000);
    await app.press("id:decision-notification >> text:Look");
    await app.waitFor("id:page-card >> id:login-link");
  });

  for (const size of [desk, phone]) test(`that note stands over the message box and can be put away, by its button and by Escape (${size.platform})`, async () => {
    const later: unknown[] = [];
    let decisions = status.decisions;
    const app = await open("./App.tsx", { ...size, network: { ...server(), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }), [`GET ${URL}/api/status`]: () => ({ body: { ...status, decisions } }) }, clock: {} });
    await go(app, "chat");
    await app.type("id:composer", "half a thought");
    for (const [ref, how] of [["D-0201", "button"], ["D-0202", "escape"]]) {
      later.push({ id: ref, ts: ts(59), from: "hub", kind: "decision", ref, text: "Ship it?", options: ["A: yes", "B: no"] });
      decisions = [...decisions, { id: ref, kind: "decision", question: "Ship it?", held: true }];
      for (let s = 0; s < 150 && !app.shows("id:decision-notification"); s++) await app.clock!.runFor(1000);
      const note = app.layout("id:decision-notification")!;
      expect(note.y + note.height).toBeLessThanOrEqual(app.layout("id:composer-area")!.y);
      if (how === "button") await app.press("id:decision-notification >> id:note-close"); else await app.keyboard.press("escape");
      expect(app.shows("id:decision-notification")).toBe(false);
      expect(app.value("id:composer")).toBe("half a thought");
    }
  });

  test("a file dropped anywhere goes with what is being written, or starts a job where nothing is", async () => {
    const png = `file://${here("icon.png")}`;
    for (const place of ["chat", "machines"] as const) {
      const app = await open("./App.tsx", { ...desk, platform: "linux", network: { ...server(), [`POST ${URL}/api/uploads`]: { body: { url: "/media/shot-1.png" } } } });
      await go(app, place);
      await app.dropFiles("id:drop-window", [png]);
      await app.waitFor("id:attachment");
      expect(app.count("id:attachment")).toBe(1);
      expect(app.shows("id:ask")).toBe(place === "machines");
    }
    // a dialog without a message box takes none, nor does the chat it covers
    const app = await open("./App.tsx", { ...desk, platform: "linux", network: server() });
    await go(app, "chat");
    await app.keyboard.press("mod+k");
    await app.waitFor("id:search-panel");
    await app.dropFiles("id:drop-window", [png]);
    await app.wait(200);
    expect(app.shows("id:attachment")).toBe(false);
    expect(app.shows("id:ask")).toBe(false);
  });
});

describe("an older server", () => {
  // the owner updates the Worker and the primary, the apps update themselves: an app may be ahead of both
  const none = { status: 404, body: { error: "not found" } };
  const { repos: _repos, notes: _notes, ...shop } = project("shop", "Shop");
  const old = (posts: { text: string }[] = []) => ({
    ...server(posts),
    [`GET ${URL}/api/settings`]: { body: {
      current: {}, options: { clis: [["claude"]], autonomy: ["assisted"] },
      effective: { agents: [{ id: "dev", clis: ["claude"], autonomy: "assisted" }], autonomy: "assisted", routines: [{ name: "triage-inbound", desc: "Sort the inbox", every: "30m", agent: "dev", enabled: true }], max_parallel: 2 },
    } },
    [`GET ${URL}/api/channels`]: { body: { channels: [shop] } },
    [`GET ${URL}/api/files/list?*`]: { status: 403, body: { error: "forbidden" } },
    [`GET ${URL}/api/files/search?*`]: none, [`GET ${URL}/api/skills`]: none, [`GET ${URL}/api/skills/get?*`]: none, [`GET ${URL}/api/tasks/get?*`]: none,
  });

  for (const [name, look] of [["a window", desk], ["a phone", phone]] as const) test(`${name}: every place opens, and work can still be given`, async () => {
    const posts: { text: string }[] = [];
    const app = await open("./App.tsx", { ...look, network: old(posts), clock: {} });
    await app.waitFor("id:needs-you");
    for (const place of [...PLACES, "today"] as const) {
      await go(app, place);
      await app.clock!.runFor(500);
    }
    await app.waitFor("id:needs-you");
    await (look === phone ? app.press("id:tab-action") : app.keyboard.press("mod+n"));
    await app.type("id:ask >> id:composer", "Check the links");
    await app.press("id:ask >> id:send");
    await app.clock!.runFor(8000);
    await app.waitUntil(() => posts.length === 1);
    expect(posts[0]).toMatchObject({ text: "Check the links" });
  });

  test("a status without its lists and settings that are none do not break the app", async () => {
    const app = await open("./App.tsx", { ...desk, network: {
      ...hub([], [{ id: "e1", ts: ts(-1), from: "lead@mac", kind: "notice", text: "Finished T-0007", ref: "T-0007" }]),
      [`GET ${URL}/api/feed`]: { body: { events: [{ id: "e1", ts: ts(-1), from: "lead@mac", kind: "notice", text: "Finished T-0007", ref: "T-0007" }] } },
      [`GET ${URL}/api/status`]: { body: { tasks: { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 1 }, decisions: [], recent: [], hosts: [] } },
      [`GET ${URL}/api/settings`]: { body: { ok: true } },
    } });
    await app.waitFor("text:Nothing waits for you");
    await app.press("id:nav-chat");
    await app.type("id:composer", "/status");
    await app.wait(100);
    expect(app.shows("id:composer")).toBe(true);
  });
});
