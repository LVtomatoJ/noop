// Settings › Commands, MCP and keys, Slack and Discord.
import { describe, expect, open, test } from "nsh/test";
import { STORAGE, URL, go, hub, status } from "./testing";

const wide = { storage: STORAGE, width: 1200, height: 800, platform: "macos" as const };
describe("integrations", () => {
  const view = (commands: unknown[]) => ({
    current: { commands },
    effective: { autonomy: "onboarding", routines: [], max_parallel: 2 },
    options: { clis: [], autonomy: [] },
  });
  function server(puts: unknown[]) {
    let v = view([{ name: "日报", text: "把今天各项目的进展整理成日报发给我" }]);
    return {
      ...hub([]),
      [`GET ${URL}/api/secrets`]: { body: { secrets: [] } },
      [`GET ${URL}/api/settings`]: () => ({ body: v }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const patch = JSON.parse(r.body!);
        puts.push(patch);
        v = { ...v, current: { ...v.current, ...patch } };
        return { body: v };
      },
    };
  }

  test("settings adds, edits and deletes saved commands in an editor", async () => {
    const puts: unknown[] = [];
    const app = await open("./App.tsx", { ...wide, network: server(puts) });
    await go(app, "settings");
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
    app.onDialog(() => "Cancel");
    await app.press("id:command-delete");
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(puts.length).toBe(2);
    app.onDialog(() => "Delete");
    await app.press("id:command-delete");
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ commands: [{ name: "今日", text: "把今天各项目的进展整理成日报发给我" }] });
  });

  test("an edit of a list keeps what another device added since, and is not made on a list that cannot be read", async () => {
    const http = (name: string) => ({ name, type: "http", url: `https://${name}.example/mcp` }), id = (n: number) => `220000000000000000${n}`;
    const lists = { // each as it is when settings open, with an entry another device adds later; an edit of the first one; what is sent
      commands: { at: "commands", was: [{ name: "a", text: "A" }], more: { name: "phone", text: "P" }, edit: async (app: any) => {
        await app.press("id:command-row-a"); await app.type("id:command-text", "!"); await app.press("id:command-save");
      }, puts: [{ commands: [{ name: "a", text: "A!" }, { name: "phone", text: "P" }] }] },
      mcp_servers: { at: "mcp", was: [http("a")], more: http("phone"), edit: (app: any) => app.press("id:mcp-enabled-a"),
        puts: [{ mcp_servers: [{ ...http("a"), headers: {}, enabled: false }, { ...http("phone"), headers: {}, enabled: true }] }] },
      slack: { at: "slack", was: ["C0123ABCD"], more: "C0456EFGH", edit: (app: any) => app.press("id:slack-channel-remove-C0123ABCD"), puts: [{ slack: { channels: ["C0456EFGH"] } }] },
      discord: { at: "discord", was: [{ id: "g1", name: "Acme", channels: [id(1)] }], more: { id: "g2", name: "Beta", channels: [id(2)] }, edit: (app: any) => app.press(`id:discord-channel-remove-${id(1)}`),
        puts: [{ discord: { guilds: [{ id: "g2", name: "Beta", channels: [id(2)] }] } }] },
    };
    for (const [key, l] of Object.entries(lists)) {
      const puts: unknown[] = [];
      let now: unknown[] = l.was, up = true;
      const link = { state: "connected", received: 0, replied: 0, waiting: 0, permissions: "0", rules: { enabled: true, channels: [], guilds: [], daily_limit: 10, signature: "" } };
      const v = () => ({ ...view([]), effective: { ...view([]).effective, slack: link, discord: link }, current: { [key]: key === "slack" ? { channels: now } : key === "discord" ? { guilds: now } : now } });
      const app = await open("./App.tsx", { ...wide, network: { ...server([]), [`GET ${URL}/api/settings`]: () => (up ? { body: v() } : { status: 500 }), [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => { puts.push(JSON.parse(r.body!)); return { body: v() }; } } });
      await go(app, "settings");
      await app.press(`id:settings-tab-${l.at}`);
      await app.wait(200);
      up = false;
      await l.edit(app);
      await app.waitFor("id:settings-note");
      expect(puts).toEqual([]);
      if (key === "commands") { await app.press("id:command-cancel"); await app.waitUntil(() => !app.shows("id:command-editor")); }
      up = true;
      now = [...l.was, l.more];
      await l.edit(app);
      await app.waitUntil(() => puts.length === 1);
      expect(puts).toEqual(l.puts);
    }
  });

  test("a failed command save leaves the name and multiline text ready to retry", async () => {
    const puts: unknown[] = [];
    const app = await open("./App.tsx", { ...wide, network: {
      ...server(puts),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const patch = JSON.parse(r.body!);
        puts.push(patch);
        return puts.length === 1 ? { status: 500 } : { body: view(patch.commands) };
      },
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-commands");
    await app.press("id:command-new");
    await app.type("id:command-name", "/Update all machines");
    await app.type("id:command-text", "one\ntwo");
    await app.press("id:command-save");
    await app.waitFor("id:command-note");
    expect(puts.length).toBe(0);
    await app.clear("id:command-name");
    await app.type("id:command-name", "report");
    await app.press("id:command-save");
    await app.waitFor("id:command-note");
    expect(app.value("id:command-name")).toBe("report");
    expect(app.value("id:command-text")).toBe("one\ntwo");
    await app.press("id:command-save");
    await app.waitUntil(() => !app.shows("id:command-editor"));
    expect(puts.length).toBe(2);
    expect(puts[1]).toEqual(puts[0]);
  });

  test("settings adds and toggles shared MCP servers, refusing literal keys", async () => {
    const puts: any[] = [];
    const app = await open("./App.tsx", { ...wide, network: server(puts) });
    await go(app, "settings");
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
    await app.waitFor("id:mcp-missing-github");
    expect(app.shows("text:/GITHUB_TOKEN/")).toBe(true);
    await app.press("id:mcp-enabled-github");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1].mcp_servers[0].enabled).toBe(false);
  });

  test("settings signs a remote MCP server in once and out again", async () => {
    const puts: any[] = [];
    let servers: { name: string; signed_in: boolean; renewable: boolean }[] = [];
    const starts: any[] = [];
    const app = await open("./App.tsx", { ...wide, network: {
      ...server(puts),
      [`GET ${URL}/api/mcp-oauth`]: () => ({ body: { servers } }),
      [`POST ${URL}/api/mcp-oauth/start`]: (r: { body?: string | null }) => {
        starts.push(JSON.parse(r.body!));
        servers = [{ name: "linear", signed_in: true, renewable: true }]; // as if the browser finished at once
        return { body: { url: "https://auth.example.com/authorize?state=x" } };
      },
      [`DELETE ${URL}/api/mcp-oauth?name=linear`]: () => { servers = []; return { body: { servers } }; },
    } });
    await go(app, "settings");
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

  test("a sign-in left unfinished in the browser holds up no other one; a sign-out that failed says so", async () => {
    const starts: string[] = [], signed = new Set(["old"]), at = (name: string) => ({ name, type: "http", url: `https://${name}.example/mcp` });
    let looks = 0;
    const app = await open("./App.tsx", { ...wide, clock: {}, network: {
      ...server([]),
      [`GET ${URL}/api/settings`]: { body: { ...view([]), current: { mcp_servers: [at("one"), at("two"), at("old")] } } },
      [`GET ${URL}/api/mcp-oauth`]: () => (looks++, { body: { servers: [...signed].map((name) => ({ name, signed_in: true, renewable: true })) } }),
      [`POST ${URL}/api/mcp-oauth/start`]: (r: { body?: string | null }) => (starts.push(JSON.parse(r.body!).name), { body: { url: "https://auth.example.com/authorize" } }),
      [`DELETE ${URL}/api/mcp-oauth?name=old`]: { status: 502 },
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-signin-one"); // and its page is closed there
    await app.waitUntil(() => starts.length === 1 && app.enabled("id:mcp-signin-one"));
    await app.press("id:mcp-signin-two");
    await app.waitUntil(() => starts.length === 2 && app.enabled("id:mcp-signin-one"));
    const before = looks;
    await app.clock!.runFor(30_000);
    expect(looks - before).toBeGreaterThan(5);
    expect(looks - before).toBeLessThanOrEqual(10); // one look at a time for both
    signed.add("one"); signed.add("two");
    await app.waitFor("id:mcp-signout-one");
    await app.waitFor("id:mcp-signout-two");
    const done = looks;
    await app.clock!.runFor(30_000);
    expect(looks).toBe(done);
    await app.press("id:mcp-signout-old");
    await app.waitFor("text:Couldn’t sign out (502)");
    expect(app.shows("id:mcp-signout-old")).toBe(true);
  });

  test("leaving MCP or Slack stops outstanding sign-in and permissions checks", async () => {
    let oauth = 0, settings = 0;
    const slack = { state: "connected", rules: { enabled: true, channels: [], daily_limit: 10, signature: "" }, manifest: {} };
    const data = { ...view([]), current: { mcp_servers: [{ name: "one", type: "http", url: "https://one.example/mcp" }] }, effective: { ...view([]).effective, slack } };
    const app = await open("./App.tsx", { ...wide, clock: {}, network: {
      ...server([]),
      [`GET ${URL}/api/settings`]: () => (settings++, { body: data }),
      [`GET ${URL}/api/mcp-oauth`]: () => (oauth++, { body: { servers: [] } }),
      [`POST ${URL}/api/mcp-oauth/start`]: { body: { url: "https://auth.example.com/authorize" } },
      [`POST ${URL}/api/slack/check`]: { body: { ok: true } },
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-signin-one");
    await app.clock!.runFor(6000);
    expect(oauth).toBeGreaterThan(1);
    const before = oauth;
    await app.press("id:settings-tab-slack");
    await app.press("id:slack-check-run");
    const started = settings;
    await app.clock!.runFor(4500);
    expect(settings).toBeGreaterThan(started);
    expect(oauth).toBe(before);
    await app.press("id:settings-tab-commands");
    await app.waitFor("id:command-new");
    const after = settings;
    await app.clock!.runFor(12_000);
    expect(settings).toBe(after);
  });

  test("editing a signed-in MCP address offers sign-in again without reopening settings", async () => {
    const puts: any[] = [];
    const app = await open("./App.tsx", { ...wide, network: {
      ...server(puts),
      [`GET ${URL}/api/settings`]: () => ({ body: { ...view([]), current: { mcp_servers: [{ name: "tape", type: "http", url: "https://strategy.example/mcp" }] } } }),
      [`GET ${URL}/api/mcp-oauth`]: () => ({ body: { servers: puts.length ? [] : [{ name: "tape", signed_in: true, renewable: true }] } }),
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-mcp");
    await app.waitFor("id:mcp-signout-tape");
    await app.press("id:mcp-edit-tape");
    await app.waitFor("id:mcp-editor");
    await app.clear("id:mcp-url");
    await app.type("id:mcp-url", "https://desk.example/mcp");
    await app.press("id:mcp-save");
    await app.waitUntil(() => puts.length === 1);
    await app.waitFor("id:mcp-signin-tape");
    expect(app.shows("id:mcp-signout-tape")).toBe(false);
  });

  test("settings adds, replaces and deletes shared keys without ever showing a value", async () => {
    const puts: any[] = [];
    const sent: any[] = [];
    let keys: { name: string; updated: string }[] = [];
    const app = await open("./App.tsx", { ...wide, network: {
      ...server(puts),
      [`GET ${URL}/api/secrets`]: () => ({ body: { secrets: keys } }),
      [`PUT ${URL}/api/secrets`]: (r: { body?: string | null }) => {
        const b = JSON.parse(r.body!); sent.push(b);
        keys = keys.filter((k) => k.name !== b.name);
        if (b.value) keys.push({ name: b.name, updated: "2026-11-17T00:00:00Z" });
        return { body: { secrets: keys } };
      },
    } });
    await go(app, "settings");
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
    await app.type("id:secret-value", "replacement");
    app.onDialog(() => "Cancel");
    await app.press("id:secret-save");
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(sent.length).toBe(1);
    app.onDialog(() => "Replace");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 2 && !app.shows("id:secret-editor"));
    expect(sent[1]).toEqual({ name: "GITHUB_TOKEN", value: "replacement" });
    expect(app.shows("text:replacement")).toBe(false);
    await app.press("id:secret-row-GITHUB_TOKEN");
    expect(app.value("id:secret-value")).toBe("");
    app.onDialog(() => "Delete");
    await app.press("id:secret-delete");
    await app.waitUntil(() => sent.length === 3);
    expect(sent[2]).toEqual({ name: "GITHUB_TOKEN", value: null });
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
    await app.waitUntil(() => sent.length === 5);
    expect(sent.slice(3)).toEqual([{ name: "CLAUDE_ACCOUNT_GATEWAY_API_KEY", value: "sk-ant-live" }, { name: "CLAUDE_ACCOUNT_GATEWAY_BASE_URL", value: "https://gw.example.com" }]);
    await app.waitFor("id:account-gateway");
    expect(app.count("id:secret-row-CLAUDE_ACCOUNT_GATEWAY_API_KEY")).toBe(0);
  });

  test("a short literal authorization header is refused, and an HTTP save never includes the command draft", async () => {
    const puts: unknown[] = [];
    const app = await open("./App.tsx", { ...wide, network: server(puts) });
    await go(app, "settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-new");
    await app.type("id:mcp-name", "docs");
    await app.type("id:mcp-command", "local-only");
    await app.type("id:mcp-env", "API_KEY=local-only");
    await app.press("text:Remote (HTTP)");
    await app.type("id:mcp-url", "https://docs.example.com/mcp");
    await app.type("id:mcp-headers", "Authorization: Bearer short");
    await app.press("id:mcp-save");
    await app.waitFor("id:mcp-note");
    expect(puts.length).toBe(0);
    await app.clear("id:mcp-headers");
    await app.type("id:mcp-headers", "Authorization: Bearer ${DOCS_TOKEN}");
    await app.press("id:mcp-save");
    await app.waitFor("id:mcp-missing-docs");
    expect(puts).toEqual([{ mcp_servers: [{ name: "docs", enabled: true, type: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } }] }]);
    expect(app.shows("id:mcp-signin-docs")).toBe(false);
    await app.press("id:mcp-edit-docs");
    app.onDialog(() => "Delete");
    await app.press("id:mcp-delete");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1]).toEqual({ mcp_servers: [] });
  });

  test("settings connects Slack: turn it on, paste the two tokens, and set what Noob may answer", async () => {
    const puts: any[] = [], sent: any[] = [];
    let keys: { name: string; updated: string }[] = [], old = true;
    const manifest = { display_information: { name: "Noob" }, settings: { socket_mode_enabled: true } };
    let slack = { state: "off", received: 0, replied: 0, waiting: 0, names: { C0456EFGH: "eng-release" } as Record<string, string>, rules: { enabled: false, channels: [] as string[], daily_limit: 10, signature: "" }, manifest };
    const view = () => ({ current: {}, effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2, slack }, options: { clis: [], autonomy: [] } });
    const app = await open("./App.tsx", { ...wide, network: {
      ...hub([]),
      [`GET ${URL}/api/settings`]: () => ({ body: view() }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const p = JSON.parse(r.body!); puts.push(p);
        slack = { ...slack, rules: { ...slack.rules, ...p.slack }, state: p.slack?.enabled ? "setup" : slack.state };
        return { body: view() };
      },
      [`POST ${URL}/api/slack/check`]: () => old ? { status: 404, body: { error: "not found" } } : ({ body: { ok: true, check: { at: "2026-12-02T10:30:00Z", items: [
        { id: "app_token", status: "ok" }, { id: "user_token", status: "ok", detail: "@you · Acme" },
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
    await go(app, "settings");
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
    await app.press("id:slack-key-set-SLACK_USER_TOKEN");
    await app.type("id:secret-value", "xoxp-example");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 2);
    expect(sent[1]).toEqual({ name: "SLACK_USER_TOKEN", value: "xoxp-example" });
    await app.waitFor("text:Connecting…");
    expect(app.shows("text:xoxp-example")).toBe(false);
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
    await app.waitFor("text:/^The server runs an older Noob/"); // and can be asked again after its update
    old = false;
    await app.press("id:slack-check-run");
    await app.waitFor("text:2 of 5 checks need attention");
    await app.waitFor("id:slack-check-item-scope:channels:read");
    await app.waitFor("text:You are not in this channel: Noob only sees conversations you are in");
    await app.press("id:slack-check-summary");
    await app.waitUntil(() => app.count("id:slack-check-item-scope:channels:read") === 0);
    await app.press("id:slack-check-summary");
    await app.waitFor("id:slack-check-item-app_token");
    // the signature: Noob's own by default, previewed as the muted line under a reply
    await app.waitFor("text:🤖 Noob · Opus 5.6 acting for @you");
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
    const app = await open("./App.tsx", { ...wide, network: {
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
    await go(app, "settings");
    await app.press("id:settings-tab-discord");
    await app.waitFor("id:discord-status");
    await app.press("id:discord-enabled");
    await app.waitUntil(() => puts.length === 1);
    expect(puts[0]).toEqual({ discord: { enabled: true } });
    await app.waitFor("text:Waiting for the bot token");
    await app.waitFor("id:discord-step-intent");
    await app.waitFor("id:discord-no-servers");
    await app.press("id:discord-key-set");
    await app.waitFor("id:secret-editor");
    await app.type("id:secret-value", "MTIz.bot.token");
    await app.press("id:secret-save");
    await app.waitUntil(() => sent.length === 1);
    expect(sent[0]).toEqual({ name: "DISCORD_BOT_TOKEN", value: "MTIz.bot.token" });
    expect(app.shows("text:MTIz.bot.token")).toBe(false);
    // the primary connects: the bot's servers and channels appear (the next settings answer carries them)
    discord = { ...discord, state: "connected", bot: "noob-bot", app: "123", received: 4, replied: 1,
      guilds: [{ id: G, name: "Acme", channels: [{ id: HELP, name: "help" }, { id: FORUM, name: "questions", forum: true }, { id: "2200000000000000003", name: "general" }] }] };
    await app.press("id:discord-limit-menu");
    await app.press("id:discord-limit-0");
    await app.waitUntil(() => puts.length === 2);
    expect(puts[1]).toEqual({ discord: { daily_limit: 0 } });
    await app.waitFor("text:@noob-bot · 1 server");
    await app.press(`id:discord-add-${G}`);
    await app.press(`id:discord-add-${HELP}`);
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ discord: { guilds: [{ id: G, name: "Acme", channels: [HELP] }] } });
    await app.press(`id:discord-add-${G}`);
    await app.press(`id:discord-add-${FORUM}`);
    await app.waitUntil(() => puts.length === 4);
    expect(puts[3].discord.guilds[0].channels).toEqual([HELP, FORUM]);
    await app.waitFor(`id:discord-channel-${FORUM}`);
    await app.press(`id:discord-channel-remove-${HELP}`);
    await app.waitUntil(() => puts.length === 5);
    expect(puts[4].discord.guilds[0].channels).toEqual([FORUM]);
  });

  test("a missing Discord section offers the fleet update, waits for confirmation, and is there once the update is through", async () => {
    let updates = 0, state = "";
    const fresh = () => state === "current", at = new Date().toISOString();
    const app = await open("./App.tsx", { ...wide, clock: {}, network: {
      ...server([]),
      [`GET ${URL}/api/settings`]: () => ({ body: { ...view([]), effective: { ...view([]).effective, ...(fresh() ? { discord: { state: "off", received: 0, replied: 0, waiting: 0, permissions: "0", rules: { enabled: false, guilds: [], daily_limit: 20, signature: "" } } } : {}) } } }),
      [`GET ${URL}/api/status`]: () => ({ body: { ...status, ...(state ? { update: { at }, hosts: status.hosts.map((h) => ({ ...h, update: { at, ts: at, state } })) } : {}) } }),
      [`POST ${URL}/api/fleet/update`]: () => { updates++; return { body: { ok: true } }; },
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-discord");
    await app.waitFor("id:discord-update");
    expect(app.shows("id:discord-enabled")).toBe(false);
    app.onDialog(() => "Cancel");
    await app.press("id:discord-update");
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(updates).toBe(0);
    app.onDialog(() => "Update");
    await app.press("id:discord-update");
    await app.waitUntil(() => updates === 1);
    await app.waitFor("text:Updating…");
    state = "updating";
    await app.clock!.runFor(121_000); // without a socket the status is read every two minutes
    await app.waitFor("text:Updating · 0/1 done");
    expect(app.shows("id:discord-enabled")).toBe(false);
    state = "current";
    await app.clock!.runFor(121_000);
    await app.waitFor("id:discord-enabled");
  });

  test("Discord opens the failed setup step and keeps a signature on failure, separately from keywords", async () => {
    const puts: any[] = [];
    const discord = { state: "error", error: "intents", received: 0, replied: 0, waiting: 0, permissions: "0",
      rules: { enabled: true, guilds: [{ id: "1100000000000000001", name: "Acme", channels: ["2200000000000000001"] }], daily_limit: 20, signature: "", keywords: [] } };
    const snapshot = () => ({ ...view([]), effective: { ...view([]).effective, discord } });
    const app = await open("./App.tsx", { ...wide, network: {
      ...server(puts),
      [`GET ${URL}/api/settings`]: () => ({ body: snapshot() }),
      [`PUT ${URL}/api/settings`]: (r: { body?: string | null }) => {
        const body = JSON.parse(r.body!);
        puts.push(body);
        if (puts.length === 1) return { status: 500 };
        discord.rules = { ...discord.rules, ...body.discord };
        return { body: snapshot() };
      },
    } });
    await go(app, "settings");
    await app.press("id:settings-tab-discord");
    await app.waitFor("text:/Privileged Gateway Intents/");
    await app.press("id:discord-step-create");
    await app.waitFor("text:/In the Developer Portal/");
    expect(app.shows("text:/Privileged Gateway Intents/")).toBe(false);
    await app.type("id:discord-keywords", "docs, help");
    await app.type("id:discord-signature", "Noob for Acme");
    await app.press("id:discord-save");
    await app.waitUntil(() => puts.length === 1);
    expect(app.value("id:discord-signature")).toBe("Noob for Acme");
    await app.press("id:discord-save");
    await app.waitUntil(() => puts.length === 2 && !app.shows("id:discord-save"));
    expect(puts[1]).toEqual({ discord: { signature: "Noob for Acme" } });
    await app.press("id:discord-keywords-save");
    await app.waitUntil(() => puts.length === 3);
    expect(puts[2]).toEqual({ discord: { keywords: ["docs", "help"] } });
    await app.press("id:discord-channel-remove-2200000000000000001");
    await app.waitUntil(() => puts.length === 4);
    expect(puts[3]).toEqual({ discord: { guilds: [] } });
  });

  test("a command path can be long and malformed variables are kept for correction", async () => {
    const puts: unknown[] = [];
    const app = await open("./App.tsx", { ...wide, network: server(puts) });
    await go(app, "settings");
    await app.press("id:settings-tab-mcp");
    await app.press("id:mcp-new");
    const path = "/opt/acme/tools/documentation/bin/mcp";
    await app.type("id:mcp-name", "docs");
    await app.type("id:mcp-command", path);
    await app.type("id:mcp-env", "TEAM acme");
    await app.press("id:mcp-save");
    await app.waitFor("id:mcp-note");
    expect(puts.length).toBe(0);
    expect(app.value("id:mcp-env")).toBe("TEAM acme");
    await app.clear("id:mcp-env");
    await app.type("id:mcp-env", "TEAM=acme");
    await app.press("id:mcp-save");
    await app.waitUntil(() => puts.length === 1);
    expect(puts).toEqual([{ mcp_servers: [{ name: "docs", type: "stdio", command: path, args: [], env: { TEAM: "acme" }, enabled: true }] }]);
  });
});
