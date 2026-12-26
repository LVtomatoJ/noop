// The conversation with Noob: how it moves, what is read, what a message can do, and the cards among them.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, events, go, status, prDecision, hub } from "./testing";

type App = Awaited<ReturnType<typeof open>>;
type Posts = { text: string; reply_to?: string; channel?: string }[];
const WINDOW = { width: 1200, height: 800, platform: "macos" } as const, PHONE = { width: 390, height: 800, platform: "ios" } as const;
/** The chat, opened from Today. */
async function chat(options: NonNullable<Parameters<typeof open>[1]>): Promise<App> {
  const app = await open("./App.tsx", { storage: STORAGE, ...options });
  await go(app, "chat");
  return app;
}
const back = async (app: App, page: string) => { await app.waitFor(`id:page-${page} >> id:back`); await app.press(`id:page-${page} >> id:back`); await app.waitUntil(() => !app.shows(`id:page-${page}`)); };
/** These cards wait besides D-0001: one the hub no longer lists is settled. */
const waits = (posts: Posts, extra: unknown[], ...ids: string[]) => ({
  ...hub(posts, extra), [`GET ${URL}/api/status`]: { body: { ...status, decisions: [...status.decisions, ...ids.map((id) => ({ id, kind: id[0] === "P" ? "proposals" : "decision", question: "" }))] } },
});
const many = (n: number, word: string, at = (i: number) => ts(10 + i / 100)) => Array.from({ length: n }, (_, i) => ({ id: `${word}-${i}`, ts: at(i), from: "agent", kind: "notice", text: `${word} message ${i}` }));

