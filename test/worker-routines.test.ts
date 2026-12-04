import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("worker tick runs scheduler='each' routines without running primary routines or idle menus", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    mkdirSync(core.P("journal"), { recursive: true });
    mkdirSync(core.P("tasks", "inbox"), { recursive: true });
    mkdirSync(core.P("logs"), { recursive: true });
    // Idle long enough that maybeProposeNext would fire if allowed on a worker.
    writeFileSync(core.P("logs", "routine-state.json"), JSON.stringify({ idle_since: new Date(Date.now() - 60 * 60_000).toISOString() }));
    mock.module("./src/core", () => ({
      ...core,
      hostName: () => "dev-worker",
      heartbeat: () => {},
      pickTask: () => null,
    }));
    mock.module("./src/accounts", () => ({
      ...accounts,
      pickAccount: () => null,
      pendingLoginIds: () => new Set(),
      retryLogins: async () => {},
    }));
    mock.module("./src/resources", () => ({
      ...resources,
      sample: () => ({ cores: 8, load1: 0.5, loadRatio: 0.06, cpuBusyPct: 10, memFreePct: 60, diskFreeGB: 100, diskFreePct: 50 }),
      ensureDisk: async () => {},
    }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
    const { tick } = await import("./src/cli");
    const cfg = {
      fleet: { primary: "coord-primary" },
      idle: { enabled: true, after_minutes: 1 },
      routine: [
        { name: "local-audit", every: "15m", scheduler: "each", agent: "ops-watcher", readonly: true, prompt: "check local" },
        { name: "primary-only", every: "15m", agent: "reporter", readonly: true, prompt: "primary report" },
      ],
    };
    await tick(cfg, false);
    const files = readdirSync(core.P("tasks", "inbox")).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 1, "expected only the scheduler=each routine task on worker, got: " + files.join(", "));
    const doc = core.readDoc(core.P("tasks", "inbox", files[0]));
    assert.equal(doc.meta.source, "routine:local-audit");
    assert.equal(doc.meta.host, "dev-worker");
  `], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 30_000);

test("coordinator-only host (max_parallel=0) skips self-pinned each routines, claiming, and stall notes", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { mkdirSync, readdirSync, readFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    const runner = { ...await import("./src/runner") };
    mkdirSync(core.P("journal"), { recursive: true });
    mkdirSync(core.P("tasks", "inbox"), { recursive: true });
    let claimed = 0;
    mock.module("./src/core", () => ({
      ...core,
      hostName: () => "coord-primary",
      heartbeat: () => {},
      claim: async () => { claimed++; return null; },
    }));
    mock.module("./src/accounts", () => ({
      ...accounts,
      pickAccount: () => ({ cli: "claude", name: "default", dir: "" }),
      pendingLoginIds: () => new Set(),
      retryLogins: async () => {},
    }));
    mock.module("./src/resources", () => ({
      ...resources,
      sample: () => ({ cores: 2, load1: 1.9, loadRatio: 0.95, cpuBusyPct: 95, memFreePct: 70, diskFreeGB: 20, diskFreePct: 50 }),
      ensureDisk: async () => {},
    }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
    mock.module("./src/runner", () => ({ ...runner, quickAsk: async () => null }));
    const { tick } = await import("./src/cli");
    const cfg = {
      fleet: { primary: "coord-primary" },
      host: { max_parallel: 0 },
      idle: { enabled: false },
      routine: [
        { name: "local-audit", every: "15m", scheduler: "each", agent: "ops-watcher", readonly: true, prompt: "check local" },
        { name: "fleet-report", every: "15m", agent: "reporter", readonly: true, prompt: "primary report" },
      ],
    };
    await tick(cfg, false);
    const files = readdirSync(core.P("tasks", "inbox")).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 1, "expected only the primary routine, got: " + files.join(", "));
    const doc = core.readDoc(core.P("tasks", "inbox", files[0]));
    assert.equal(doc.meta.source, "routine:fleet-report");
    assert.equal(claimed, 0, "max_parallel=0 host must never claim tasks");
    const journalText = readdirSync(core.P("journal")).map((f) => readFileSync(core.P("journal", f), "utf8")).join("\\n");
    assert.doesNotMatch(journalText, /none started|一个都没启动/);
  `], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 30_000);
