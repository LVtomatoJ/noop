import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_DEFAULT_MODEL, AGY_FAST_FALLBACK_MODEL, AGY_FAST_MODEL,
  agyInitModel, agyMessages, agyResult, agySettingsJson, agyTextDelta, agyToolStep, agyUserMessage,
} from "../src/agy-output";
import { agyDenied, toAgyDenyRule } from "../src/gates";
import { cliCommand, mcpLaunch, parseResult, runAgent, startModel } from "../src/runner";
import { allowedClis, cliHintPatch, fleetClis } from "../src/core";
import { classify, failoverAccount } from "../src/accounts";
import { resolveRouterChain } from "../src/brain";
import { guestCommand } from "../src/guest";

test("toAgyDenyRule translates Claude Bash gates to agy command rules", () => {
  expect(toAgyDenyRule("Bash(gh pr merge:*)")).toBe("command(gh pr merge)");
  expect(toAgyDenyRule("Bash(gh api repos/:*)")).toBe("command(regex:gh api repos/.*)");
  expect(toAgyDenyRule("Bash(rm -rf /:*)")).toBe("command(regex:rm -rf /.*)");
  expect(toAgyDenyRule("command(kubectl delete)")).toBe("command(kubectl delete)");
  expect(toAgyDenyRule("Write(/etc/*)")).toBeNull();
});

test("agyDenied enforces full gates by default and relaxes only approvable gates under override", () => {
  const cfg = { gates: { extra: ["Bash(kubectl delete:*)", "write_file(/etc)"] } } as any;
  const full = agyDenied(cfg, false);
  expect(full).toContain("command(gh pr merge)");
  expect(full).toContain("command(regex:gh api repos/.*)");
  expect(full).toContain("command(gh repo delete)");
  expect(full).toContain("command(kubectl delete)");
  expect(full).toContain("write_file(/etc)");

  const relaxed = agyDenied(cfg, true);
  expect(relaxed).not.toContain("command(gh pr merge)");
  expect(relaxed).not.toContain("command(regex:gh api repos/.*)");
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

test("runAgent encodes agy stream-json stdin and parses stdout result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-run-"));
  const log = join(dir, "T-9999-1700000000000-agy.log");
  const script = join(dir, "fake-agy.ts");
  writeFileSync(script, `
    const stdin = await Bun.stdin.text();
    const msg = JSON.parse(stdin.trim());
    console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } }));
    console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "echo hi" } } } }));
    console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command" } }));
    const reply = "got: " + msg.message.content.slice(0, 12) + "\\n\\\`\\\`\\\`json\\n{\\"status\\":\\"done\\",\\"summary\\":\\"ok\\"}\\n\\\`\\\`\\\`";
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: reply } }));
  `);
  // Pass --output-format stream-json so runAgent enables agyJson mode on the fake script too
  const cfg = { clis: { agy: { command: [process.execPath, script, "--output-format", "stream-json"] }, timeout_minutes: 1 } } as any;
  const out = await runAgent("agy", "hello world prompt", dir, cfg, log);
  expect(parseResult(out)).toEqual({ status: "done", summary: "ok" });
  expect(out).toContain("got: hello world ");
  expect(readFileSync(log, "utf8")).toContain("gemini-4-neon-high");
});

test("classify and failoverAccount support agy alongside claude and codex", () => {
  expect(classify("ERROR: authentication required")).toBe("auth");
  expect(classify("ERROR: RESOURCE_EXHAUSTED: quota exceeded")).toBe("quota");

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

test("resolveRouterChain makes chat brain configurable across claude and agy", () => {
  const both = () => true;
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

test("guestCommand restricts agy to workspace edits with no shell, network, or MCP", () => {
  const cmd = guestCommand("agy");
  expect(cmd[0]).toBe("agy");
  const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  expect(settings.allowNonWorkspaceAccess).toBe(false);
  expect(settings.permissions.deny).toEqual(["command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]);
});
