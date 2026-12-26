// The product was called Noop: what an older install left behind must keep working under the new name.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bothNames } from "../src/env";
import { serviceName } from "../src/setup";
import { isOurs } from "../src/slack";

test("either spelling of a variable fills the other, and never overwrites it", () => {
  expect(bothNames({ NOOP_TASK: "T-1", NOOB_MODEL: "m", PATH: "/bin" })).toEqual({ NOOP_TASK: "T-1", NOOB_TASK: "T-1", NOOB_MODEL: "m", NOOP_MODEL: "m", PATH: "/bin" });
  expect(bothNames({ NOOP_HOME: "/old", NOOB_HOME: "/new" })).toEqual({ NOOP_HOME: "/old", NOOB_HOME: "/new" });
});

test("noob decide without a card id prints usage", () => {
  const r = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "decide"], {
    env: { ...process.env, NOOB_TASK: undefined, NOOP_TASK: undefined, HUB_SYNC: "local" },
  });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain("usage: noob decide");
});

// shell scripts: Windows starts the .cmd beside them
test.skipIf(process.platform === "win32")("a run cannot answer the owner's cards by using the old command or the old variable", () => {
  for (const cmd of ["noob", "noop", "hub"]) for (const task of ["NOOB_TASK", "NOOP_TASK"]) {
    const env: Record<string, string | undefined> = { ...process.env, NOOB_TASK: undefined, NOOP_TASK: undefined, [task]: "T-1" };
    const r = Bun.spawnSync([resolve(import.meta.dir, "../bin", cmd), "decide", "D-1", "A"], { env, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("for the owner");
  }
});

test("both commands are on the PATH of everything started from here", () => {
  for (const cmd of ["noob", "noop"]) expect(Bun.which(cmd, { PATH: process.env.PATH! })).toBeTruthy();
});

test("an install made under an earlier name keeps its one service; a new one is noob", () => {
  const home = mkdtempSync(join(tmpdir(), "noob-names-")), units = join(home, ".config/systemd/user");
  expect(serviceName(home, home)).toBe("noob");
  mkdirSync(units, { recursive: true });
  writeFileSync(join(units, "noop.service"), "");
  expect(serviceName(home, home)).toBe("noop");
  writeFileSync(join(units, "agent-hub.service"), "");
  expect(serviceName(home, home)).toBe("agent-hub");
});

test("replies signed under the old name are still ours", () => {
  for (const mark of ["<https://huacnlee.github.io/noop|Noop>", "<https://github.com/LVtomatoJ/noop|Noob>", "<https://github.com/LVtomatoJ/noob|Noob>", "— sent by Noop for the owner"])
    expect(isOurs({} as any, { ts: "1", text: `ok\n\n🤖 ${mark} · AI agent` })).toBe(true);
});

test("a browser that gets notifications finds its login session where the old page left it", async () => {
  for (const f of ["host.js", "web/sw.js"]) expect(await Bun.file(resolve(import.meta.dir, "../app", f)).text()).toContain('const DB = "noop";');
});
