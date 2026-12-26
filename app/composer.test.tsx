// The message box and the panel a job is handed over in: sending, taking back, the commands, dictation, what became of it.
import { describe, expect, open, test } from "nsh/test";
import { createDemoHub } from "./demo";
import { URL, STORAGE, ts, go, hub, status } from "./testing";

type App = Awaited<ReturnType<typeof open>>;
type Posts = { text: string; reply_to?: string; channel?: string; client_id?: string }[];
const WINDOW = { width: 1200, height: 800, platform: "macos" } as const, PHONE = { width: 390, height: 844, platform: "ios" } as const;
/** The chat, opened from Today. */
async function chat(options: NonNullable<Parameters<typeof open>[1]>): Promise<App> {
  const app = await open("./App.tsx", { storage: STORAGE, ...options });
  await go(app, "chat");
  return app;
}
/** The panel a job is handed over in, opened from Today. */
async function ask(options: NonNullable<Parameters<typeof open>[1]>): Promise<App> {
  const app = await open("./App.tsx", { storage: STORAGE, ...options });
  await app.waitFor("1 waiting for you");
  await (app.shows("label:Hand over a job") ? app.press("label:Hand over a job") : app.keyboard.press("mod+n"));
  await app.waitFor("id:composer"); // Today has none of its own
  return app;
}
const view = (commands: unknown[]) => ({ current: { commands }, effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2, hosts: [{ host: "linux-box" }, { host: "win-pc" }] }, options: { clis: [], autonomy: [] } });
/** By then a client without a live connection has read the status again. */
const LATER = 125_000;
const DAILY = { name: "日报", text: "把今天各项目的进展整理成日报发给我" };
const server = (posts: Posts, updates = { n: 0 }) => ({
  ...hub(posts),
  [`GET ${URL}/api/settings`]: { body: view([DAILY]) },
  [`POST ${URL}/api/fleet/update`]: () => { updates.n++; return { body: { ok: true } }; },
});

describe("a message on its way", () => {
  test("looks sent right away; only a failure shows, and trying again sends at once", async () => {
    let fail = true;
    const attempts: string[] = [], posts: Posts = [], ok = hub(posts);
    const app = await chat({ ...WINDOW, clock: {}, network: { ...ok, [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => {
      attempts.push(JSON.parse(r.body!).client_id);
      return fail ? { status: 500, body: {} } : (ok as any)[`POST ${URL}/api/messages`](r);
    } } });
    await app.type("id:composer", "看一下日志");
    await app.submit("id:composer");
    await app.waitFor("id:timeline >> text:看一下日志");
    expect(app.value("id:composer")).toBe("");
    expect(app.shows("text:/Sending/")).toBe(false);
    await app.clock!.runFor(5100);
    await app.waitFor("id:send-failed");
    fail = false;
    await app.press("id:retry-send");
    await app.waitUntil(() => posts.length === 1, { timeout: 1000 }); // no second wait
    await app.waitUntil(() => !app.shows("id:send-failed"));
    expect(posts[0]).toMatchObject({ text: "看一下日志" });
    expect(attempts.length).toBe(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(attempts[0].startsWith("local:")).toBe(true);
  });

  test("one that failed can be taken back into the box", async () => {
    const app = await chat({ ...WINDOW, clock: {}, network: { ...hub([]), [`POST ${URL}/api/messages`]: { status: 500, body: {} } } });
    await app.type("id:composer", "没送到");
    await app.submit("id:composer");
    await app.clock!.runFor(5100);
    await app.waitFor("id:send-failed");
    await app.press("id:recall-send");
    await app.waitUntil(() => app.value("id:composer") === "没送到");
    expect(app.shows("id:send-failed")).toBe(false);
  });

  test("can be taken back for a few seconds: the words return and nothing is posted; then it leaves, and a check says so for a moment", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, network: hub(posts), clock: {} });
    await app.type("id:composer", "发错了");
    await app.submit("id:composer");
    await app.press("id:recall-send");
    await app.waitUntil(() => app.value("id:composer") === "发错了");
    await app.clock!.runFor(6000);
    expect(posts.length).toBe(0);
    await app.submit("id:composer");
    await app.waitFor("id:recall-send");
    expect(app.shows("id:sent-check")).toBe(false);
    await app.clock!.runFor(5100);
    await app.waitFor("id:sent-check");
    expect(posts.map((p) => p.text)).toEqual(["发错了"]);
    expect(app.shows("id:recall-send")).toBe(false);
    await app.clock!.runFor(4000);
    await app.waitUntil(() => !app.shows("id:sent-check"));
  });

  test("taken back while a reply is being written, its words join the reply", async () => {
    const posts: Posts = [], app = await chat({ ...WINDOW, network: hub(posts), clock: {} });
    await app.type("id:composer", "看一下日志");
    await app.submit("id:composer");
    await app.press("id:other-D-0001");
    await app.type("id:composer", "先等一周");
    await app.press("id:recall-send");
    expect(app.value("id:composer")).toBe("看一下日志\n先等一周");
    await app.submit("id:composer");
    await app.clock!.runFor(8000);
    expect(posts).toMatchObject([{ text: "看一下日志\n先等一周", reply_to: "D-0001" }]);
  });

  test("nothing moves when the hub has it and the way to take it back goes", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, clock: {}, network: hub(posts, [{ id: "above", ts: ts(1), from: "agent", kind: "notice", text: "上面的一句" }]) });
    await app.waitFor("text:上面的一句");
    await app.type("id:composer", "看一下");
    await app.submit("id:composer");
    await app.waitFor("id:recall-send");
    const gap = () => app.layout("text:看一下")!.y - app.layout("text:上面的一句")!.y;
    await app.clock!.runFor(400); // the bubble has settled
    const held = gap();
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    await app.waitUntil(() => !app.shows("id:recall-send"));
    expect(gap()).toBe(held);
  });
});