describe("the timeline", () => {
  test("recycles its messages", async () => {
    const app = await chat({ ...PHONE, network: hub([], many(90, "Long")) });
    await app.waitFor("Long message 89");
    expect(app.shows("Long message 0")).toBe(false);
    await app.scroll("id:timeline", -20000);
    await app.waitFor("Long message 0");
    expect(app.shows("Long message 89")).toBe(false);
    await app.scroll("id:timeline", 20000);
    await app.waitFor("Long message 89");
    expect(app.shows("Long message 0")).toBe(false);
  });

  test("sending while reading history keeps the place; a note says it was sent and takes it back", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, clock: {}, network: hub(posts, many(120, "Read")) });
    await app.waitFor("Read message 119");
    await app.clock!.runFor(300);
    await app.scroll("id:timeline", -2500);
    await app.waitFor("label:Back to bottom");
    const onScreen = () => app.texts().filter((t) => t.startsWith("Read message"));
    const before = onScreen();
    await app.type("id:composer", "顺带一句");
    await app.keyboard.press("mod+enter");
    await app.waitFor("id:sent-note >> text:Undo");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    await app.clock!.runFor(4000);
    expect(app.shows("id:sent-note")).toBe(false);
    expect(app.shows("label:Back to bottom")).toBe(true); // still reading where it was
    expect(app.shows("label:/new message/")).toBe(false); // the owner's own message is not news to them
    expect(onScreen().filter((t) => !before.includes(t))).toEqual([]);
    await app.press("label:Back to bottom");
    await app.waitFor("id:timeline >> text:顺带一句");
    await app.waitUntil(() => !app.shows("label:Back to bottom"));
  });

  for (const size of [PHONE, WINDOW]) test(`a sent message is the last one at once, though the device's clock is behind the hub's (${size.platform})`, async () => {
    const posts: Posts = [];
    const app = await chat({ ...size, network: hub(posts, many(60, "Ahead", (i) => new Date(Date.now() + 90_000 - (60 - i) * 1000).toISOString())) });
    await app.waitFor("Ahead message 59");
    await app.wait(300);
    for (const text of ["马上出现", "紧接着也出现"]) {
      await app.type("id:composer", text);
      if (size === PHONE) await app.press("label:Send");
      else await app.keyboard.press("mod+enter");
      await app.waitFor(`id:timeline >> text:${text}`, { timeout: 1000 });
      expect(posts.length).toBe(0); // before the hub has it
    }
  });

  test("the newest 200 messages show; older ones load on request", async () => {
    const app = await chat({ ...PHONE, network: hub([], many(250, "Paged", (i) => ts(i / 5))) });
    await app.waitFor("Paged message 249");
    const toTop = async (seen: string) => { for (let i = 0; i < 100 && !app.shows(seen); i++) await app.scroll("id:timeline", -2000).catch(() => {}); };
    await toTop("id:timeline-more");
    expect(app.shows("id:timeline-more")).toBe(true);
    expect(app.shows("Paged message 0")).toBe(false);
    await app.press("id:timeline-more");
    await toTop("Paged message 0");
    expect(app.shows("Paged message 0")).toBe(true);
  });

  for (const size of [PHONE, WINDOW, { ...PHONE, platform: "android" as const }]) test(`a new message leaves a timeline scrolled up where it is; at the end it follows (${size.platform})`, async () => {
    const later: unknown[] = [];
    const arrive = (text: string) => later.push({ id: text, ts: new Date().toISOString(), from: "agent", kind: "notice", text });
    const app = await chat({ ...size, clock: {}, network: { ...hub([], many(250, "Tail")), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }) } });
    await app.waitUntil(() => app.texts().some((text) => text.startsWith("Tail message")));
    if (app.shows("label:Back to bottom")) await app.press("label:Back to bottom");
    await app.waitFor("Tail message 249");
    await app.clock!.runFor(300); // the first measurements and the first scroll settle
    expect(app.shows("label:Back to bottom")).toBe(false);

    // Just off the end, closer than a message: it stays put and counts what came below.
    await app.scroll("id:timeline", size.platform === "ios" ? -40 : -240);
    await app.waitFor("label:Back to bottom");
    arrive("Below the fold");
    await app.clock!.runFor(10_000);
    await app.waitFor("label:1 new message");
    await app.clock!.runFor(300); // following would reach the end, and the end clears the count
    expect(app.shows("label:1 new message")).toBe(true);

    // Further up, what is on screen does not change.
    await app.scroll("id:timeline", -1500);
    const onScreen = () => app.texts().filter((t) => t.startsWith("Tail message"));
    const before = onScreen();
    expect(before.length).toBeGreaterThan(0);
    arrive("Further below");
    await app.clock!.runFor(10_000);
    await app.waitFor("label:2 new messages");
    await app.clock!.runFor(300);
    // Rows mounted around the viewport come and go; none from nearer the end may appear.
    expect(onScreen().filter((t) => !before.includes(t))).toEqual([]);

    // Back at the end, new messages show by themselves.
    await app.press("id:to-end");
    await app.waitFor("Further below");
    await app.waitUntil(() => !app.shows("id:to-end"));
    arrive("Followed");
    await app.clock!.runFor(10_000);
    await app.waitFor("Followed");
    expect(app.shows("id:to-end")).toBe(false);
  });

  test("messages that arrive together are all counted", async () => {
    const later: unknown[] = [];
    const app = await chat({ ...WINDOW, clock: {}, network: { ...hub([], many(120, "Old")), [`GET ${URL}/api/feed?*`]: () => ({ body: { events: later.splice(0) } }) } });
    await app.waitFor("Old message 119");
    await app.clock!.runFor(300);
    await app.scroll("id:timeline", -1500);
    await app.waitFor("label:Back to bottom");
    later.push(...[1, 2, 3].map((n) => ({ id: `b${n}`, ts: new Date(Date.now() + n).toISOString(), from: "agent", kind: "notice", text: `Batch ${n}` })));
    await app.clock!.runFor(10_000);
    await app.waitFor("label:3 new messages");
  });

  test("a new message preserves existing content", async () => {
    let arrival = false;
    const old = { id: "old", ts: "2026-11-07T01:00:00Z", from: "lead", kind: "notice", text: "Existing message stays in place" };
    const next = { id: "next", ts: "2026-11-07T02:00:00Z", from: "lead", kind: "notice", text: "New message enters smoothly" };
    const app = await chat({ width: 600, height: 800, clock: {}, network: {
      [`GET ${URL}/api/feed`]: { body: { events: [old] } },
      [`GET ${URL}/api/feed?*`]: () => ({ body: { events: arrival ? [next] : [] } }),
      [`GET ${URL}/api/status`]: { body: { tasks: {}, active: [], decisions: [], recent: [], hosts: [] } },
    } });
    await app.waitFor(old.text);
    arrival = true;
    await app.clock!.runFor(10_000);
    await app.waitFor(next.text);
    await app.clock!.runFor(300);
    expect(app.shows(old.text)).toBe(true);
  });

  test("days, a card that waits, a card already answered and the owner's words; what the hub notes for itself stays out", async () => {
    const app = await chat({ ...WINDOW, network: hub([]) });
    await app.waitFor("id:card-D-0001");
    expect(app.shows(new Date(events[0].ts).toDateString() === new Date().toDateString() ? "Today" : "Yesterday")).toBe(true);
    // the card speaks of its answers by their letters, so they keep them
    expect(app.shows("id:opt-D-0001-B >> text:B: 升级 · Recommended")).toBe(true);
    // the answered list is one line
    expect(app.shows("id:replied-P-0002")).toBe(true);
    expect(app.shows("id:proposal-P-0002-1")).toBe(false);
    expect(app.shows("text:P-0002 1")).toBe(false); // the owner's answer in words
    expect(app.shows("text:/设置已更新/")).toBe(false);
  });

  test("an empty chat says what it is for", async () => {
    const app = await chat({ ...PHONE, network: { ...hub([]), [`GET ${URL}/api/feed`]: { body: { events: [] } } } });
    await app.waitFor("id:conversation-empty >> text:Say what you need");
    expect(app.shows("id:conversation-loading")).toBe(false);
  });
});

