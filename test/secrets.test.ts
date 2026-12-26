import { describe, expect, test } from "bun:test";
import { ACCOUNT_SECRET, seal, secretProblem, unseal } from "../cloud/src/secrets";
import { sharedSecrets, _resetSecretCache } from "../src/secrets";
import { mcpLaunch } from "../src/runner";
import { readFileSync, statSync } from "node:fs";

describe("shared secrets", () => {
  test("sealed values open only with the same machine key and name", async () => {
    const s = await seal("tok", "A", "value-1");
    expect(s).not.toContain("value-1");
    expect(await unseal("tok", "A", s)).toBe("value-1");
    expect(await unseal("other", "A", s)).toBeNull();
    expect(await unseal("tok", "B", s)).toBeNull();
  });
  test("names and values are checked", () => {
    expect(secretProblem("GITHUB_TOKEN", "x")).toBeNull();
    expect(secretProblem("GITHUB_TOKEN", null)).toBeNull();
    expect(secretProblem("1BAD", "x")).not.toBeNull();
    expect(secretProblem("A-B", "x")).not.toBeNull();
    expect(secretProblem("A", "x".repeat(9000))).not.toBeNull();
  });
  test("only AI-account credentials can be read back by the owner's account editor", () => {
    for (const n of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_2", "ANTHROPIC_BASE_URL_12", "CLAUDE_ACCOUNT_GW_API_KEY",
      "CLAUDE_ACCOUNT_GW_API_KEY_3", "CLAUDE_ACCOUNT_WORK_TEAM_BASE_URL", "CLAUDE_ACCOUNT_HUACNLEE_APPY_TOKEN"]) expect(ACCOUNT_SECRET.test(n)).toBe(true);
    for (const n of ["GITHUB_TOKEN", "SLACK_BOT_TOKEN", "ANTHROPIC_API_KEY_1", "ANTHROPIC_API_KEY_100", "MCP_OAUTH_LINEAR", "CLAUDE_ACCOUNT__TOKEN",
      "anthropic_api_key", "OPENAI_API_KEY"]) expect(ACCOUNT_SECRET.test(n)).toBe(false);
  });
  test("a machine fetches values with its machine key; a failure keeps the last good set", async () => {
    _resetSecretCache();
    const cfg = { cloud: { url: "https://hub.example" }, server: { token: "tok" } } as any;
    const seen: string[] = [];
    const ok = (async (u: string, init: any) => { seen.push(`${u} ${init.headers.Authorization}`); return Response.json({ values: { K: "v" } }); }) as any;
    expect(await sharedSecrets(cfg, ok)).toEqual({ K: "v" });
    expect(seen).toEqual(["https://hub.example/api/secrets/values Bearer tok"]);
    expect(await sharedSecrets(cfg, (async () => new Response("", { status: 500 })) as any, 0)).toEqual({ K: "v" });
    _resetSecretCache();
    expect(await sharedSecrets(cfg, (async () => new Response("", { status: 500 })) as any)).toEqual({});
  });
  test("overlapping MCP reads share a secrets fetch, including a forced refresh, only for the same machine key and Worker", async () => {
    _resetSecretCache();
    const cfg = { cloud: { url: "https://hub.example" }, server: { token: "key-a" } };
    let calls = 0;
    const fetcher = (async (_url: string) => Response.json({ values: { NOOP_OAUTH_DESK: `access-${++calls}` } })) as typeof fetch;
    try {
      const read = (age?: number) => sharedSecrets(cfg, fetcher, age);
      for (const values of await Promise.all([read(), read(), read()])) expect(values).toEqual({ NOOP_OAUTH_DESK: "access-1" });
      for (const values of await Promise.all([read(0), read(), read(0)])) expect(values).toEqual({ NOOP_OAUTH_DESK: "access-2" });
      expect(await read()).toEqual({ NOOP_OAUTH_DESK: "access-2" });
      const offline = (async (_url: string) => new Response(null, { status: 503 })) as typeof fetch;
      expect(await sharedSecrets({ ...cfg, server: { token: "key-b" } }, offline)).toEqual({});
      expect(await sharedSecrets({ ...cfg, cloud: { url: "https://other.example" } }, offline)).toEqual({});
      expect(calls).toBe(2);
    } finally { _resetSecretCache(); }
  });
  test("Claude reads keys from a private file, never from argv", async () => {
    const cfg = { mcp_servers: [{ name: "gh", type: "stdio", command: "npx", env: { T: "${SHARED_T}" } }] } as any;
    const r = await mcpLaunch("claude", cfg, { SHARED_T: "secret-value" });
    expect(r.args[0]).toBe("--mcp-config");
    expect(r.args.join(" ")).not.toContain("secret-value");
    if (process.platform !== "win32") expect(statSync(r.file!).mode & 0o077).toBe(0); // Windows has no POSIX modes (ACLs instead)
    expect(JSON.parse(readFileSync(r.file!, "utf8")).mcpServers.gh.env.T).toBe("secret-value");
    require("node:fs").rmSync(r.file!);
    const c = await mcpLaunch("codex", cfg, { SHARED_T: "secret-value" });
    expect(c.args.join(" ")).not.toContain("secret-value");
    expect(c.env.T).toBe("secret-value");
    expect((await mcpLaunch("claude", { mcp_servers: [] } as any, {})).args).toEqual([]);
  });
});
