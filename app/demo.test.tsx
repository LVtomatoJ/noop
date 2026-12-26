import { describe, expect, open, test } from "nsh/test";
import { createDemoHub, DEMO_URL, hubFetch, isDemo } from "./demo";

describe("demo server", () => {
  test("demo addresses are recognised, real ones are not", () => {
    expect(isDemo("http://demo")).toBe(true);
    expect(isDemo("demo")).toBe(true);
    expect(isDemo("https://demo.example.com")).toBe(false);
    expect(isDemo("https://noob.acme.workers.dev")).toBe(false);
  });

  test("signs in with any code and a message becomes a finished task", async () => {
    const hub = createDemoHub({ pace: 0 });
    expect((await hub.handle("POST", "/api/auth/start", { email: "x@y.z" })).data).toEqual({ ok: true, delivery: "demo" });
    expect((await hub.handle("POST", "/api/auth/verify", { code: "ANYTHING", totp: "123456" })).status).toBe(200);
    const frames: string[] = [];
    hub.connect((f) => frames.push(f));
    const before = hub.status().tasks.done;
    await hub.handle("POST", "/api/messages", { text: "Check the website for broken links" });
    expect(hub.status().tasks.done).toBe(before + 1);
    const feed = (await hub.handle("GET", "/api/feed")).data as { events: { from: string; text: string }[] };
    expect(feed.events.some((e) => e.from === "noob@studio" && e.text.includes("214 links"))).toBe(true);
    expect(frames.some((f) => f.includes("$status"))).toBe(true);
  });

  test("answering the open decision closes it", async () => {
    const hub = createDemoHub({ pace: 0 });
    expect(hub.status().decisions.map((d) => d.id)).toEqual(["D-0041", "P-0007"]);
    await hub.handle("POST", "/api/messages", { text: "D-0041 A", reply_to: "D-0041" });
    expect(hub.status().decisions.map((d) => d.id)).toEqual(["P-0007"]);
    await hub.handle("POST", "/api/messages", { text: "What would the second one cost?", reply_to: "P-0007" }); // a list takes only a pick
    expect(hub.status().decisions.map((d) => d.id)).toEqual(["P-0007"]);
    await hub.handle("POST", "/api/messages", { text: "P-0007 1" });
    expect(hub.status().decisions).toEqual([]);
  });

  test("history and revert respect the owner file permissions", async () => {
    const hub = createDemoHub();
    expect((await hub.handle("GET", "/api/files/history?path=config.toml&content=1")).status).toBe(403);
    expect((await hub.handle("GET", "/api/files/history?path=reports/2026-weekly.md")).status).toBe(200);
    expect((await hub.handle("POST", "/api/files/revert", { path: "reports/2026-weekly.md", seq: 1 })).status).toBe(400);
    expect((await hub.handle("GET", "/api/files/history?path=memory/../a.md")).status).toBe(400);
    const path = "memory/preview.md";
    expect((await hub.handle("POST", "/api/files/revert", { path })).status).toBe(400);
    await hub.handle("POST", "/api/files/write", { path, content: "one" });
    await hub.handle("POST", "/api/files/write", { path, content: "two", version: 1 });
    expect((await hub.handle("POST", "/api/files/revert", { path, version: 1 })).status).toBe(200);
    expect((await hub.handle("GET", "/api/files/read?path=" + path)).data).toMatchObject({ content: "one" });
  });

  test("demo responses keep Unicode when read as bytes and reject malformed JSON", async () => {
    const path = "memory/utf8.md", content = "你好 🌍";
    const post = { method: "POST", body: JSON.stringify({ path, content }) };
    await hubFetch(DEMO_URL + "/api/files/write", post);
    const response = await hubFetch(DEMO_URL + "/api/files/read?path=" + path);
    expect(JSON.parse(new TextDecoder().decode(await response.arrayBuffer())).content).toBe(content);
    expect((await hubFetch(DEMO_URL + "/api/messages", { method: "POST", body: "{" })).status).toBe(400);
    expect((await hubFetch(DEMO_URL + "/api/settings", { method: "PUT", body: "{" })).status).toBe(400);
  });

  test("history, task detail, channels, files and settings answer", async () => {
    const hub = createDemoHub({ pace: 0 });
    const list = (await hub.handle("GET", "/api/tasks?limit=30&offset=0&q=login")).data as { tasks: { id: string }[]; total: number };
    expect(list.tasks.map((t) => t.id)).toEqual(["T-0116"]);
    const task = (await hub.handle("GET", "/api/tasks/get?id=T-0116")).data as { decisions: string[]; events: unknown[] };
    expect(task.decisions).toEqual(["D-0041"]);
    expect(task.events.length).toBeGreaterThan(0);
    const ch = (await hub.handle("GET", "/api/channels")).data as { channels: { slug: string }[] };
    expect(ch.channels.map((c) => c.slug)).toEqual(["website"]);
    expect((await hub.handle("GET", "/api/files/read?path=memory%2Fpreferences.md")).status).toBe(200);
    expect((await hub.handle("GET", "/media/flaky-login-test.md")).text).toContain("PR #42");
    const view = (await hub.handle("PUT", "/api/settings", { slack: { channels: [] } })).data as { effective: { discord?: { state: string } } };
    expect(view.effective.discord?.state).toBe("connected");
    const check = (await hub.handle("POST", "/api/slack/check")).data as { check: { items: { id: string; status: string }[] } };
    expect(check.check.items.length).toBe(10); // two tokens and eight permissions; the channel was taken off the list
  });
});

describe("demo in the app", () => {
  test("the test account opens the demo at once, without codes or any network", async () => {
    const app = await open("./App.tsx", { network: {} });
    await app.waitFor("Sign in to Noob");
    await app.type("id:email", "Demo@example.com");
    await app.press("id:send-code");
    await app.waitFor("id:today");
    await app.waitFor("text:/Merge PR #42/");
    expect(app.storage()["hub.url"]).toBe("http://demo");
    expect(app.storage()["hub.email"]).toBe("demo@example.com");
  });

  test("the visible Try the demo link opens the demo on every platform", async () => {
    const app = await open("./App.tsx", { network: {} });
    await app.waitFor("id:try-demo");
    await app.press("id:try-demo");
    await app.waitFor("id:today");
    expect(app.storage()["hub.url"]).toBe("http://demo");
  });

  test("the address demo signs in with the codes it shows", async () => {
    const app = await open("./App.tsx", { network: {} });
    await app.waitFor("Sign in to Noob");
    await app.clear("id:url");
    await app.type("id:url", "demo");
    await app.type("id:email", "review@example.com");
    await app.press("id:send-code");
    await app.waitFor("text:/Demo server: enter DEMO2026/");
    await app.type("id:totp", "000000");
    await app.type("id:code", "DEMO2026");
    await app.waitFor("id:today");
  });
});
