import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_DEFAULT_MODEL, AGY_FAST_FALLBACK_MODEL, AGY_FAST_MODEL,
  agyError, agyInitModel, agyMessages, agyResult, agySettingsJson, agyTextDelta, agyToolStep, agyUserMessage,
} from "../src/agy-output";
import { agyDenied, toAgyDenyRule } from "../src/gates";
import { cliCommand, mcpLaunch, parseResult, runAgent, startModel } from "../src/runner";
import { AGENT_CLIS, HOME_DIR, allowedClis, cliHintPatch, cliName, fleetClis } from "../src/core";
import { accountEnv, classify, failoverAccount, networkBlocked } from "../src/accounts";
import { resolveRouterChain } from "../src/brain";
import { guestCommand } from "../src/guest";

const RESULT_OK = '{"event":"result","result":{"conversation_id":"c1","status":"OK","response":"done ```json\\n{\\"status\\":\\"done\\"}\\n```","error":"","finished_reason":"stop"}}';
const RESULT_REGION = '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.","finished_reason":"error"}}';

test("toAgyDenyRule translates Claude Bash gates (including wildcards) to agy command rules", () => {
  expect(toAgyDenyRule("Bash(gh pr merge:*)")).toBe("command(gh pr merge)");
  expect(toAgyDenyRule("Bash(gh api repos/:*)")).toBe("command(regex:gh api repos/.*)");
  expect(toAgyDenyRule("Bash(rm -rf /:*)")).toBe("command(regex:rm -rf /.*)");
  expect(toAgyDenyRule("Bash(git push * main)")).toBe("command(regex:git push .* main)");
  expect(toAgyDenyRule("Bash(git push * main *)")).toBe("command(regex:git push .* main)");
  expect(toAgyDenyRule("Bash(git push * +main)")).toBe("command(regex:git push .* \\+main)");
  expect(toAgyDenyRule("Bash(git push *:refs/heads/main)")).toBe("command(regex:git push .*:refs/heads/main)");
  expect(toAgyDenyRule("command(kubectl delete)")).toBe("command(kubectl delete)");
  expect(toAgyDenyRule("Write(/etc/*)")).toBeNull();
});

test("agyDenied enforces full gates by default and relaxes only approvable gates under override", () => {
  const cfg = { gates: { extra: ["Bash(kubectl delete:*)", "write_file(/etc)"] } } as any;
  const full = agyDenied(cfg, false);
  expect(full).toContain("command(gh pr merge)");
  expect(full).toContain("command(regex:gh api repos/.*)");
  expect(full).toContain("command(regex:git push .* main)");
  expect(full).toContain("command(gh repo delete)");
  expect(full).toContain("command(kubectl delete)");
  expect(full).toContain("write_file(/etc)");

  const relaxed = agyDenied(cfg, true);
  expect(relaxed).not.toContain("command(gh pr merge)");
  expect(relaxed).not.toContain("command(regex:gh api repos/.*)");
  expect(relaxed).not.toContain("command(regex:git push .* main)");
  expect(relaxed).toContain("command(gh repo delete)");
  expect(relaxed).toContain("command(pkill)");
  expect(relaxed).toContain("command(kubectl delete)");
  expect(relaxed).toContain("write_file(/etc)");
});

test("cliCommand builds official agy stream-json command with session-only settings", () => {
  const cmd = cliCommand("agy", {} as any);
  expect(cmd[0]).toBe("agy");
  expect(cmd).toContain("--input-format");
  expect(cmd).toContain("--output-format");
  expect(cmd).toContain("stream-json");
  expect(cmd).toContain("--disable-slash-commands");
  expect(cmd).not.toContain("--dangerously-skip-permissions");
  expect(cmd.some((c) => c.startsWith("-p"))).toBe(false);
  expect(startModel("agy", cmd)).toBe(AGY_DEFAULT_MODEL);

  const si = cmd.indexOf("--settings");
  expect(si).toBeGreaterThan(0);
  const settings = JSON.parse(cmd[si + 1]!);
  expect(settings.toolPermission).toBe("always-proceed");
  expect(settings.allowNonWorkspaceAccess).toBe(true);
  expect(settings.artifactReviewPolicy).toBe("always-proceed");
  expect(settings.permissions.deny).toContain("command(gh pr merge)");
  expect(settings.modelProvider).toBeUndefined();

  const custom = cliCommand("agy", { clis: { agy: { model: "gemini-4-neon-xhigh", effort: "high", mode: "auto", sandbox: true } } } as any, true, [], { NOOP_AGY_AUTH: "api" });
  expect(startModel("agy", custom)).toBe("gemini-4-neon-xhigh");
  expect(custom).toContain("--effort");
  expect(custom).toContain("high");
  expect(custom).toContain("--mode");
  expect(custom).toContain("auto");
  expect(custom).toContain("--sandbox");
  const customSettings = JSON.parse(custom[custom.indexOf("--settings") + 1]!);
  expect(customSettings.modelProvider).toBe("gemini");
  expect(customSettings.permissions.deny).not.toContain("command(gh pr merge)");
});