describe("what is read", () => {
  const seen = (upTo: number) => ({ ...STORAGE, "hub.lastSeen": events[upTo].ts });
  test("the first unread message stands under a line, also where a hidden one came first", async () => {
    for (const upTo of [0, 3]) {
      const app = await chat({ ...WINDOW, storage: seen(upTo), network: hub([]) });
      await app.waitFor("id:unread >> text:New messages");
    }
  });

  test("a card the hub has already closed is no longer asked, though its ask stays in the feed", async () => {
    const app = await chat({ ...WINDOW, network: { ...hub([]), [`GET ${URL}/api/status`]: { body: { ...status, decisions: [] } } } });
    await app.waitFor("text:/要不要升级依赖/");
    expect(app.shows("id:opt-D-0001-B")).toBe(false);
    expect(app.shows("label:/waiting for you/")).toBe(false);
  });

  test("a message marked unread stays unread until it is read by hand, or everything is", async () => {
    const app = await chat({ ...WINDOW, storage: seen(0), network: hub([]) });
    await app.waitFor("id:toggle-read-e6");
    await app.waitUntil(() => app.count("id:unread-dot-e6") === 0);
    await app.press("id:toggle-read-e6");
    await app.waitFor("id:unread-dot-e6");
    await go(app, "today");
    await app.waitFor("id:nav-chat >> label:1 unread");
    await go(app, "chat");
    await app.waitFor("id:unread-dot-e6"); // seeing it again does not read it
    await app.press("id:toggle-read-e6");
    await app.waitUntil(() => !app.shows("id:unread-dot-e6"));
    await app.press("id:toggle-read-e6");
    await go(app, "today");
    await app.waitFor("id:nav-chat >> label:1 unread");
    await app.rightClick("id:nav-chat");
    await app.press("id:read-all");
    await app.waitUntil(() => !app.shows("id:nav-chat >> label:1 unread"));
    await go(app, "chat");
    await app.waitFor("id:toggle-read-e6");
    expect(app.shows("id:unread-dot-e6")).toBe(false);
    expect(app.storage()["hub.markedUnread"]).toBe("[]");
  });
});

