// The owner asked for several API keys and several hosts per Claude API account (T-13902, 2026-12-07): one key ran
// out of its daily gateway limit and the only way on was to replace it by hand.
import { beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountEnv, accountLabel, accounts, accountsInfo, classify, classifyFor, failoverAccount, numbered, reportFailure, sharedKeyId, usable } from "../src/accounts";
import { HOME_DIR, P } from "../src/core";
import { _resetSecretCache, sharedSecrets } from "../src/secrets";

mkdtempSync(join(tmpdir(), "multi-key-"));
mkdirSync(P("journal"), { recursive: true });
const cfg = { server: { token: "t" }, cloud: { url: "http://hub.test" }, accounts: [], clis: { preference: ["claude"] }, claude_accounts: { gw: { priority: 9 } } } as any;
const share = async (values: Record<string, string>) => {
  _resetSecretCache();
  await sharedSecrets(cfg, (async () => Response.json({ values })) as any);
};
const api = () => accounts(cfg, "claude").filter((a) => a.name === "gw");

beforeEach(() => { _resetSecretCache(); rmSync(join(HOME_DIR, "accounts", "state.json"), { force: true }); });

test("numbered keys come in index order, gaps allowed, empty ones skipped", () => {
  expect(numbered({ K_3: "c", K: "a", K_10: "d", K_2: "", OTHER: "x", K_X: "y" }, "K")).toEqual(["a", "c", "d"]);
});

test("an account with two keys and two hosts runs as four slots, key 1 on every host first", async () => {
  await share({ CLAUDE_ACCOUNT_GW_API_KEY: "k1", CLAUDE_ACCOUNT_GW_API_KEY_2: "k2", CLAUDE_ACCOUNT_GW_BASE_URL: "https://a.example", CLAUDE_ACCOUNT_GW_BASE_URL_2: "https://b.example" });
  const list = api();
  expect(list.map(accountLabel)).toEqual(["claude/gw", "claude/gw@h2", "claude/gw#k2", "claude/gw#k2@h2"]);
  expect(list.map((a) => [accountEnv(a).ANTHROPIC_API_KEY, accountEnv(a).ANTHROPIC_BASE_URL])).toEqual([
    ["k1", "https://a.example"], ["k1", "https://b.example"], ["k2", "https://a.example"], ["k2", "https://b.example"]]);
  // the machine page still shows one row for the account (it lists installed CLIs only: CI has no claude binary)
  const which = spyOn(Bun, "which").mockImplementation(((c: string) => (c === "claude" ? "/usr/local/bin/claude" : null)) as any);
  try { expect(accountsInfo(cfg).filter((i) => i.name === "gw")).toHaveLength(1); } finally { which.mockRestore(); }
});

test("a single key and host stays one account with its old state key", async () => {
  await share({ CLAUDE_ACCOUNT_GW_API_KEY: "k1" });
  const list = api();
  expect(list).toHaveLength(1);
  expect(list[0].slot).toBeUndefined();
  expect(accountLabel(list[0])).toBe("claude/gw");
});

test("a spent key parks it on every host and the next key takes over", async () => {
  await share({ CLAUDE_ACCOUNT_GW_API_KEY: "k1", CLAUDE_ACCOUNT_GW_API_KEY_2: "k2", CLAUDE_ACCOUNT_GW_BASE_URL: "https://a.example", CLAUDE_ACCOUNT_GW_BASE_URL_2: "https://b.example" });
  const [k1h1, k1h2, k2h1] = api();
  await reportFailure(k1h1, "quota", "API Error: Request rejected (429) · daily limit reached", cfg);
  expect(usable(k1h1)).toBe(false);
  expect(usable(k1h2)).toBe(false);
  expect(usable(k2h1)).toBe(true);
  expect(accountLabel(failoverAccount(cfg, k1h1, ["claude"], (c) => c === "claude")!)).toBe("claude/gw#k2");
});

test("an unreachable host moves to the next host with the same key", async () => {
  await share({ CLAUDE_ACCOUNT_GW_API_KEY: "k1", CLAUDE_ACCOUNT_GW_BASE_URL: "https://a.example", CLAUDE_ACCOUNT_GW_BASE_URL_2: "https://b.example" });
  const [h1, h2] = api();
  const out = "API Error: Connection error.";
  expect(classifyFor(h1, out)).toBe("host");
  await reportFailure(h1, "host", out, cfg);
  expect(usable(h1)).toBe(false);
  expect(usable(h2)).toBe(true);
  const next = failoverAccount(cfg, h1, ["claude"], (c) => c === "claude")!;
  expect([accountLabel(next), accountEnv(next).ANTHROPIC_API_KEY, accountEnv(next).ANTHROPIC_BASE_URL]).toEqual(["claude/gw@h2", "k1", "https://b.example"]);
});

test("with one host a connection error stays a plain failed run", async () => {
  await share({ CLAUDE_ACCOUNT_GW_API_KEY: "k1", CLAUDE_ACCOUNT_GW_BASE_URL: "https://a.example" });
  const [a] = api();
  expect(classify("API Error: Connection error.")).toBe("host");
  expect(classifyFor(a, "API Error: Connection error.")).toBeNull();
  await reportFailure(a, "host", "API Error: Connection error.", cfg);
  expect(usable(a)).toBe(true);
});

test("the team API key takes numbered siblings too, and each key has its own fingerprint", async () => {
  await share({ ANTHROPIC_API_KEY: "k1", ANTHROPIC_API_KEY_2: "k2" });
  const list = accounts({ ...cfg, accounts: undefined }, "claude").filter((a) => a.name === "api");
  expect(list.map((a) => accountEnv(a).ANTHROPIC_API_KEY)).toEqual(["k1", "k2"]);
  expect(sharedKeyId(list[0])).not.toBe(sharedKeyId(list[1]));
});

test("an older machine's account pattern ignores the extra keys", () => {
  const old = /^CLAUDE_ACCOUNT_([A-Z0-9]+(?:_[A-Z0-9]+)*?)_(TOKEN|API_KEY|BASE_URL)$/;
  expect(old.test("CLAUDE_ACCOUNT_GW_API_KEY_2")).toBe(false);
  expect(old.test("CLAUDE_ACCOUNT_GW_BASE_URL_2")).toBe(false);
});
