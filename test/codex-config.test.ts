import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliCommand } from "../src/runner";

const overrides = (args: string[]) => args.filter((s, i) => args[i - 1] === "-c" && /^(service_tier|model_reasoning_effort)=/.test(s));

test("Codex tasks can opt out of the interactive CLI's Fast tier and set effort independently", () => {
  const cfg = Bun.TOML.parse(`[clis.codex]
model = "gpt-6.2-sol"
service_tier = "default"
reasoning_effort = "high"`);
  const cmd = cliCommand("codex", cfg);
  expect(overrides(cmd)).toEqual(["service_tier=default", 'model_reasoning_effort="high"']);
  expect(cmd[cmd.indexOf("-m") + 1]).toBe("gpt-6.2-sol");
  expect(cmd.at(-1)).toBe("-");
  expect(overrides(cliCommand("codex", { clis: { codex: { service_tier: "fast" } } }))).toEqual(["service_tier=fast"]);
  expect(overrides(cliCommand("codex", { clis: { codex: { reasoning_effort: "medium" } } }))).toEqual(['model_reasoning_effort="medium"']);
});

test("absent or invalid Codex overrides leave CLI defaults and custom commands alone", () => {
  expect(overrides(cliCommand("codex", {}))).toEqual([]);
  expect(overrides(cliCommand("codex", { clis: { codex: { service_tier: true, reasoning_effort: "bad" } } }))).toEqual([]);
  const command = ["my-codex", "-"];
  expect(cliCommand("codex", { clis: { codex: { command, service_tier: "default" } } })).toEqual(command);
});

test.skipIf(process.platform === "win32")("Codex routing and judging honor the tier and keep their existing effort defaults", () => {
  const bin = mkdtempSync(join(tmpdir(), "noop-speed-"));
  try {
    writeFileSync(join(bin, "codex"), `#!${process.execPath}
await Bun.stdin.text();
console.log(JSON.stringify({ args: process.argv.slice(2) }));
`, { mode: 0o700 });
    // Other suites mock the judge. Run both CLI calls with an isolated runner and PATH.
    const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
      import { mkdirSync } from "node:fs";
      import { ROOT, P } from "./src/core";
      import { ask, quickAsk } from "./src/runner";
      mkdirSync(ROOT, { recursive: true });
      const cfg = { clis: { codex: { service_tier: "default" } }, router: { cli: "codex" }, judge: { cli: "codex" } };
      const route = await quickAsk("route", cfg, P("route.log"));
      const judge = await ask("judge", cfg, P("judge.log"));
      console.log(JSON.stringify([route.args, judge.args]));
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, PATH: bin }, timeout: 20_000 });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    const [route, judge] = JSON.parse(proc.stdout.toString());
    expect(overrides(route)).toEqual(["service_tier=default", 'model_reasoning_effort="low"']);
    expect(overrides(judge)).toEqual(["service_tier=default"]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