describe("a card in the chat", () => {
  test("is answered with one press, which can be taken back", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, clock: {}, network: hub(posts) });
    await app.press("id:opt-D-0001-B");
    await app.waitFor("id:replied-D-0001 >> text:B: 升级"); // before it has left
    expect(app.shows("id:opt-D-0001-B")).toBe(false);
    await app.press("id:recall-send");
    await app.waitFor("id:opt-D-0001-B");
    await app.press("id:opt-D-0001-A");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "D-0001 A" });
    expect(app.shows("id:replied-D-0001")).toBe(true);
  });

  test("opens its page, and so does the line it leaves", async () => {
    const app = await chat({ ...WINDOW, network: hub([]) });
    await app.press("id:open-D-0001");
    await app.waitFor("id:page-card");
    await back(app, "card");
    await app.press("id:replied-P-0002");
    await app.waitFor("id:page-card");
  });

  test("asked again: only the newest one can be answered", async () => {
    const posts: Posts = [];
    const again = [
      { id: "r1", ts: ts(10), from: "hub", kind: "decision", ref: "D-0801", text: "发布 1.4.0 吗？", options: ["A: 发布 1.4.0", "B: 再等等"] },
      { id: "r2", ts: ts(20), from: "hub", kind: "decision", ref: "D-0801", text: "发布 1.4.1 吗？", options: ["A: 发布 1.4.1", "B: 再等等"] },
    ];
    const app = await chat({ ...WINDOW, height: 1100, clock: {}, network: waits(posts, again, "D-0801") });
    await app.waitFor("id:replaced-r1");
    expect(app.shows("id:replaced-r2")).toBe(false);
    expect(app.count("id:opt-D-0801-A")).toBe(1);
    await app.press("id:msg-r2 >> id:opt-D-0801-A");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts.map((p) => p.text)).toEqual(["D-0801 A"]);
  });

  test("one settled elsewhere is not said to have an answer given before it was asked", async () => {
    const past = [
      { id: "r1", ts: ts(10), from: "owner", kind: "owner", text: "D-0801 B" },
      { id: "r2", ts: ts(20), from: "hub", kind: "decision", ref: "D-0801", text: "发布 1.4.1 吗？", options: ["A: 发布 1.4.1", "B: 再等等"] },
    ];
    const app = await chat({ ...WINDOW, network: hub([], past) });
    await app.waitFor("id:replied-D-0801 >> text:settled");
  });

  test("can be ignored, or answered in the owner's own words", async () => {
    const posts: Posts = [];
    const app = await chat({ ...WINDOW, clock: {}, network: waits(posts, [prDecision], "D-H0003") });
    await app.press("id:ignore-D-H0003");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "D-H0003 忽略" });
    await app.waitFor("id:replied-D-H0003 >> text:Ignored");
    await app.press("id:other-D-0001");
    await app.waitFor("id:reply-chip >> text:要不要升级依赖？建议：B");
    await app.type("id:composer", "先等一周");
    await app.keyboard.press("mod+enter");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(2);
    expect(posts[1]).toMatchObject({ text: "先等一周", reply_to: "D-0001" });
    expect(app.value("id:composer")).toBe("");
  });

  test("a bare choice and the number keys answer the newest card that waits and offers it, never a settled one or a sign-in", async () => {
    const over = { ...prDecision, ts: ts(1) }, login = { id: "l1", ts: ts(58), from: "hub@studio", kind: "login", ref: "L-0003", text: "Sign in to Codex on studio\n1. Open: https://example.com/login" };
    for (const [how, sent] of [["key", { text: "D-0001 A" }], ["b", { text: "b", reply_to: "D-0001" }], ["bb", { text: "bb" }]] as const) {
      const posts: Posts = [];
      const app = await chat({ ...WINDOW, network: hub(posts, [over, login]), clock: {} });
      await app.waitFor("id:replied-D-H0003 >> text:settled");
      if (how === "key") await app.keyboard.press("1");
      else { await app.type("id:composer", how); await app.submit("id:composer"); }
      await app.clock!.runFor(8000);
      await app.waitUntil(() => posts.length === 1);
      expect({ text: posts[0].text, reply_to: posts[0].reply_to }).toEqual({ reply_to: undefined, ...sent });
    }
  });

  test("a list keeps what was picked while its row is recycled", async () => {
    const proposal = { id: "proposal-long", ts: ts(8), from: "hub", kind: "proposals", ref: "P-0900", text: "请选择\n1. 保存选择" };
    const app = await chat({ ...PHONE, network: waits([], [proposal, ...many(90, "Recycled")], "P-0900") });
    await app.waitFor("Recycled message 89");
    await app.scroll("id:timeline", -20000);
    await app.waitFor("id:proposal-P-0900-1");
    await app.press("id:proposal-P-0900-1");
    await app.waitFor("Approve selected (1)");
    await app.scroll("id:timeline", 20000);
    await app.waitFor("Recycled message 89");
    await app.scroll("id:timeline", -20000);
    await app.waitFor("Approve selected (1)");
  });

  test("its PR references are links, ids are chips, and its answers shorten PR links", async () => {
    const app = await chat({ ...WINDOW, network: waits([], [prDecision], "D-H0003") });
    await app.waitFor("text:/D-H0002/");
    expect(app.shows("id:opt-D-H0003-A >> text:/squash 合并 nsh#747 — 进入发布/")).toBe(true);
    expect(app.shows("text:/github\\.com\\/acme\\/nsh/")).toBe(false);
    await app.press("text:nsh #747");
    expect(app.openedUrls()).toEqual(["https://github.com/acme/nsh/issues/747"]);
    expect(app.shows("text:/other#3/")).toBe(true); // repositories no link names stay text
    // the recommendation marks its answer instead of a line of its own
    expect(app.shows("text:/建议：\\*?A/")).toBe(false);
    expect(app.shows("text:/· Recommended/")).toBe(true);
  });
});