test("mcpLaunch never passes --mcp-config to agy", async () => {
  const cfg = { mcp_servers: [{ name: "demo", type: "stdio", command: "echo", args: ["ok"], enabled: true }] } as any;
  expect(await mcpLaunch("agy", cfg, {})).toEqual({ args: [], env: {} });
});

test("agy stream-json helpers parse init, tool, subagent, delta, and result events", () => {
  expect(JSON.parse(agyUserMessage("hello"))).toEqual({ event: "user", message: { content: "hello" } });
  expect(agyInitModel({ event: "init", init: { model: "gemini-4-neon-high" } })).toBe("gemini-4-neon-high");

  const tool = agyToolStep({
    event: "step_update",
    step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "bun test" } } },
  });
  expect(tool).toEqual({ id: "2", state: "ACTIVE", name: "run_command", input: { CommandLine: "bun test" }, isSubagent: false });

  const sub = agyToolStep({
    event: "step_update",
    step_update: { step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "invoke_subagent", subagent_info: { subagents: [] } },
  });
  expect(sub?.isSubagent).toBe(true);

  expect(agyTextDelta({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hi" } })).toBe("hi");
  expect(agyResult({ event: "result", result: { status: "SUCCESS", response: "ok" } })).toEqual({ ok: true, status: "SUCCESS", response: "ok", error: undefined });
  expect(agyResult(JSON.parse(RESULT_OK))?.ok).toBe(true);
  expect(agyError(JSON.parse(RESULT_OK))).toBeUndefined();
  expect(agyResult({ event: "step" })).toBeUndefined();
  expect(agyError(JSON.parse(RESULT_REGION))).toContain("not eligible for Antigravity");
  expect(agyMessages(`{"event":"step"}\n${RESULT_REGION}\nnoise`)).toStartWith("ERROR: Eligibility");

  const raw = [
    JSON.stringify({ event: "init", init: { model: "gemini-4-carbon-low" } }),
    JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "part" } }),
    JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "authentication required" } }),
  ].join("\n");
  expect(agyMessages(raw)).toContain("ERROR: authentication required");

  const ro = JSON.parse(agySettingsJson([], { readOnly: true }));
  expect(ro.permissions.deny).toContain("command(*)");
  expect(ro.permissions.deny).toContain("write_file(*)");
});

test("runAgent streams large prompts over agy stream-json stdin with no temp files and parses stdout result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-run-"));
  const log = join(dir, "T-9999-1700000000000-agy.log");
  const script = join(dir, "fake-agy.ts");
  writeFileSync(script, `
    const stdin = await Bun.stdin.text();
    const msg = JSON.parse(stdin.trim());
    console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } }));
    console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "echo hi" } } } }));
    console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command" } }));
    const content = msg.message.content;
    const reply = "len:" + content.length + " tail:" + content.slice(-13) + "\\n\\\`\\\`\\\`json\\n{\\"status\\":\\"done\\",\\"summary\\":\\"ok\\"}\\n\\\`\\\`\\\`";
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: reply } }));
  `);
  // Pass --output-format stream-json so runAgent enables agyJson mode on the fake script too
  const cfg = { clis: { agy: { command: [process.execPath, script, "--output-format", "stream-json"] }, timeout_minutes: 1 } } as any;
  const prompt = "x".repeat(200_000) + " END-OF-PROMPT"; // past Linux's 128 KB single-argument limit
  const out = await runAgent("agy", prompt, dir, cfg, log);
  expect(parseResult(out)).toEqual({ status: "done", summary: "ok" });
  expect(out).toContain(`len:${prompt.length} tail:END-OF-PROMPT`);
  expect(readFileSync(log, "utf8")).toContain("gemini-4-neon-high");
  const run = join(HOME_DIR, "run");
  expect(existsSync(run) ? readdirSync(run).filter((f) => f.startsWith("agy-prompt-")) : []).toEqual([]);
});