describe("commands", () => {
  test("\"/\" lists them; Return runs the first match: a saved one sends its text, the built-in updates the machines", async () => {
    const posts: Posts = [], updates = { n: 0 };
    const app = await chat({ ...WINDOW, clock: {}, network: server(posts, updates) });
    await app.type("id:composer", "/");
    await app.waitFor("id:command-builtin:update-fleet");
    await app.waitFor("id:command-saved:0");
    await app.type("id:composer", "日报");
    await app.waitUntil(() => !app.shows("id:command-builtin:update-fleet"));
    await app.keyboard.press("mod+enter");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: DAILY.text });
    expect(app.value("id:composer")).toBe("");
    expect(app.shows("id:commands")).toBe(false);

    app.onDialog((d) => (d.title === "Update all machines?" ? "Update" : null));
    await app.type("id:composer", "/Update");
    await app.press("id:command-builtin:update-fleet");
    await app.waitUntil(() => updates.n === 1);
    expect(posts.length).toBe(1);
  });

  test("the list takes the keyboard: Down picks the next, Return runs it, Escape closes", async () => {
    const posts: Posts = [], updates = { n: 0 };
    const app = await chat({ ...WINDOW, clock: {}, network: server(posts, updates) });
    await app.type("id:composer", "/");
    await app.waitFor("id:command-saved:0");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:commands"));
    expect(app.value("id:composer")).toBe("");
    await app.type("id:composer", "/");
    await app.waitFor("id:command-saved:0");
    await app.keyboard.press("down");
    await app.keyboard.press("mod+enter");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: DAILY.text });
    expect(updates.n).toBe(0);
  });

  test("the button lists them over words already written, which stay while one runs", async () => {
    const posts: Posts = [];
    const app = await chat({ ...PHONE, clock: {}, network: server(posts) });
    await app.press("id:slash");
    await app.waitFor("id:command-saved:0");
    await app.press("id:slash");
    await app.waitUntil(() => !app.shows("id:commands"));
    expect(app.value("id:composer")).toBe("");
    await app.type("id:composer", "写了一半");
    await app.press("id:slash");
    await app.press("id:command-saved:0");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: DAILY.text });
    expect(app.value("id:composer")).toBe("写了一半");
    expect(app.shows("id:commands")).toBe(false);
  });

  test("the settings that hold them are read once, however fast one types", async () => {
    let calls = 0;
    const app = await chat({ ...WINDOW, network: { ...hub([]), [`GET ${URL}/api/settings`]: () => { calls++; return { delay: 500, body: view([]) }; } } });
    await app.type("id:composer", "/status");
    await app.wait(700);
    expect(calls).toBe(1);
  });
});