describe("a message", () => {
  for (const os of ["macos", "linux"] as const) test(`a task's or a card's id opens it on ${os}; a GitHub PR link stays a plain link`, async () => {
    const extra = [{ id: "e30", ts: ts(40), from: "dev@linux-box", kind: "notice", text: "按 D-0408 选 A 处理" }];
    const app = await chat({ ...WINDOW, platform: os, network: hub([], extra) });
    await app.waitFor("text:app#42");
    expect(app.shows("text:/github\\.com\\/acme\\/app/")).toBe(false);
    await app.press("text:app#42");
    expect(app.openedUrls()).toEqual(["https://github.com/acme/app/pull/42"]);
    expect(app.shows("id:task-chip-T-0005")).toBe(os !== "macos");
    await app.press(os === "macos" ? "text:T-0005" : "id:task-chip-T-0005");
    await app.waitFor("id:page-task");
    await back(app, "task");
    await app.press(os === "macos" ? "text:D-0408" : "id:card-chip-D-0408");
    await app.waitFor("id:page-card");
  });

  test("an id inside a file path stays plain text; one on its own is a chip", async () => {
    const extra = [{ id: "e30", ts: ts(40), from: "dev@linux-box", kind: "notice", text: "依据 tasks/done/T-0005.md 和 D-0294/notes，不重复 T-0005" }];
    const app = await chat({ ...WINDOW, platform: "linux", network: hub([], extra) });
    await app.waitFor("text:/tasks\\/done\\/T-0005\\.md/");
    expect(app.shows("text:/D-0294\\/notes/")).toBe(true);
    // the chip of the id on its own (the earlier message has one too)
    expect(app.shows("id:task-chip-T-0005 >> nth=1")).toBe(true);
    expect(app.shows("id:task-chip-T-0005 >> nth=2")).toBe(false);
  });

  test("about a task it names the task and its state on a light line that opens it", async () => {
    const said = [{ id: "r1", ts: ts(5), from: "dev@linux-box", kind: "notice", ref: "T-0005", text: "Opened PR #42 and asked about the release." }];
    for (const scheme of ["light", "dark"] as const) {
      const app = await chat({ ...WINDOW, network: {
        ...hub([], said),
        [`GET ${URL}/api/status`]: { body: { ...status, recent: [{ ...status.recent[0], state: "blocked" }] } },
        [`GET ${URL}/api/tasks/get?*`]: { body: { id: "T-0005", title: "修复登录页", agent: "dev", state: "blocked", created: ts(1), runs: [] } },
      } });
      app.setColorScheme(scheme);
      await app.waitFor("id:task-ref-T-0005 >> text:/Needs your decision/");
      await app.press("id:task-ref-T-0005");
      await app.waitFor("id:page-task");
    }
  });

  test("a bare #746 links to the repository its thread names", async () => {
    const thread = [
      prDecision,
      { id: "e10", ts: ts(10), from: "owner", kind: "owner", ref: "T-0129", text: "Review NSH#746, 754 770" },
      { id: "e11", ts: ts(11), from: "lead@linux-box", kind: "notice", ref: "T-0129", text: "都审完了。可以合并：#746（重跑 CI）、#770（要等 `#763` 先合）。" },
    ];
    const app = await chat({ ...WINDOW, network: hub([], thread) });
    await app.waitFor("text:#770");
    await app.press("text:#770");
    await app.press("text:NSH#746");
    expect(app.openedUrls()).toEqual(["https://github.com/acme/nsh/issues/770", "https://github.com/acme/nsh/issues/746"]);
  });

  test("a paragraph links each PR once: the bare URL after its ref is dropped", async () => {
    const thread = [{ id: "e10", ts: ts(10), from: "reviewer@linux-box", kind: "notice", text: "已评审 NSH #1394 https://github.com/acme/nsh/pull/1394 ，没发现问题。" }];
    const app = await chat({ ...WINDOW, network: hub([], thread) });
    await app.waitFor("text:NSH #1394");
    expect(app.shows("text:nsh#1394")).toBe(false);
    await app.press("text:NSH #1394");
    expect(app.openedUrls()).toEqual(["https://github.com/acme/nsh/issues/1394"]);
  });

  test("an answer quotes the card it replies to; the quote shows it whole and leads to it", async () => {
    const reply = { id: "e9", ts: ts(9), from: "owner", kind: "owner", ref: "D-0001", text: "B，但先跑一遍测试" };
    const app = await chat({ ...WINDOW, network: hub([], [reply]) });
    await app.waitFor("id:reply-to-D-0001 >> text:/要不要升级依赖/");
    await app.press("id:reply-to-D-0001");
    await app.waitFor("id:reply-preview-D-0001");
    await app.press("id:reply-goto-D-0001");
    await app.waitFor("id:page-card");
  });

  test("a reply names its task and quotes the message", async () => {
    const posts: Posts = [];
    const said = { id: "e9", ts: ts(9), from: "dev@linux-box", kind: "notice", ref: "T-0125", text: "\n  \t nsh #812   主要修的是文字排版\n细节在 PR 里" };
    const app = await chat({ ...WINDOW, clock: {}, network: hub(posts, [said]) });
    await app.waitFor("id:reply-e9");
    expect(app.shows("id:reply-e1")).toBe(false); // a message with no task can't be replied to
    await app.hover("text:/主要修的是文字排版/");
    await app.press("id:reply-e9");
    await app.waitFor("id:reply-chip >> text:nsh #812 主要修的是文字排版");
    expect(app.shows("id:reply-chip >> text:/Noob/")).toBe(false); // no name: everything is said by Noob
    await app.type("id:composer", "为何我看图片不清晰呢");
    await app.press("id:send");
    await app.clock!.runFor(5100);
    expect(posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ text: "为何我看图片不清晰呢", reply_to: "T-0125" });
    expect(app.shows("id:reply-chip")).toBe(false);
    await app.waitFor("id:reply-to-T-0125 >> text:/nsh #812 +主要修的是文字排版/");
  });

  test("quick actions copy its text and reply to its task: buttons in a window, a menu on a phone", async () => {
    const done = { id: "e8", ts: ts(8), from: "lead@mac", kind: "notice", ref: "T-0009", text: "T-0009 已完成，PR 已开" };
    for (const size of [WINDOW, PHONE]) {
      const app = await chat({ ...size, network: hub([], [done]) });
      const act = async (what: string) => { if (size === PHONE) await app.press("id:more-e8"); await app.press(`id:${what}-e8`); };
      await app.waitFor("text:/已完成，PR 已开/");
      if (size === WINDOW) await app.hover("text:/已完成，PR 已开/");
      await act("copy");
      await app.waitUntil(() => app.clipboard() === "T-0009 已完成，PR 已开");
      await app.waitFor("label:Copied");
      expect(app.shows("id:reply-e2")).toBe(false); // an open question answers through its card
      await act("reply");
      await app.waitFor("id:reply-chip >> text:T-0009 已完成，PR 已开");
    }
  });

  test("a long text is folded until it is asked for, and folds again", async () => {
    const long = { id: "e12", ts: ts(12), from: "dev@linux-box", kind: "notice", text: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join("\n\n") };
    const app = await chat({ ...PHONE, network: hub([], [long]) });
    await app.press("id:unfold-e12 >> text:Show all");
    await app.press("id:unfold-e12 >> text:Show less");
    await app.waitFor("id:unfold-e12 >> text:Show all");
  });

  test("on macOS a press on the messages or on a report takes the keyboard from the composer", async () => {
    const talk = [
      { id: "c2", ts: ts(41), from: "lead@primary", kind: "notice", text: "日文已完成 80%，剩下 API 文档" },
      { id: "c3", ts: ts(42), from: "lead@primary", kind: "notice", text: "日文报告", attachments: ["/media/1762650000000-ja.md"] },
    ];
    const app = await chat({ ...WINDOW, network: { ...hub([], talk), [`GET ${URL}/media/*`]: { body: "# Japanese\n\nAll strings are translated." } } });
    await app.waitFor("text:日文已完成 80%，剩下 API 文档");
    await app.type("id:composer", "草稿");
    const draft = app.value("id:composer");
    await app.drag("text:日文已完成 80%，剩下 API 文档", { x: 40, y: 0 });
    await app.keyboard.press("x");
    expect(app.value("id:composer")).toBe(draft);
    // the report stays closed until the owner opens it
    await app.press("id:doc-attachment");
    await app.waitFor("text:All strings are translated.");
    await app.drag("text:All strings are translated.", { x: 40, y: 0 });
    await app.keyboard.press("y");
    expect(app.value("id:composer")).toBe(draft);
  });
});

