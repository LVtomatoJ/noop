// Shortcuts and commands.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, status, hub, auth } from "./testing";

describe("keyboard", () => {
  const desk = { storage: STORAGE, width: 1200, height: 800, platform: "macos" as const };

  test("a sent message looks sent right away; only a failure shows, and retry sends at once", async () => {
    let fail = true;
    const attempts: string[] = [];
    const posts: { text: string }[] = [];
    const ok = hub(posts);
    const network = { ...ok, [`POST ${URL}/api/messages`]: (r: { body?: string | null }) =>
      { attempts.push(JSON.parse(r.body!).client_id); return fail ? { status: 500, body: {} } : (ok as any)[`POST ${URL}/api/messages`](r); } };
    const app = await open("./App.tsx", { ...desk, network });
    await app.waitFor("id:composer");
    await app.type("id:composer", "看一下日志");
    await app.submit("id:composer");
    await app.waitFor("text:看一下日志");
    expect(app.shows("即将发送")).toBe(false);
    expect(app.shows("Sending…")).toBe(false);
    await app.waitFor("text:Couldn’t send", { timeout: 8000 });
    fail = false;
    await app.press("label:Retry sending");
    await app.waitUntil(() => posts.length === 1, { timeout: 1000 }); // no second undo window
    await app.waitUntil(() => !app.shows("Couldn’t send"));
    expect(attempts.length).toBe(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(attempts[0].startsWith("local:")).toBe(true);
  });

  for (const delay of [0, 500]) test(`a delivery receipt clears the local bubble when the lost response takes ${delay}ms`, async () => {
    let receipt: any = null;
    const app = await open("./App.tsx", { ...desk, network: {
      ...hub([]),
      [`GET ${URL}/api/feed?*`]: () => ({ body: { events: receipt ? [receipt] : [] } }),
      [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => {
        const m = JSON.parse(r.body!);
        receipt = { id: "accepted", client_id: m.client_id, ts: new Date().toISOString(), from: "owner", kind: "owner", text: m.text };
        return { error: "response lost", delay };
      },
    } });
    await app.waitFor("id:composer");
    await app.type("id:composer", "receipt regression");
    await app.submit("id:composer");
    await app.waitUntil(() => receipt !== null, { timeout: 8000 });
    await app.wait(1200); // covers feed replay both before and after the POST failure
    expect(app.shows("Couldn’t send")).toBe(false);
    expect(app.count("text:receipt regression")).toBe(1);
    expect(app.requests().filter((r) => r.method === "POST" && r.url.endsWith("/api/messages")).length).toBe(1);
  });

  test("a just-sent message can be recalled by its button: the words return and nothing is posted", async () => {
    const posts: { text: string }[] = [];
    const app = await open("./App.tsx", { ...desk, network: hub(posts) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "发错了");
    await app.submit("id:composer");
    await app.waitFor("text:发错了");
    expect(app.shows("即将发送")).toBe(false);
    await app.press("id:recall-send");
    await app.waitUntil(() => app.value("id:composer") === "发错了");
    await app.waitUntil(() => app.count("id:composer-sweep") === 0, { timeout: 3000 }); // nothing is under way any more
    await app.wait(900);
    expect(posts.length).toBe(0);
  });

  test("the recall button goes away once the message has left", async () => {
    const posts: { text: string }[] = [];
    const app = await open("./App.tsx", { ...desk, network: hub(posts) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "看一下");
    await app.submit("id:composer");
    await app.waitFor("id:recall-send");
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    await app.waitUntil(() => !app.shows("id:recall-send"));
  });

  test("nothing moves when the hub has the message and the recall button goes away", async () => {
    const posts: { text: string }[] = [];
    const above = { id: "above", ts: ts(1), from: "agent", kind: "notice", text: "上面的一句" };
    const app = await open("./App.tsx", { ...desk, network: hub(posts, [above]) });
    await app.waitFor("text:上面的一句");
    await app.type("id:composer", "看一下");
    await app.submit("id:composer");
    await app.waitFor("id:recall-send");
    const gap = () => app.layout("text:看一下")!.y - app.layout("text:上面的一句")!.y;
    await app.wait(400); // the bubble has settled
    const held = gap();
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    await app.waitUntil(() => !app.shows("id:recall-send"));
    expect(gap()).toBe(held);
  });

  test("a delivered message shows a check that goes away on its own", async () => {
    const posts: { text: string }[] = [];
    const app = await open("./App.tsx", { ...desk, network: hub(posts) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "送达了吗");
    await app.submit("id:composer");
    expect(app.shows("id:sent-check")).toBe(false);
    await app.waitFor("id:sent-check", { timeout: 8000 });
    await app.waitUntil(() => !app.shows("id:sent-check"), { timeout: 4000 });
  });

  test("Enter sends from the composer", async () => {
    const posts: { text: string; reply_to?: string }[] = [];
    const app = await open("./App.tsx", { ...desk, storage: { ...STORAGE, "hub.test.undoMs": "5000" }, network: hub(posts) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "看一下日志");
    await app.submit("id:composer");
    await app.waitFor("id:composer-sweep"); // a faint light circles the composer while the message can be recalled
    await app.wait(2500);
    expect(app.count("id:composer-sweep")).toBe(1); // still there after the first lap
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 }); // sent after the 5 s undo window
    await app.waitUntil(() => app.count("id:composer-sweep") === 0, { timeout: 3000 }); // gone once it has left
    expect(posts[0]).toMatchObject({ text: "看一下日志" });
    expect(app.value("id:composer")).toBe("");
  });

  test("number keys answer the pending decision; r replies to it", async () => {
    const posts: { text: string; reply_to?: string }[] = [];
    const app = await open("./App.tsx", { ...desk, network: hub(posts) });
    await app.waitFor("id:opt-D-0001-B");
    // P-0002 is answered (e4), so D-0001 is the pending one.
    await app.keyboard.press("2");
    await app.waitUntil(() => posts.length === 1);
    expect(posts[0]).toMatchObject({ text: "D-0001 B" });
  });

  test("Alt+number answers while the cursor is in the composer", async () => {
    const posts: { text: string; reply_to?: string }[] = [];
    const app = await open("./App.tsx", { ...desk, network: hub(posts) });
    await app.waitFor("id:opt-D-0001-B");
    await app.type("id:composer", "");
    await app.keyboard.press("alt+2");
    await app.waitUntil(() => posts.length === 1, { timeout: 8000 });
    expect(posts[0]).toMatchObject({ text: "D-0001 B" });
  });

  test("r replies, Escape cancels the reply, ? shows the shortcuts", async () => {
    const app = await open("./App.tsx", { ...desk, network: hub([]) });
    await app.waitFor("id:opt-D-0001-B");
    await app.keyboard.press("r");
    await app.waitFor("id:reply-chip >> text:要不要升级依赖？建议：B");
    await app.keyboard.press("escape");
    expect(app.shows("id:reply-chip")).toBe(false);
    await app.keyboard.press("escape");
    await app.keyboard.press("shift+/");
    await app.waitFor("Keyboard shortcuts");
    await app.keyboard.press("escape");
    expect(app.shows("Keyboard shortcuts")).toBe(false);
  });

  for (const platform of ["macos", "windows", "web", "ios"] as const) test(`Escape in a task's box leaves the box and keeps its text; on the page it goes back, and a reply begun in the chat stays (${platform})`, async () => {
    const app = await open("./App.tsx", { ...desk, platform, network: hub([]) });
    await app.waitFor("id:opt-D-0001-B");
    await app.press("text:截图检查 gallery");
    await app.waitFor("id:task-composer");
    await app.type("id:task-composer", "half a thought");
    await app.keyboard.press("escape");
    await app.wait(300);
    expect(app.shows("id:task-composer")).toBe(true);
    expect(app.value("id:task-composer")).toBe("half a thought");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:task-composer"));
    await app.keyboard.press("r");
    await app.waitFor("id:reply-chip");
    await app.press("text:截图检查 gallery");
    await app.waitFor("id:task-composer");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:task-composer"));
    expect(app.shows("id:reply-chip")).toBe(true);
  });

  test("mod+, opens settings", async () => {
    const app = await open("./App.tsx", { ...desk, network: { ...hub([]), [`GET ${URL}/api/settings`]: { status: 500 } } });
    await app.waitFor("id:composer");
    await app.keyboard.press("mod+,");
    await app.waitFor("id:page-team");
    // Escape pops back to the chat, one page at a time.
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:page-team"));
    expect(app.shows("id:timeline")).toBe(true);
  });
});

describe("commands", () => {
  const view = (commands: unknown[]) => ({
    current: { commands },
    effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2 },
    options: { clis: [], autonomy: [] },
  });
  function server(posts: { text: string; reply_to?: string }[], puts: unknown[], updates: { n: number }) {
    let v = view([{ name: "日报", text: "把今天各项目的进展整理成日报发给我" }]);
    return {
      ...hub(posts),
      [`GET ${URL}/api/settings`]: () => ({ body: v }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const p = JSON.parse(r.body!);
        puts.push(p);
        v = { ...v, current: { ...v.current, ...p } };
        return { body: v };
      },
      [`POST ${URL}/api/fleet/update`]: () => { updates.n++; return { body: { ok: true } }; },
    };
  }

  test("/ lists the commands; Return runs the first match: a saved one sends its text, the built-in updates the fleet", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: unknown[] = [], updates = { n: 0 };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: server(posts, puts, updates) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "/");
    await app.waitFor("id:command-builtin:update-fleet");
    await app.waitFor("id:command-saved:0");
    await app.type("id:composer", "日报");
    await app.waitUntil(() => !app.shows("id:command-builtin:update-fleet"));
    await app.keyboard.press("mod+enter");
    await app.waitUntil(() => posts.length === 1);
    expect(posts[0]).toMatchObject({ text: "把今天各项目的进展整理成日报发给我" });
    expect(app.value("id:composer")).toBe("");
    expect(app.shows("id:commands")).toBe(false);

    app.onDialog((d) => (d.title === "Update all machines?" ? "Update" : null));
    await app.type("id:composer", "/Update");
    await app.press("id:command-builtin:update-fleet");
    await app.waitUntil(() => updates.n === 1);
    expect(posts.length).toBe(1);
  });

  test("the / list takes the keyboard: Down picks the next, Return runs it, Escape closes", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: unknown[] = [], updates = { n: 0 };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: server(posts, puts, updates) });
    await app.waitFor("id:composer");
    await app.type("id:composer", "/");
    await app.waitFor("id:command-saved:0");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:commands"));
    expect(app.value("id:composer")).toBe("");
    await app.type("id:composer", "/");
    await app.waitFor("id:command-saved:0");
    await app.keyboard.press("down");
    await app.keyboard.press("mod+enter");
    await app.waitUntil(() => posts.length === 1);
    expect(posts[0]).toMatchObject({ text: "把今天各项目的进展整理成日报发给我" });
    expect(updates.n).toBe(0);
  });

  test("settings adds, edits and deletes saved commands in an editor", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: unknown[] = [], updates = { n: 0 };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: server(posts, puts, updates) });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-commands");
    await app.waitFor("id:command-row-日报");
    // new: a name taken by another command is refused
    await app.press("id:command-new");
    await app.waitFor("id:command-editor");
    await app.type("id:command-name", "/日报");
    await app.type("id:command-text", "整理本周进展\n按项目分段");
    await app.press("id:command-save");
    await app.waitFor("id:command-note");
    expect(puts.length).toBe(0);
    await app.clear("id:command-name");
    await app.type("id:command-name", "周报");
    await app.press("id:command-save");
    await app.waitUntil(() => puts.length === 1);
    expect(puts[0]).toEqual({ commands: [{ name: "日报", text: "把今天各项目的进展整理成日报发给我" }, { name: "周报", text: "整理本周进展\n按项目分段" }] });
    await app.waitUntil(() => !app.shows("id:command-editor"));
    // edit: renaming keeps its place
    await app.press("id:command-row-日报");
    expect(app.value("id:command-name")).toBe("日报");
    await app.clear("id:command-name");
    await app.type("id:command-name", "今日");
    await app.press("id:command-save");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1]).toEqual({ commands: [{ name: "今日", text: "把今天各项目的进展整理成日报发给我" }, { name: "周报", text: "整理本周进展\n按项目分段" }] });
    // delete
    await app.waitFor("id:command-row-周报");
    await app.press("id:command-row-周报");
    await app.press("id:command-delete");
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ commands: [{ name: "今日", text: "把今天各项目的进展整理成日报发给我" }] });
  });

  test("settings adds and toggles shared MCP servers, refusing literal keys", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: server(posts, puts, updates) });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-new");
    await app.waitFor("id:mcp-editor");
    await app.type("id:mcp-name", "github");
    await app.type("id:mcp-command", "npx -y @modelcontextprotocol/server-github");
    await app.type("id:mcp-env", "GITHUB_PERSONAL_ACCESS_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123");
    await app.press("id:mcp-save");
    await app.waitFor("id:mcp-note");
    expect(puts.length).toBe(0);
    await app.clear("id:mcp-env");
    await app.type("id:mcp-env", "GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}");
    await app.press("id:mcp-save");
    await app.waitUntil(() => puts.length === 1);
    expect(puts[0]).toEqual({ mcp_servers: [{ name: "github", type: "stdio", enabled: true, command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" } }] });
    await app.waitFor("id:mcp-row-github");
    await app.press("id:mcp-enabled-github");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1].mcp_servers[0].enabled).toBe(false);
  });

  test("settings signs a remote MCP server in once and out again", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    let servers: { name: string; signed_in: boolean; renewable: boolean }[] = [];
    const starts: any[] = [];
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/mcp-oauth`]: () => ({ body: { servers } }),
      [`POST ${URL}/api/mcp-oauth/start`]: (r: { body?: string | null }) => {
        starts.push(JSON.parse(r.body!));
        servers = [{ name: "linear", signed_in: true, renewable: true }]; // as if the browser finished at once
        return { body: { url: "https://auth.example.com/authorize?state=x" } };
      },
      [`DELETE ${URL}/api/mcp-oauth?name=linear`]: () => { servers = []; return { body: { servers } }; },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-new");
    await app.waitFor("id:mcp-editor");
    await app.type("id:mcp-name", "linear");
    await app.press("text:Remote (HTTP)");
    await app.type("id:mcp-url", "https://mcp.linear.app/mcp");
    await app.press("id:mcp-save");
    await app.waitUntil(() => puts.length === 1);
    await app.press("id:mcp-signin-linear");
    await app.waitUntil(() => starts.length === 1);
    expect(starts[0]).toEqual({ name: "linear" });
    await app.waitFor("id:mcp-signout-linear");
    await app.press("id:mcp-signout-linear");
    await app.waitFor("id:mcp-signin-linear");
  });

  test("editing a signed-in MCP address offers sign-in again without reopening settings", async () => {
    const puts: any[] = [];
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server([], puts, { n: 0 }),
      [`GET ${URL}/api/settings`]: () => ({ body: { ...view([]), current: { mcp_servers: [{ name: "tape", type: "http", url: "https://strategy.example/mcp" }] } } }),
      [`GET ${URL}/api/mcp-oauth`]: () => ({ body: { servers: puts.length ? [] : [{ name: "tape", signed_in: true, renewable: true }] } }),
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-mcp");
    await app.waitFor("id:mcp-signout-tape");
    await app.press("text:tape");
    await app.waitFor("id:mcp-editor");
    await app.clear("id:mcp-url");
    await app.type("id:mcp-url", "https://desk.example/mcp");
    await app.press("id:mcp-save");
    await app.waitUntil(() => puts.length === 1);
    await app.waitFor("id:mcp-signin-tape");
    expect(app.shows("id:mcp-signout-tape")).toBe(false);
  });

  test("settings adds, replaces and deletes shared keys without ever showing a value", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const sent: any[] = [];
    let keys: { name: string; updated: string }[] = [];
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) keys.push({ name: b.name, updated: "2026-11-17T00:00:00Z" });
        return { body: { secrets: keys } };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:secret-new");
    await app.waitFor("id:secret-editor");
    await app.type("id:secret-name", "GITHUB_TOKEN");
    await app.type("id:secret-value", "ghp_live_value");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ name: "GITHUB_TOKEN", value: "ghp_live_value" });
    await app.waitFor("id:secret-row-GITHUB_TOKEN");
    expect(app.shows("text:ghp_live_value")).toBe(false);
    await app.press("id:secret-row-GITHUB_TOKEN"); // the whole row opens the editor
    expect(app.value("id:secret-value")).toBe("");
    await app.press("id:secret-delete");
    await app.waitUntil(() => sent.length === 2);
    expect(sent[1]).toEqual({ name: "GITHUB_TOKEN", value: null });
    // AI accounts live in their own tab, not under MCP
    await app.press("id:settings-tab-claude");
    expect(app.count("id:secret-row-GITHUB_TOKEN")).toBe(0);
    // no fixed Claude login / API Key / Base URL rows: an account is added like any other, Codex sits beside it
    expect(app.count("id:account-api")).toBe(0);
    await app.waitFor("id:account-codex.default");
    await app.press("id:account-new");
    await app.waitFor("id:account-editor");
    await app.type("id:account-name", "gateway");
    await app.press("text:Claude API Key");
    await app.type("id:account-key", "sk-ant-live");
    await app.type("id:account-base", "https://gw.example.com");
    await app.press("id:account-save");
    await app.waitUntil(() => sent.length === 4);
    expect(sent.slice(2)).toEqual([{ name: "CLAUDE_ACCOUNT_GATEWAY_API_KEY", value: "sk-ant-live" }, { name: "CLAUDE_ACCOUNT_GATEWAY_BASE_URL", value: "https://gw.example.com" }]);
    await app.waitFor("id:account-gateway");
    expect(app.count("id:secret-row-CLAUDE_ACCOUNT_GATEWAY_API_KEY")).toBe(0);
  });

  test("settings edits a Claude API account's one key and one host in place", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const sent: any[] = [], asked: any[] = [];
    let keys: { name: string; updated: string }[] = [
      { name: "CLAUDE_ACCOUNT_GW_API_KEY", updated: "2026-12-01T00:00:00Z" },
      { name: "CLAUDE_ACCOUNT_GW_BASE_URL", updated: "2026-12-01T00:00:00Z" },
    ];
    const vals: Record<string, string> = { CLAUDE_ACCOUNT_GW_API_KEY: "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-wxyz", CLAUDE_ACCOUNT_GW_BASE_URL: "https://a.example.com" };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`POST ${URL}/api/secrets/reveal`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); asked.push(b.names);
        return { body: { values: Object.fromEntries((b.names as string[]).filter((n) => vals[n]).map((n) => [n, vals[n]])) } };
      },
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) { keys.push({ name: b.name, updated: "2026-12-07T00:00:00Z" }); vals[b.name] = b.value; }
        return { body: { secrets: keys } };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-claude");
    await app.waitFor("text:Claude · API Key · Host · priority 0");
    // the list row shows the key's first and last characters, only the middle hidden, so accounts can be told apart
    await app.waitFor("id:account-peek-gw");
    expect(app.shows("text:sk-ant-api03-AbCd••••wxyz")).toBe(true);
    expect(asked[0]).toEqual(["CLAUDE_ACCOUNT_GW_API_KEY"]);
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/account-peek.png`);
    await app.press("id:account-gw");
    await app.waitFor("id:account-keys");
    // stored values come back as labels: the host in full, the key masked until shown
    await app.waitFor("text:https://a.example.com");
    expect(asked.at(-1).sort()).toEqual(["CLAUDE_ACCOUNT_GW_API_KEY", "CLAUDE_ACCOUNT_GW_BASE_URL"]);
    expect(app.count("text:sk-ant-api03-AbCd••••wxyz")).toBe(2); // the list row and the editor
    expect(app.shows("text:sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-wxyz")).toBe(false);
    await app.press("id:account-cred-claude_account_gw_api_key-show");
    await app.waitFor("text:sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-wxyz");
    // the only key cannot be deleted on its own (Delete removes the account)
    expect(app.count("id:account-cred-claude_account_gw_api_key-delete")).toBe(0);
    // one key and one host per account: nothing to add beside them
    expect(app.count("id:account-add-key")).toBe(0);
    expect(app.count("id:account-add-base")).toBe(0);
    // Edit turns the key into a field showing the full stored value, not dots
    await app.press("id:account-cred-claude_account_gw_api_key-edit");
    expect(app.value("id:account-cred-claude_account_gw_api_key-input")).toBe("sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-wxyz");
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/account-key-edit.png`);
    // Edit turns the host into a field holding its old value
    await app.press("id:account-cred-claude_account_gw_base_url-edit");
    expect(app.value("id:account-cred-claude_account_gw_base_url-input")).toBe("https://a.example.com");
    await app.clear("id:account-cred-claude_account_gw_base_url-input");
    await app.type("id:account-cred-claude_account_gw_base_url-input", "https://a2.example.com");
    await app.press("id:account-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent).toEqual([{ name: "CLAUDE_ACCOUNT_GW_BASE_URL", value: "https://a2.example.com" }]);
    await app.waitUntil(() => app.count("id:account-editor") === 0);
    // an untouched editor writes no credential
    await app.press("id:account-gw");
    await app.waitFor("text:https://a2.example.com");
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/one-key-editor.png`);
    await app.press("id:account-save");
    await app.waitUntil(() => app.count("id:account-editor") === 0);
    expect(sent.length).toBe(1);
  });

  test("saving an account left with numbered keys from 1.2.11 keeps one key under the plain name", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const sent: any[] = [];
    let keys: { name: string; updated: string }[] = [
      { name: "CLAUDE_ACCOUNT_SE_API_KEY_2", updated: "2026-12-07T00:00:00Z" },
      { name: "CLAUDE_ACCOUNT_SE_API_KEY_3", updated: "2026-12-07T00:00:00Z" },
      { name: "CLAUDE_ACCOUNT_SE_BASE_URL", updated: "2026-12-07T00:00:00Z" },
    ];
    const vals: Record<string, string> = { CLAUDE_ACCOUNT_SE_API_KEY_2: "sk-two", CLAUDE_ACCOUNT_SE_API_KEY_3: "sk-three", CLAUDE_ACCOUNT_SE_BASE_URL: "https://gw.example.com" };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`POST ${URL}/api/secrets/reveal`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!);
        return { body: { values: Object.fromEntries((b.names as string[]).filter((n) => vals[n]).map((n) => [n, vals[n]])) } };
      },
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) { keys.push({ name: b.name, updated: "2026-12-07T00:00:00Z" }); vals[b.name] = b.value; }
        return { body: { secrets: keys } };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-claude");
    await app.waitFor("text:Claude · API Key · Host · priority 0");
    await app.press("id:account-se");
    // the key in use (the lowest number) is the one shown
    await app.waitFor("id:account-cred-claude_account_se_api_key_2-show");
    expect(app.count("id:account-cred-claude_account_se_api_key_3-show")).toBe(0);
    await app.waitFor("text:https://gw.example.com");
    await app.press("id:account-save");
    await app.waitUntil(() => sent.length === 3);
    expect(sent).toEqual([
      { name: "CLAUDE_ACCOUNT_SE_API_KEY", value: "sk-two" },
      { name: "CLAUDE_ACCOUNT_SE_API_KEY_2", value: null },
      { name: "CLAUDE_ACCOUNT_SE_API_KEY_3", value: null },
    ]);
    expect(keys.map((k) => k.name).sort()).toEqual(["CLAUDE_ACCOUNT_SE_API_KEY", "CLAUDE_ACCOUNT_SE_BASE_URL"]);
  });

  test("AI accounts show what the machines report, and a machine lists its accounts by the same names", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const keys = [{ name: "CLAUDE_ACCOUNT_GW_API_KEY", updated: "2026-12-01T00:00:00Z" }];
    const st = { ...status, hosts: [{ ...status.hosts[0], accounts: [
      { cli: "claude", name: "gw", label: "Gateway", auth: "api", mode: "auto", identity: "gw.example.com", state: "cooldown", until: ts(90) },
      { cli: "codex", name: "default", auth: "oauth", mode: "auto", state: "ok", active: true },
    ] }] };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/status`]: { body: st },
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
    } });
    await app.press("id:nav-machines");
    await app.press("id:machine-open-linux-box");
    await app.waitFor("id:auth-row-claude-gw");
    // the name from Settings, then how it signs in; no "Available" badge on every idle row
    expect(app.shows("text:Gateway")).toBe(true);
    expect(app.shows("text:API Key · gw.example.com")).toBe(true);
    expect(app.shows("text:Available")).toBe(false);
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-claude");
    await app.waitFor("id:account-status-gw-cooldown");
    await app.waitFor("id:account-status-codex.default-active");
    expect(app.shows("text:In use · linux-box")).toBe(true);
    // no switch on the rows: pausing lives in the editor
    expect(app.count("id:account-enabled-gw")).toBe(0);
  });

  test("an account's cooldown names the machines cooling and drops one already over", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const keys = [{ name: "CLAUDE_ACCOUNT_GW_API_KEY", updated: "2026-12-01T00:00:00Z" }, { name: "CLAUDE_ACCOUNT_OLD_API_KEY", updated: "2026-12-01T00:00:00Z" }];
    const h = status.hosts[0];
    const st = { ...status, hosts: [
      { ...h, accounts: [
        { cli: "claude", name: "gw", auth: "api", mode: "auto", state: "cooldown", until: ts(90) },
        { cli: "claude", name: "old", auth: "api", mode: "auto", state: "cooldown", until: ts(30) },
      ] },
      { ...h, host: "mac-box", accounts: [
        { cli: "claude", name: "gw", auth: "api", mode: "auto", state: "ok", active: true },
        { cli: "claude", name: "old", auth: "api", mode: "auto", state: "ok" },
      ] },
    ] };
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/status`]: { body: st },
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-claude");
    await app.waitFor("id:account-status-gw-cooldown");
    expect(app.shows("text:In use · mac-box")).toBe(true);
    expect(app.shows("text:/^Cooling down · linux-box until /")).toBe(true);
    // the heartbeat still says "cooldown" but its time is over: no badge claiming a past time
    expect(app.count("id:account-status-old-cooldown")).toBe(0);
  });

  test("settings renames a Claude account and sets its priority", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const keys = [{ name: "CLAUDE_ACCOUNT_HUACNLEE_APPLY_TOKEN", updated: "2026-12-05T00:00:00Z" }];
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-claude");
    await app.press("id:account-huacnlee_apply");
    await app.waitFor("id:account-label");
    // the token shows as a label (masked when its value can be read, else when it was saved), not as an empty field
    expect(app.count("id:account-token")).toBe(0);
    await app.waitFor("id:account-cred-claude_account_huacnlee_apply_token");
    // the on/off switch lives in the editor, not on the list row
    expect(app.count("id:account-enabled")).toBe(1);
    // the current name and priority are filled in, not only shown as placeholders
    expect(app.value("id:account-label")).toBe("huacnlee_apply");
    expect(app.value("id:account-priority")).toBe("0");
    // Escape closes the dialog and stays on the settings page
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:account-label") === 0);
    expect(app.count("id:account-huacnlee_apply")).toBe(1);
    await app.press("id:account-huacnlee_apply");
    await app.waitFor("id:account-label");
    await app.clear("id:account-label");
    await app.type("id:account-label", "Longbridge");
    await app.clear("id:account-priority");
    await app.type("id:account-priority", "5");
    await app.press("id:account-save");
    await app.waitUntil(() => puts.some((p) => p.claude_accounts));
    expect(puts.find((p) => p.claude_accounts).claude_accounts).toEqual({ huacnlee_apply: { label: "Longbridge", priority: 5 } });
    // Codex is configured the same way
    await app.press("id:account-codex.default");
    await app.clear("id:account-priority");
    await app.type("id:account-priority", "-1");
    await app.press("id:account-save");
    await app.waitUntil(() => puts.some((p) => p.claude_accounts?.["codex.default"]));
    expect(puts.find((p) => p.claude_accounts?.["codex.default"]).claude_accounts).toEqual({ "codex.default": { label: "", priority: -1 } });
    // pausing an account is done in its editor and saved with it; the list row only says "Paused"
    await app.waitUntil(() => app.count("id:account-editor") === 0);
    expect(app.count("id:account-enabled-huacnlee_apply")).toBe(0);
    await app.press("id:account-huacnlee_apply");
    await app.waitFor("id:account-enabled");
    await app.press("id:account-enabled");
    await app.press("id:account-save");
    await app.waitUntil(() => puts.some((p) => p.claude_accounts?.huacnlee_apply?.enabled === false));
    expect(puts.find((p) => p.claude_accounts?.huacnlee_apply?.enabled === false).claude_accounts.huacnlee_apply.enabled).toBe(false);
    await app.waitFor("id:account-status-huacnlee_apply-paused");
    // Antigravity sits beside them, signed in on each machine
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/accounts.png`);
    await app.press("id:account-agy.default");
    await app.waitFor("text:Antigravity · each machine's own sign-in");
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/agy-editor.png`);
    await app.clear("id:account-priority");
    await app.type("id:account-priority", "2");
    await app.press("id:account-save");
    await app.waitUntil(() => puts.some((p) => p.claude_accounts?.["agy.default"]));
    expect(puts.find((p) => p.claude_accounts?.["agy.default"]).claude_accounts).toEqual({ "agy.default": { label: "", priority: 2 } });
  });

  test("settings connects Slack: turn it on, paste the two tokens, and set what Noob may answer", async () => {
    const puts: any[] = [], sent: any[] = [];
    let keys: { name: string; updated: string }[] = [];
    const manifest = { display_information: { name: "Noob" }, settings: { socket_mode_enabled: true } };
    let slack = { state: "off", received: 0, replied: 0, waiting: 0, names: { C0456EFGH: "eng-release" } as Record<string, string>, rules: { enabled: false, channels: [] as string[], daily_limit: 10, signature: "" }, manifest };
    const view = () => ({ current: {}, effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2, slack }, options: { clis: [], autonomy: [] } });
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...hub([]),
      [`GET ${URL}/api/settings`]: () => ({ body: view() }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const p = JSON.parse(r.body!); puts.push(p);
        slack = { ...slack, rules: { ...slack.rules, ...p.slack }, state: p.slack?.enabled ? "setup" : slack.state };
        return { body: view() };
      },
      [`POST ${URL}/api/slack/check`]: () => ({ body: { ok: true, check: { at: "2026-12-02T10:30:00Z", items: [
        { id: "app_token", status: "ok" }, { id: "user_token", status: "ok", detail: "@jason · Acme" },
        { id: "scope:channels:history", status: "ok" }, { id: "scope:channels:read", status: "fail", code: "missing" },
        { id: "channel:C0456EFGH", status: "warn", detail: "eng-release", code: "not_in_channel" },
      ] } } }),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) keys.push({ name: b.name, updated: "2026-12-02T00:00:00Z" });
        return { body: { secrets: keys } };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-slack");
    await app.waitFor("id:slack-status");
    await app.press("id:slack-enabled");
    await app.waitUntil(() => puts.length === 1);
    expect(puts[0]).toEqual({ slack: { enabled: true } });
    await app.waitFor("text:Waiting for the two tokens");
    // a token pasted into the wrong row is caught before it is stored
    await app.press("id:slack-key-set-SLACK_APP_TOKEN");
    await app.waitFor("id:secret-editor");
    await app.type("id:secret-value", "xoxp-wrong-row");
    await app.press("id:secret-save");
    await app.waitFor("text:This token starts with xapp-");
    expect(sent.length).toBe(0);
    await app.press("id:secret-cancel");
    await app.press("id:slack-key-set-SLACK_APP_TOKEN");
    await app.waitFor("id:secret-editor");
    await app.type("id:secret-value", "xapp-1-A0-live");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ name: "SLACK_APP_TOKEN", value: "xapp-1-A0-live" });
    await app.waitUntil(() => app.count("id:slack-key-set-SLACK_APP_TOKEN") === 0);
    expect(app.shows("text:xapp-1-A0-live")).toBe(false);
    // the rules: the daily limit is a dropdown
    await app.press("id:slack-limit-menu");
    await app.press("id:slack-limit-0");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1]).toEqual({ slack: { daily_limit: 0 } });
    // channels are a list: DMs always, add by link or ID (several at once), remove one by one; each change saves
    await app.waitFor("id:slack-channel-dm");
    await app.press("id:slack-channel-add");
    await app.waitFor("id:slack-channel-editor");
    await app.type("id:slack-channel-entry", "not a channel");
    await app.press("id:slack-channel-confirm");
    await app.waitFor("id:slack-channel-note");
    await app.type("id:slack-channel-entry", "https://acme.slack.com/archives/C0123ABCD, c0456efgh");
    await app.press("id:slack-channel-confirm");
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ slack: { channels: ["C0123ABCD", "C0456EFGH"] } });
    await app.waitFor("id:slack-channel-C0456EFGH");
    // a channel the primary could name shows its name over the ID; one it could not shows the ID
    await app.waitFor("text:#eng-release");
    await app.waitFor("text:#C0123ABCD");
    await app.press("id:slack-channel-remove-C0123ABCD");
    await app.waitUntil(() => puts.length === 4);
    expect(puts[3]).toEqual({ slack: { channels: ["C0456EFGH"] } });
    await app.waitUntil(() => app.count("id:slack-channel-C0123ABCD") === 0);
    // Check: the result folds to one line, opened by itself when something needs attention, and folds on a press
    await app.press("id:slack-check-run");
    await app.waitFor("text:2 of 5 checks need attention");
    await app.waitFor("id:slack-check-item-scope:channels:read");
    await app.waitFor("text:You are not in this channel: Noob only sees conversations you are in");
    await app.press("id:slack-check-summary");
    await app.waitUntil(() => app.count("id:slack-check-item-scope:channels:read") === 0);
    await app.press("id:slack-check-summary");
    await app.waitFor("id:slack-check-item-app_token");
    // the signature: Noob's own by default, previewed as the muted line under a reply
    await app.waitFor("text:🤖 Noob (lead) · Opus 5.6 acting for @you");
    await app.type("id:slack-signature", "Sent by my assistant");
    await app.waitFor("text:Sent by my assistant");
    await app.press("id:slack-save");
    await app.waitUntil(() => puts.length === 5);
    expect(puts[4]).toEqual({ slack: { signature: "Sent by my assistant" } });
  });

  test("settings connects Discord: turn it on, paste the bot token, invite it, and pick the channels to watch", async () => {
    const puts: any[] = [], sent: any[] = [];
    let keys: { name: string; updated: string }[] = [];
    const G = "1100000000000000001", HELP = "2200000000000000001", FORUM = "2200000000000000002";
    let discord: any = { state: "off", received: 0, replied: 0, waiting: 0, permissions: "274877991936", rules: { enabled: false, guilds: [], daily_limit: 20, signature: "" } };
    const view = () => ({ current: {}, effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2, discord }, options: { clis: [], autonomy: [] } });
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 900, platform: "macos", network: {
      ...hub([]),
      [`GET ${URL}/api/settings`]: () => ({ body: view() }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const p = JSON.parse(r.body!); puts.push(p);
        discord = { ...discord, rules: { ...discord.rules, ...p.discord }, state: p.discord?.enabled ? "setup" : discord.state };
        return { body: view() };
      },
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) keys.push({ name: b.name, updated: "2026-12-16T00:00:00Z" });
        return { body: { secrets: keys } };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-discord");
    await app.waitFor("id:discord-status");
    await app.press("id:discord-enabled");
    await app.waitUntil(() => puts.length === 1);
    expect(puts[0]).toEqual({ discord: { enabled: true } });
    await app.waitFor("text:Waiting for the bot token");
    await app.waitFor("id:discord-step-intent");
    await app.waitFor("id:discord-no-servers");
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/discord-setup.png`);
    await app.press("id:discord-key-set");
    await app.waitFor("id:secret-editor");
    await app.type("id:secret-value", "MTIz.bot.token");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ name: "DISCORD_BOT_TOKEN", value: "MTIz.bot.token" });
    expect(app.shows("text:MTIz.bot.token")).toBe(false);
    // the primary connects: the bot's servers and channels appear (the next settings answer carries them)
    discord = { ...discord, state: "connected", bot: "noob-bot", app: "123", received: 4, replied: 1,
      guilds: [{ id: G, name: "NSH Community", channels: [{ id: HELP, name: "help" }, { id: FORUM, name: "questions", forum: true }, { id: "2200000000000000003", name: "general" }] }] };
    await app.press("id:discord-limit-menu");
    await app.press("id:discord-limit-0");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1]).toEqual({ discord: { daily_limit: 0 } });
    await app.waitFor("text:@noob-bot · 1 server");
    await app.press(`id:discord-add-${G}`);
    await app.press(`id:discord-add-${HELP}`);
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ discord: { guilds: [{ id: G, name: "NSH Community", channels: [HELP] }] } });
    await app.press(`id:discord-add-${G}`);
    await app.press(`id:discord-add-${FORUM}`);
    await app.waitUntil(() => puts.length === 4);
    expect(puts[3].discord.guilds[0].channels).toEqual([HELP, FORUM]);
    await app.waitFor(`id:discord-channel-${FORUM}`);
    if (process.env.NOOB_SHOT) await app.screenshot(`${process.env.NOOB_SHOT}/discord-connected.png`);
    await app.press(`id:discord-channel-remove-${HELP}`);
    await app.waitUntil(() => puts.length === 5);
    expect(puts[4].discord.guilds[0].channels).toEqual([FORUM]);
  });

  test("settings keeps a saved switch on when the cloud answers with the old effective settings", async () => {
    // through the cloud a save updates only `current`; `effective` stays as the primary last reported it
    const puts: any[] = [];
    let current: Record<string, any> = {};
    const slack = { state: "off", received: 0, replied: 0, waiting: 0, rules: { enabled: false, channels: [] as string[], daily_limit: 10, signature: "" }, manifest: {} };
    const view = () => ({ current, effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2, slack }, options: { clis: [], autonomy: [] } });
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...hub([]),
      [`GET ${URL}/api/settings`]: () => ({ body: view() }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const p = JSON.parse(r.body!); puts.push(p);
        current = { ...current, slack: { ...current.slack, ...p.slack } };
        return { body: view() };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-slack");
    await app.waitFor("id:slack-status");
    await app.press("id:slack-enabled");
    await app.waitUntil(() => puts.length === 1);
    await app.waitFor("text:Saved");
    await app.waitFor("text:Connecting…");
    await app.waitUntil(() => app.accessibility("id:slack-enabled")?.checked === "true");
    await app.press("id:slack-limit-menu");
    await app.press("id:slack-limit-5");
    await app.waitUntil(() => puts.length === 2);
    await app.waitFor("text:5 replies");
  });

  test("settings edits the IP allow-list as a draft and saves it once", async () => {
    const posts: { text: string; reply_to?: string }[] = [], puts: any[] = [], updates = { n: 0 };
    const sent: any[] = [];
    let live = ["203.0.113.7", "198.51.100.0/24"];
    const view = () => ({ entries: live.map((value) => ({ value, mine: value === "203.0.113.7" })), on: true, ip: "203.0.113.7", machines: [], pending: null });
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: {
      ...server(posts, puts, updates),
      [`GET ${URL}/api/allow-ips`]: () => ({ body: view() }),
      [`PUT ${URL}/api/allow-ips`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        if (!b.entries.includes("203.0.113.7")) return { status: 400, body: { error: "would lock you out", code: "self", ips: ["203.0.113.7"] } };
        live = b.entries;
        return { body: view() };
      },
    } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-account");
    await app.waitFor("id:allow-row-198.51.100.0/24");
    await app.waitFor("text:This device");
    // nothing goes out until Save
    await app.press("id:allow-remove-198.51.100.0/24");
    await app.press("id:allow-add");
    await app.waitFor("id:allow-editor");
    await app.type("id:allow-entry", "not-an-ip");
    await app.press("id:allow-confirm");
    await app.waitFor("id:allow-entry-note");
    await app.clear("id:allow-entry");
    await app.type("id:allow-entry", "192.220.47.149");
    await app.press("id:allow-confirm");
    await app.waitFor("id:allow-row-192.220.47.149");
    expect(sent.length).toBe(0);
    await app.press("id:allow-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ entries: ["203.0.113.7", "192.220.47.149"], force: false });
    await app.waitUntil(() => app.count("id:allow-row-198.51.100.0/24") === 0);
    // removing this device's own entry is refused by the server, and the reason stays on screen
    await app.press("id:allow-remove-203.0.113.7");
    await app.press("id:allow-save");
    await app.waitFor("id:allow-note");
    expect(app.shows("text:would lock you out")).toBe(true);
  });
});