describe("handing over a job", () => {
  /** A hub that makes a task of what it is sent, when told to. */
  const maker = (posts: Posts, more: object = {}) => {
    let now: object = status;
    const network = { ...server(posts), [`GET ${URL}/api/status`]: () => ({ body: now }), [`GET ${URL}/api/tasks/get?*`]: { body: { id: "T-0121", title: "查死链", agent: "noob", state: "active", runs: [] } }, ...more };
    return { network, make: (state = "active") => {
      const t = { id: "T-0121", title: "查死链", agent: "noob", host: "linux-box", state, message: "o1", started: ts(60) };
      now = { ...status, active: state === "active" ? [t, ...status.active] : status.active, recent: state === "active" ? status.recent : [t, ...status.recent] };
    } };
  };

  test("a phone says which task it became and that it started, and opens it", async () => {
    const posts: Posts = [], m = maker(posts);
    const app = await ask({ ...PHONE, network: m.network, clock: {} });
    await app.type("id:composer", "检查一下网站有没有死链");
    await app.press("id:send");
    await app.waitFor("id:ask-sent >> text:Handed over");
    expect(app.shows("id:ask-sent >> text:检查一下网站有没有死链")).toBe(true);
    expect(app.shows("id:ask-undo")).toBe(true);
    await app.clock!.runFor(5100);
    await app.waitFor("id:ask-chat"); // it may also get an answer instead of a task
    expect(posts.length).toBe(1);
    m.make("inbox");
    await app.clock!.runFor(LATER);
    await app.waitFor("id:ask-sent >> text:T-0121");
    expect(app.shows("id:ask-task-T-0121 >> text:In line")).toBe(true);
    expect(app.shows("id:ask-undo")).toBe(false);
    m.make();
    await app.clock!.runFor(LATER);
    await app.waitFor("id:ask-task-T-0121 >> text:Started on linux-box");
    await app.press("id:ask-open");
    await app.waitFor("id:page-task");
    await app.waitUntil(() => !app.shows("id:ask-close"));
  });

  test("a window opens the task by itself; one closed meanwhile does not come back", async () => {
    for (const closes of [false, true]) {
      const posts: Posts = [], m = maker(posts);
      const app = await ask({ ...WINDOW, network: m.network, clock: {} });
      await app.type("id:composer", "检查一下网站有没有死链");
      await app.keyboard.press("mod+enter");
      await app.waitFor("id:ask-sent");
      if (closes) { await app.press("id:ask-close"); await app.waitFor("id:sent-note >> text:Undo"); }
      await app.clock!.runFor(5100);
      m.make();
      await app.clock!.runFor(LATER);
      expect(posts.length).toBe(1);
      if (closes) { await app.waitFor("id:running-T-0121"); expect(app.shows("id:page-task")).toBe(false); }
      else { await app.waitFor("id:page-task"); await app.waitUntil(() => !app.shows("id:ask-close")); }
    }
  });

  test("taken back, the words stand in the field again; another can be written at once", async () => {
    const posts: Posts = [];
    const app = await ask({ ...PHONE, clock: {}, network: hub(posts) });
    await app.type("id:composer", "发错了");
    await app.press("id:send");
    await app.press("id:ask-undo");
    await app.waitUntil(() => app.shows("id:composer") && app.value("id:composer") === "发错了");
    await app.press("id:send");
    await app.press("id:ask-again");
    await app.waitFor("id:composer");
    expect(app.value("id:composer")).toBe("");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "发错了" });
  });

  test("taken back after the panel was closed, it opens again with the words and the project; the next job starts without one", async () => {
    const posts: Posts = [], chans = [{ slug: "site", name: "Site", status: "active", created: ts(-900), last_activity: ts(5), stale: false, count: 0, refs: [], items: [] }];
    const app = await ask({ ...WINDOW, network: { ...hub(posts), [`GET ${URL}/api/channels`]: { body: { channels: chans } } }, clock: {} });
    await app.waitFor("text:Site");
    await app.press("id:ask-project");
    await app.press("id:ask-project-site");
    await app.type("id:composer", "发错了");
    await app.keyboard.press("mod+enter");
    await app.waitFor("id:ask-sent");
    await app.press("id:ask-close");
    await app.press("id:sent-note >> text:Undo");
    await app.waitFor("id:ask-project >> text:Site");
    expect(app.value("id:ask >> id:composer")).toBe("发错了");
    await app.press("id:ask >> id:send");
    await app.press("id:ask-close");
    await app.clock!.runFor(8000);
    expect(posts).toMatchObject([{ text: "发错了", channel: "site" }]);
    await app.keyboard.press("mod+n");
    await app.waitFor("id:ask-project >> text:No project");
  });

  test("words found by the search go on a line of their own under what is half written", async () => {
    const app = await ask({ ...WINDOW, network: server([]) });
    await app.type("id:composer", "先说一句");
    await app.press("id:ask-close");
    await app.keyboard.press("mod+k");
    await app.type("id:search-field", "死链");
    await app.press("text:Hand over a job");
    await app.waitFor("id:ask");
    expect(app.value("id:ask >> id:composer")).toBe("先说一句\n死链");
  });

  test("one that could not be sent says so, keeps the words and is tried again", async () => {
    let fail = true;
    const posts: Posts = [], ok = hub(posts);
    const app = await ask({ ...PHONE, clock: {}, network: { ...ok, [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => (fail ? { status: 500, body: {} } : (ok as any)[`POST ${URL}/api/messages`](r)) } });
    await app.type("id:composer", "看一下日志");
    await app.press("id:send");
    await app.clock!.runFor(5100);
    await app.waitFor("id:ask-sent >> text:Not sent");
    fail = false;
    await app.press("id:ask-retry");
    await app.waitUntil(() => posts.length === 1, { timeout: 1000 });
    await app.waitFor("id:ask-sent >> text:Handed over");
  });

  test("an answer without a task is shown in place, and leads to the chat", async () => {
    const posts: Posts = [], said: unknown[] = [];
    const app = await ask({ ...PHONE, clock: {}, network: { ...hub(posts), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: said.splice(0) } }) } });
    await app.type("id:composer", "你好");
    await app.press("id:send");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    said.push({ id: "z1", ts: new Date(Date.now() + 1000).toISOString(), from: "hub", kind: "notice", text: "你好，有什么要做的？" });
    await app.clock!.runFor(20_000);
    await app.waitFor("id:ask-reply >> text:你好，有什么要做的？");
    await app.press("id:ask-chat");
    await app.waitFor("id:page-chat");
    await app.waitFor("id:timeline >> text:你好，有什么要做的？");
  });

  test("a job handed over before is written again with one press, never over the owner's words, and goes to the project picked", async () => {
    const posts: Posts = [];
    const before = { id: "j1", ts: ts(20), from: "owner", kind: "owner", text: "帮我汇总一下本周的 issue" };
    const chans = [{ slug: "site", name: "Site", goal: "上线新网站", status: "active", created: ts(-900), last_activity: ts(5), stale: false, count: 0, refs: [], items: [] }];
    const app = await ask({ ...PHONE, clock: {}, network: { ...hub(posts, [before]), [`GET ${URL}/api/channels`]: { body: { channels: chans } } } });
    await app.type("id:composer", "先说一句");
    await app.press("id:ask-recent >> text:帮我汇总一下本周的 issue");
    expect(app.value("id:composer")).toBe("先说一句\n帮我汇总一下本周的 issue");
    await app.press("id:ask-project");
    await app.press("id:ask-project-site");
    await app.waitFor("id:ask-project >> text:Site");
    await app.press("id:send");
    await app.waitFor("id:ask-sent >> text:Site");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "先说一句\n帮我汇总一下本周的 issue", channel: "site" });
  });

  test("\"Update all machines\" shows what each waits for; a no to the question changes nothing", async () => {
    let asked = false;
    const at = new Date().toISOString();
    const posts: Posts = [];
    const app = await ask({ ...PHONE, clock: {}, network: { ...server(posts), [`POST ${URL}/api/fleet/update`]: () => { asked = true; return { body: { ok: true } }; },
      [`GET ${URL}/api/status`]: () => ({ body: asked ? { ...status, update: { at }, hosts: [{ ...status.hosts[0], update: { at, ts: at, state: "waiting" } }] } : status }) } });
    let answer = "Cancel";
    app.onDialog(() => answer);
    await app.press("id:slash");
    await app.press("id:command-builtin:update-fleet");
    await app.waitUntil(() => app.dialogs().length === 1);
    await app.clock!.runFor(200);
    expect(app.shows("id:ask-update")).toBe(false);
    answer = "Update";
    await app.press("id:slash");
    await app.press("id:command-builtin:update-fleet");
    await app.waitFor("id:ask-update");
    await app.clock!.runFor(LATER);
    await app.waitFor("id:ask-machine-linux-box >> text:After “截图检查 gallery”");
    expect(app.shows("id:ask-update >> text:1 updates after its tasks")).toBe(true);
    expect(app.shows("text:win-pc")).toBe(true); // offline, so it does not report
    await app.press("id:ask-again");
    await app.waitFor("id:composer");
    expect(posts).toEqual([]);
  });

  test("Escape closes the panel; the words stay for the next time", async () => {
    const app = await ask({ ...WINDOW, network: hub([]) });
    await app.type("id:composer", "写了一半");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:ask-close"));
    await app.keyboard.press("mod+n");
    await app.waitFor("id:composer");
    expect(app.value("id:composer")).toBe("写了一半");
  });

  test("the demo makes a finished task of a message, and says whose it is", async () => {
    const demo = createDemoHub({ pace: 0 });
    const frames: string[] = [];
    demo.connect((f) => frames.push(f));
    const before = demo.status().tasks.done;
    const sent = (await demo.handle("POST", "/api/messages", { text: "Check the website for broken links" })).data as { id: string };
    expect(demo.status().tasks.done).toBe(before + 1);
    expect(demo.status().recent!.some((t) => t.message === sent.id)).toBe(true);
    const feed = (await demo.handle("GET", "/api/feed")).data as { events: { from: string; text: string }[] };
    expect(feed.events.some((e) => e.from === "noob@studio" && e.text.includes("214 links"))).toBe(true);
    expect(frames.some((f) => f.includes("$status"))).toBe(true);
  });
});