describe("notifications and the badge", () => {
  /** The browser host.js wraps, as far as the badge and a pressed notification need it. */
  const host = { handlers: { page: { origin: URL }, pushState: () => ({ supported: true, ios: false, standalone: false, permission: "default", subscribed: false, endpoint: null, device: "Chrome" }), setSession: {}, setBadge: {}, clearNotifications: {}, vibrate: {} } };
  const sent = (app: App, name: string) => app.host.calls().filter((c) => c.name === name).map((c) => c.data as Record<string, unknown>);

  test("the badge counts what waits; a pressed notification opens its card and is cleared", async () => {
    const app = await chat({ ...WINDOW, storage: { ...STORAGE, "hub.lastSeen": events[0].ts, "hub.notifyAsked": "1" }, host, network: hub([]) });
    await app.waitFor("id:unread >> text:New messages");
    await app.waitUntil(() => sent(app, "setBadge").some((d) => d.count === 1));
    expect(sent(app, "setSession").some((d) => d.session === "tok")).toBe(true);
    await app.host.send("open", { ref: "D-0001" });
    await app.waitFor("id:page-card");
    await app.waitUntil(() => sent(app, "clearNotifications").some((d) => d.ref === "D-0001"));
  });

  test("a card the hub has closed leaves the badge and waits no longer, though it is still in the chat", async () => {
    const app = await chat({ ...WINDOW, storage: { ...STORAGE, "hub.notifyAsked": "1" }, host, network: { ...hub([]), [`GET ${URL}/api/status`]: { body: { ...status, decisions: [] } } } });
    await app.waitFor("text:/要不要升级依赖/");
    expect(app.shows("id:opt-D-0001-A")).toBe(false);
    await app.waitUntil(() => sent(app, "setBadge").at(-1)?.count === 0);
  });
});
