// The app as a whole: signing in, starting, staying up.
import { describe, expect, open, test } from "nsh/test";
import { URL, STORAGE, ts, status, hub, auth, newLog, here } from "./testing";

describe("login", () => {
  test("email and authenticator codes log in and keep the session", async () => {
    const log = newLog();
    const app = await open("./App.tsx", { network: { ...hub([]), ...auth(log) } });
    await app.waitFor("Sign in to Noob");
    await app.clear("id:url");
    await app.type("id:url", "hub.test:8787/");
    await app.type("id:email", "ceo@example.com");
    await app.press("id:send-code");
    await app.waitFor("id:code");
    expect(log.starts).toEqual([{ email: "ceo@example.com" }]);
    expect(app.shows("text:/Resend \\(\\d+s\\)/")).toBe(true);
    await app.type("id:totp", "654321");
    await app.type("id:code", "AB12CD34"); // submits only with both factors
    await app.waitFor("id:composer");
    expect(log.verifies).toEqual([{ email: "ceo@example.com", code: "AB12CD34", totp: "654321" }]);
    expect(app.storage()["hub.token"]).toBe("sess");
    expect(app.storage()["hub.url"]).toBe(URL);
    expect(app.storage()["hub.email"]).toBe("ceo@example.com");
  });

  test("served by the hub: no address field; a pasted code with spaces works", async () => {
    const log = newLog();
    const app = await open("./App.tsx", {
      host: { handlers: { page: { origin: URL } } },
      storage: { "hub.email": "ceo@example.com" },
      network: { ...hub([]), ...auth(log) },
    });
    await app.waitFor("Sign in to Noob");
    expect(app.shows("id:url")).toBe(false);
    expect(app.value("id:email")).toBe("ceo@example.com");
    await app.submit("id:email");
    await app.waitFor("id:code");
    await app.type("id:totp", "654321");
    await app.paste("id:code", { text: "AB12 CD34" });
    await app.waitFor("id:composer");
  });

  test("a wrong code, rate limits and no email configured are explained", async () => {
    const log = newLog();
    const app = await open("./App.tsx", { host: { handlers: { page: { origin: URL } } }, network: { ...hub([]), ...auth(log) } });
    await app.type("id:email", "ceo@example.com");
    await app.press("id:send-code");
    await app.type("id:totp", "654321");
    await app.type("id:code", "00000000");
    await app.waitFor("bad code");
    expect(app.value("id:code")).toBe("00000000");
    // OtpInput keeps the caret at the end (Select All collapses to it), so a
    // user empties it one Backspace per cell, as here.
    for (let i = 0; i < 8; i++) await app.keyboard.press("backspace");
    expect(app.value("id:code")).toBe("");
    await app.type("id:code", "AB12CD34");
    expect(app.value("id:totp")).toBe("");
    await app.type("id:totp", "654321");
    await app.waitFor("id:composer");

    const limited = await open("./App.tsx", { host: { handlers: { page: { origin: URL } } }, network: auth(newLog(), { start: 429 }) });
    await limited.type("id:email", "ceo@example.com");
    await limited.press("id:send-code");
    await limited.waitFor("text:/请求太频繁/");

    const noMail = await open("./App.tsx", { host: { handlers: { page: { origin: URL } } }, network: auth(newLog(), { start: 503 }) });
    await noMail.type("id:email", "ceo@example.com");
    await noMail.press("id:send-code");
    await noMail.waitFor("text:/can’t send email yet/");
  });

  test("an unreachable server is told apart", async () => {
    const app = await open("./App.tsx", { network: {} });
    await app.clear("id:url");
    await app.type("id:url", "nowhere.test:1");
    await app.type("id:email", "ceo@example.com");
    await app.press("id:send-code");
    await app.waitFor("text:/Can’t reach/");
  });

  test("a 401 sends you back to the login", async () => {
    const app = await open("./App.tsx", {
      storage: STORAGE,
      network: { [`GET ${URL}/api/feed`]: { status: 401 }, [`GET ${URL}/api/status`]: { status: 401 } },
    });
    await app.waitFor("Your session expired. Please sign in again.");
    expect(app.storage()["hub.token"]).toBe(undefined);
  });

  test("退出登录 calls logout and forgets the session", async () => {
    const log = newLog();
    const app = await open("./App.tsx", {
      storage: STORAGE, width: 1200, height: 800, platform: "macos",
      network: { ...hub([]), ...auth(log), [`GET ${URL}/api/settings`]: { status: 500 } },
    });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.press("id:settings-tab-account");
    await app.press("id:logout");
    await app.waitFor("Sign in to Noob");
    expect(log.logouts).toBe(1);
    expect(app.storage()["hub.token"]).toBe(undefined);
  });
  test("the server address, email and IPs show as **** until the one privacy switch shows them", async () => {
    const app = await open("./App.tsx", {
      storage: { ...STORAGE, "hub.url": "https://noob.example.io", "hub.email": "ceo@example.com" }, width: 1200, height: 800, platform: "macos",
      network: {
        ...Object.fromEntries(Object.entries(hub([])).map(([k, v]) => [k.replace(URL, "https://noob.example.io"), v])),
        "GET https://noob.example.io/api/settings": { status: 500 },
        "GET https://noob.example.io/api/allow-ips": { body: { entries: [{ value: "203.0.113.7", mine: true }], on: true, ip: "203.0.113.7", machines: [], pending: null } },
      },
    });
    await app.press("id:user-menu");
    expect(app.shows("text:****")).toBe(false); // the account menu shows only the user name
    expect(app.shows("example")).toBe(false);
    await app.press("id:settings");
    await app.press("id:settings-tab-account");
    await app.waitFor("id:account-url");
    await app.waitFor("id:show-private");
    expect(app.shows("example")).toBe(false);
    expect(app.shows("203.0")).toBe(false);
    expect(app.count("text:****")).toBeGreaterThanOrEqual(3); // sidebar tile, account row, allow-list row
    await app.press("id:show-private");
    await app.waitFor("text:noob.example.io");
    expect(app.count("text:noob.example.io")).toBe(2);
    expect(app.shows("text:203.0.113.7")).toBe(true);
    expect(app.storage()["hub.showPrivate"]).toBe("1");
    await app.press("id:show-private");
    await app.waitUntil(() => !app.shows("text:203.0.113.7"));
    expect(app.shows("example")).toBe(false);
    expect(app.storage()["hub.showPrivate"]).toBe("0");
  });
  test("showing private info is remembered on this device", async () => {
    const app = await open("./App.tsx", { storage: { ...STORAGE, "hub.email": "ceo@example.com", "hub.showPrivate": "1" }, width: 1200, height: 800, platform: "macos", network: { ...hub([]), [`GET ${URL}/api/settings`]: { status: 500 } } });
    await app.press("id:user-menu");
    expect(app.shows("text:ceo@example.com")).toBe(true);
  });
  test("the settings sidebar searches sections by name and by what is on them", async () => {
    const app = await open("./App.tsx", { storage: STORAGE, width: 1200, height: 800, platform: "macos", network: { ...hub([]), [`GET ${URL}/api/settings`]: { status: 500 } } });
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.waitFor("id:settings-tab-commands");
    expect(app.shows("id:settings-conn")).toBe(true);
    await app.type("id:settings-search", "language");
    await app.waitUntil(() => !app.shows("id:settings-tab-commands"));
    expect(app.shows("id:settings-tab-account")).toBe(true);
    await app.clear("id:settings-search");
    await app.type("id:settings-search", "commands");
    await app.waitFor("id:settings-tab-commands");
    expect(app.shows("id:settings-tab-account")).toBe(false);
    await app.press("id:settings-tab-commands");
    expect(app.accessibility("id:settings-tab-commands")?.selected).toBe(true);
    await app.clear("id:settings-search");
    await app.type("id:settings-search", "nothing-like-this");
    await app.waitFor("id:settings-search-empty");
  });
  test("the iOS account menu is the system sheet, and its settings row closes it", async () => {
    const app = await open("./App.tsx", { storage: STORAGE, network: hub([]), width: 390, height: 844, platform: "ios" });
    await app.press("label:Menu");
    await app.press("id:user-menu");
    await app.waitFor("id:user-sheet");
    expect(app.shows("id:user-menu-avatar")).toBe(false);
    // The segmented controls are UIKit's, which this headless host does not draw; the simulator shows them.
    expect(app.shows("Appearance")).toBe(true);
    expect(app.shows("Language")).toBe(true);
    await app.press("id:settings");
    await app.waitUntil(() => !app.shows("id:user-sheet"));
  });
  for (const platform of ["android"] as const) {
    test(`the mobile account menu on ${platform} switches appearance and language`, async () => {
      const app = await open("./App.tsx", { storage: STORAGE, network: hub([]), width: 1200, height: 844, platform });
      await app.press("id:user-menu");
      await app.waitFor("id:theme-dark");
      expect(app.shows("id:user-menu-avatar")).toBe(false);
      await app.press("id:theme-dark");
      expect(app.storage()["hub.theme"]).toBe("dark");
      await app.press("id:theme-light");
      expect(app.storage()["hub.theme"]).toBe("light");
      // Auto follows the system again: no appearance of its own is kept.
      await app.press("id:theme-system");
      expect(app.storage()["hub.theme"]).toBeUndefined();
      await app.press("id:menu-language");
      await app.press("id:menu-language-back");
      await app.waitFor("id:settings");
      await app.press("id:menu-language");
      await app.press("id:menu-lang-zh");
      expect(app.storage()["hub.lang"]).toBe("zh");
      await app.waitUntil(() => !app.shows("id:menu-lang-zh"));
      await app.press("id:user-menu");
      await app.press("id:settings");
      await app.waitFor("id:settings-tab-account");
    });
  }
  test("the sidebar user menu switches appearance and language and opens settings", async () => {
    const app = await open("./App.tsx", { storage: STORAGE, network: hub([]), width: 1200, height: 800, platform: "macos" });
    await app.press("id:user-menu");
    await app.press("id:theme-dark");
    expect(app.storage()["hub.theme"]).toBe("dark");
    await app.press("id:menu-language");
    await app.press("id:menu-lang-zh");
    expect(app.storage()["hub.lang"]).toBe("zh");
    // the sidebar and the page beside it follow at once
    await app.waitFor("自动化");
    await app.waitFor("id:root-tabs >> text:对话");
    expect(app.shows("Workbench")).toBe(false);
    await app.press("id:user-menu");
    await app.press("id:settings");
    await app.waitFor("id:settings-tab-account");
  });
});