// These pass in continuous integration only: the local tool replaces the microphone.
describe("voice input", () => {
  test("the microphone dictates into the box until pressed again; nothing is sent", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, network: hub(posts) });
    await app.waitFor("label:Voice input");
    await app.type("id:composer", "提醒我：");
    await app.press("label:Voice input");
    await app.waitFor("id:dictating >> text:Listening…");
    const requests = (await app.fake("nsh-extra/speech", "requests", [])) as { lang: string }[];
    expect(requests.map((r) => r.lang)).toEqual(["zh-CN"]);
    // interim results replace each other; the words land after what was typed
    await app.fake("nsh-extra/speech", "hear", ["明天"]);
    expect(app.value("id:composer")).toBe("提醒我：明天");
    await app.fake("nsh-extra/speech", "hear", ["明天上午开会"]);
    expect(app.value("id:composer")).toBe("提醒我：明天上午开会");
    await app.press("label:Stop voice input");
    await app.waitFor("label:Voice input");
    expect(app.value("id:composer")).toBe("提醒我：明天上午开会");
    expect(app.shows("id:dictating")).toBe(false);
    expect(posts).toEqual([]);
  });

  test("sending while listening stops it; a refused microphone is explained", async () => {
    const app = await chat({ ...WINDOW, network: hub([]) });
    await app.waitFor("label:Voice input");
    await app.press("label:Voice input");
    await app.fake("nsh-extra/speech", "hear", ["看一下日志"]);
    expect(app.value("id:composer")).toBe("看一下日志");
    await app.press("id:send");
    await app.waitFor("label:Voice input");
    expect(app.value("id:composer")).toBe("");

    await app.press("label:Voice input");
    await app.fake("nsh-extra/speech", "end", ["not-allowed"]);
    await app.waitFor("text:/No microphone or speech recognition permission/");
    expect(app.shows("label:Stop voice input")).toBe(false);
  });

  test("in a browser, a refused microphone points to the browser's settings", async () => {
    const app = await chat({ ...WINDOW, platform: "web", network: hub([]) });
    await app.waitFor("label:Voice input");
    await app.press("label:Voice input");
    await app.waitFor("label:Stop voice input");
    await app.fake("nsh-extra/speech", "end", ["not-allowed"]);
    await app.waitFor("text:/Allow the microphone in your browser settings/");
    expect(app.shows("text:/System Settings/")).toBe(false);
  });

  test("handing over a job by voice on a phone: one key stops it, and the words stay", async () => {
    const posts: Posts = [];
    const app = await ask({ ...PHONE, network: hub(posts) });
    await app.waitFor("label:Voice input");
    await app.press("label:Voice input");
    await app.waitFor("label:Stop voice input");
    expect(app.shows("label:Voice input")).toBe(false);
    expect(app.shows("id:send")).toBe(false); // the stop key stands in its place
    await app.fake("nsh-extra/speech", "hear", ["部署一下"]);
    await app.press("label:Stop voice input");
    await app.waitFor("label:Voice input");
    expect(app.value("id:composer")).toBe("部署一下");
    expect(posts).toEqual([]);
  });
});
