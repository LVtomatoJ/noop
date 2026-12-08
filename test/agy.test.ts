import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyError, agyInitModel, agyMessages, agyResult, agySettingsJson, agyTextDelta, agyToolStep, agyUserMessage,
} from "../src/agy-output";
import { agyDenied, toAgyDenyRule } from "../src/gates";
import { cliCommand, runAgent } from "../src/runner";
import { accountEnv, classify } from "../src/accounts";
import { AGENT_CLIS, HOME_DIR, P, cliName } from "../src/core";

const RESULT_OK = '{"event":"result","result":{"conversation_id":"c1","status":"SUCCESS","response":"done ```json\\n{\\"status\\":\\"done\\"}\\n```","error":"","finished_reason":"stop"}}';
const RESULT_REGION = '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.","finished_reason":"error"}}';

test("toAgyDenyRule and agyDenied enforce hard gates and relax approvable gates on override", () => {
  expect(toAgyDenyRule("Bash(gh pr merge:*)")).toBe("command(gh pr merge)");
  expect(toAgyDenyRule("Bash(gh api repos/:*)")).toBe("command(regex:gh api repos/.*)");
  expect(toAgyDenyRule("Bash(rm -rf /:*)")).toBe("command(regex:rm -rf /.*)");
  expect(toAgyDenyRule("Bash(git push * main)")).toBe("command(regex:git push .* main)");
  expect(toAgyDenyRule("Bash(git push * main *)")).toBe("command(regex:git push .* main)");
  expect(toAgyDenyRule("Bash(git push * +main)")).toBe("command(regex:git push .* \\+main)");
  expect(toAgyDenyRule("command(kubectl delete)")).toBe("command(kubectl delete)");
  expect(toAgyDenyRule("Write(/etc/*)")).toBeNull();

  const cfg = { gates: { extra: ["Bash(kubectl delete:*)"] } } as any;
  const full = agyDenied(cfg, false);
  expect(full).toContain("command(gh pr merge)");
  expect(full).toContain("command(regex:git push .* main)");
  expect(full).toContain("command(gh repo delete)");
  expect(full).toContain("command(kubectl delete)");

  const relaxed = agyDenied(cfg, true);
  expect(relaxed).not.toContain("command(gh pr merge)");
  expect(relaxed).not.toContain("command(regex:git push .* main)");
  expect(relaxed).toContain("command(gh repo delete)");
  expect(relaxed).toContain("command(pkill)");
  expect(relaxed).toContain("command(kubectl delete)");
});

test("agy stream-json: parses init, tool steps, text deltas, result, and failures", () => {
  expect(JSON.parse(agyUserMessage("hello"))).toEqual({ event: "user", message: { content: "hello" } });
  expect(agyInitModel({ event: "init", init: { model: "gemini-4-neon-high" } })).toBe("gemini-4-neon-high");
  expect(agyToolStep({
    event: "step_update",
    step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "bun test" } } },
  })).toEqual({ id: "2", state: "ACTIVE", name: "run_command", input: { CommandLine: "bun test" }, isSubagent: false });
  expect(agyToolStep({
    event: "step_update",
    step_update: { step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "invoke_subagent", subagent_info: { subagents: [] } },
  })?.isSubagent).toBe(true);
  expect(agyTextDelta({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "hi" } })).toBe("hi");

  expect(agyResult(JSON.parse(RESULT_OK))).toContain('"status":"done"');
  expect(agyError(JSON.parse(RESULT_OK))).toBeUndefined();
  expect(agyResult({ event: "step" })).toBeUndefined();
  expect(agyError(JSON.parse(RESULT_REGION))).toContain("not eligible for Antigravity");
  expect(agyMessages(`{"event":"step"}\n${RESULT_REGION}\nnoise`)).toStartWith("ERROR: Eligibility");
  expect(JSON.parse(agySettingsJson(["command(gh pr merge)"])).permissions.deny).toEqual(["command(gh pr merge)"]);
});

test("agy failures: a region refusal is a network block, a missing sign-in is auth, a quota is quota", () => {
  expect(classify(agyMessages(RESULT_REGION))).toBeNull();
  expect(classify("Error: No valid authentication found (none). Starting login...")).toBe("auth");
  expect(classify("AGY_ACCOUNT=\"work\" matches no signed-in account")).toBe("auth");
  expect(classify("ERROR: quota exhausted, try again in 2h")).toBe("quota");
});

test("agy command: stream-json stdin/stdout, session-only --settings with hard gates, model from config", () => {
  const cmd = cliCommand("agy", { clis: { agy: { model: "gemini-x" } } } as any);
  expect(cmd.slice(0, 6)).toEqual(["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"]);
  expect(cmd).not.toContain("--dangerously-skip-permissions");
  expect(cmd).toContain("--add-dir");
  expect(cmd[cmd.indexOf("--model") + 1]).toBe("gemini-x");
  expect(cmd.some((c) => c.startsWith("-p"))).toBe(false);

  const settings = JSON.parse(cmd[cmd.indexOf("--settings") + 1]!);
  expect(settings.toolPermission).toBe("always-proceed");
  expect(settings.allowNonWorkspaceAccess).toBe(true);
  expect(settings.artifactReviewPolicy).toBe("always-proceed");
  expect(settings.permissions.deny).toContain("command(gh pr merge)");
  expect(settings.permissions.deny).toContain("command(regex:git push .* main)");

  const overrideCmd = cliCommand("agy", {} as any, true);
  const overrideSettings = JSON.parse(overrideCmd[overrideCmd.indexOf("--settings") + 1]!);
  expect(overrideSettings.permissions.deny).not.toContain("command(gh pr merge)");
  expect(overrideSettings.permissions.deny).toContain("command(gh repo delete)");
});

test("agy accounts: a named account picks agy's signed-in account by name", () => {
  expect(accountEnv({ cli: "agy", name: "work", dir: "/nonexistent" })).toEqual({ AGY_ACCOUNT: "work" });
  expect(accountEnv({ cli: "agy", name: "default", dir: "", default: true })).toEqual({});
  expect(AGENT_CLIS).toContain("agy");
  expect(cliName("agy")).toBe("Antigravity");
});

test.skipIf(process.platform === "win32")("runAgent streams a 200 KB prompt over agy stream-json stdin with no temp files", async () => {
  const bin = mkdtempSync(join(tmpdir(), "noop-agy-"));
  // a fake agy: reads the NDJSON user message from stdin, checks the full prompt arrived, prints init + step_update + result
  writeFileSync(join(bin, "agy"), `#!/usr/bin/env bun
const line = (await Bun.stdin.text()).trim();
const msg = JSON.parse(line);
const content = msg?.event === "user" && typeof msg?.message?.content === "string" ? msg.message.content : "";
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { parameters: { CommandLine: "bun test" } } } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command" } }));
const r = content.endsWith("END-OF-PROMPT") ? "ok " + content.length : "missing";
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: r, error: "" } }));
`);
  chmodSync(join(bin, "agy"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const prompt = "x".repeat(200_000) + " END-OF-PROMPT"; // past Linux's 128 KB single-argument limit
    const out = await runAgent("agy", prompt, tmpdir(), {} as any, P("logs", "runs", "T-9999-1234567890-agy.log"));
    expect(out.trim()).toBe(`ok ${prompt.length}`);
    const run = join(HOME_DIR, "run");
    expect(existsSync(run) ? readdirSync(run).filter((f) => f.startsWith("agy-prompt-")) : []).toEqual([]); // never created
  } finally { process.env.PATH = path; }
});