test("agy failures, accounts and failover support region block, auth, quota, and named accounts", () => {
  expect(classify(agyMessages(RESULT_REGION))).toBeNull();
  expect(networkBlocked(agyMessages(RESULT_REGION))).toBe(true);
  expect(classify("ERROR: authentication required")).toBe("auth");
  expect(classify("Error: No valid authentication found (none). Starting login...")).toBe("auth");
  expect(classify('AGY_ACCOUNT="work" matches no signed-in account')).toBe("auth");
  expect(classify("ERROR: RESOURCE_EXHAUSTED: quota exceeded")).toBe("quota");
  expect(classify("ERROR: quota exhausted, try again in 2h")).toBe("quota");

  expect(accountEnv({ cli: "agy", name: "work", dir: "/nonexistent" })).toEqual({ AGY_ACCOUNT: "work" });
  expect(accountEnv({ cli: "agy", name: "default", dir: "", default: true })).toEqual({});
  expect(AGENT_CLIS).toContain("agy");
  expect(cliName("agy")).toBe("Antigravity");

  const solo = { accounts: [{ cli: "claude", name: "zz-agy-test-a" }, { cli: "codex", name: "zz-agy-test-c" }, { cli: "agy", name: "zz-agy-test-b" }] } as any;
  const failedClaude = { cli: "claude", name: "zz-agy-test-a", dir: "" };
  expect(failoverAccount(solo, failedClaude, ["claude"], (c) => c === "claude" || c === "agy")?.cli).toBe("agy");
  expect(failoverAccount({ ...solo, clis: { preference: ["agy", "claude", "codex"] } } as any, failedClaude, ["claude"], () => true)?.cli).toBe("agy");
  expect(failoverAccount(solo, { cli: "agy", name: "zz-agy-test-b", dir: "" }, ["agy"], () => true)?.cli).toBe("claude");
});

test("core CLI policy and fleetClis recognize agy and preference", () => {
  expect(fleetClis([["cli:agy", "cli:gh"]])).toEqual(["agy"]);
  expect(allowedClis({ agent: "lead", cli: "auto", cli_hint: "agy" }, {} as any)).toEqual(["agy"]);
  expect(allowedClis({ agent: "lead", cli: "auto" }, { clis: { preference: ["agy", "claude"] } } as any)).toEqual(["agy", "claude"]);
  expect(cliHintPatch({ agent: "lead", cli: "auto" }, undefined, "agy", ["claude", "agy"])).toEqual({ cli_hint: "agy" });
  expect(cliHintPatch({ agent: "lead", cli: "auto" }, undefined, "agy", ["claude"])).toEqual({});
});

test("resolveRouterChain preserves Claude and Agy routing without Codex", () => {
  const both = (cli: string) => cli !== "codex";
  const onlyClaude = (c: string) => c === "claude";

  // Default: claude primary + sonnet + agy safety net when installed
  expect(resolveRouterChain({} as any, both)).toEqual([
    { cli: "claude", model: "claude-haiku-5-5" },
    { cli: "claude", model: "claude-sonnet-5-5" },
    { cli: "agy", model: AGY_FAST_MODEL },
  ]);
  expect(resolveRouterChain({} as any, onlyClaude)).toEqual([
    { cli: "claude", model: "claude-haiku-5-5" },
    { cli: "claude", model: "claude-sonnet-5-5" },
  ]);

  // Opt-in agy primary
  expect(resolveRouterChain({ router: { cli: "agy" } } as any, both)).toEqual([
    { cli: "agy", model: AGY_FAST_MODEL },
    { cli: "agy", model: AGY_FAST_FALLBACK_MODEL },
    { cli: "claude", model: "claude-haiku-5-5" },
  ]);

  // Explicit cross-CLI fallback entries (string, cli:model, cli, object)
  expect(resolveRouterChain({
    router: {
      cli: "agy",
      model: "gemini-4-neon-low",
      fallback: ["agy:gemini-4-carbon-low", { cli: "claude", model: "claude-sonnet-5-5" }, "claude"],
    },
  } as any, both)).toEqual([
    { cli: "agy", model: "gemini-4-neon-low" },
    { cli: "agy", model: "gemini-4-carbon-low" },
    { cli: "claude", model: "claude-sonnet-5-5" },
    { cli: "claude", model: "claude-haiku-5-5" },
  ]);

  // Explicit empty fallback disables fallback
  expect(resolveRouterChain({ router: { cli: "agy", fallback: [] } } as any, both)).toEqual([
    { cli: "agy", model: AGY_FAST_MODEL },
  ]);
});

test("resolveRouterChain adds Codex by default and honors explicit chat routing", () => {
  const all = () => true;
  const codex = { cli: "codex", model: "gpt-6-luna" } as const;
  expect(resolveRouterChain({}, all).at(-1)).toEqual(codex);
  expect(resolveRouterChain({}, (cli) => cli === "codex")).toEqual([codex]);
  expect(resolveRouterChain({ router: { cli: "codex" } }, all)[0]).toEqual(codex);
  expect(resolveRouterChain({ router: { fallback: ["codex:gpt-6.2-sol", { cli: "codex" }] } }, all).slice(1)).toEqual([
    { cli: "codex", model: "gpt-6.2-sol" }, codex,
  ]);
  expect(resolveRouterChain({ router: { fallback: [] } }, all)).toEqual([{ cli: "claude", model: "claude-haiku-5-5" }]);
});

test("guestCommand restricts agy to workspace edits with no shell, network, or MCP", () => {
  const cmd = guestCommand("agy");
  expect(cmd[0]).toBe("agy");
  const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  expect(settings.allowNonWorkspaceAccess).toBe(false);
  expect(settings.permissions.deny).toEqual(["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]);
});