describe("resilience", () => {
  test("typing a slash command deduplicates in-flight GET /api/settings requests", async () => {
    let settingsCalls = 0;
    const app = await open("./App.tsx", {
      storage: STORAGE,
      width: 1200,
      height: 800,
      platform: "macos",
      clock: {},
      network: {
        ...hub([]),
        [`GET ${URL}/api/settings`]: () => {
          settingsCalls++;
          return {
            delay: 500,
            body: {
              current: {},
              effective: { agents: [], autonomy: "onboarding", routines: [], max_parallel: 2 },
              options: { clis: [], autonomy: [] },
            },
          };
        },
      },
    });
    await app.waitFor("id:composer");
    await app.type("id:composer", "/status");
    expect(settingsCalls).toBe(1);
    await app.wait(600);
    expect(settingsCalls).toBe(1);
  });

  test("cold startup issues one GET each for /api/feed, /api/status, and /api/channels even when /api/status is slow", async () => {
    let feeds = 0, statuses = 0, channels = 0;
    const app = await open("./App.tsx", {
      storage: STORAGE,
      width: 1200,
      height: 800,
      platform: "macos",
      clock: {},
      network: {
        ...hub([]),
        [`GET ${URL}/api/feed`]: () => { feeds++; return { body: { events: [] } }; },
        [`GET ${URL}/api/feed?*`]: () => { feeds++; return { body: { events: [] } }; },
        [`GET ${URL}/api/status`]: () => { statuses++; return { delay: 300, body: status }; },
        [`GET ${URL}/api/channels`]: () => { channels++; return { body: { channels: [] } }; },
      },
    });
    await app.clock!.runFor(600);
    await app.waitFor("id:composer");
    expect(feeds).toBe(1);
    expect(statuses).toBe(1);
    expect(channels).toBe(1);
  });

  test("handles partial /api/status without active array and malformed /api/settings without crashing", async () => {
    const app = await open("./App.tsx", {
      storage: STORAGE,
      width: 1200,
      height: 800,
      platform: "macos",
      network: {
        ...hub([], [{ id: "e1", ts: ts(-1), from: "lead@mac", kind: "notice", text: "Finished T-0007", ref: "T-0007" }]),
        [`GET ${URL}/api/status`]: () => ({
          body: { tasks: { proposed: 0, inbox: 0, active: 0, blocked: 0, failed: 0, done: 1 }, decisions: [], recent: [], hosts: [] },
        }),
        [`GET ${URL}/api/settings`]: () => ({ body: { ok: true } }),
      },
    });
    await app.waitFor("id:composer");
    await app.type("id:composer", "/status");
    await app.wait(100);
    expect(app.shows("id:composer")).toBe(true);
  });
});
