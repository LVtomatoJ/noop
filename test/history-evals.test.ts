// Offline regression evals derived from recurring real-world agent failure modes in Noob history:
//   1. Three-implementation API parity (cloud/src/index.ts + src/server.ts + app/demo.ts)
//   2. Cloudflare Free Plan budget invariants (TARGET ceiling, no OFFSET scans, force-push allowlist, read resilience)
//   3. Upstream merge / fork invariants (one agent, no telemetry/upstream URLs, agy support, owner approvals, update chain)
//   4. Product naming guard (Noob vs legacy Noop)
//   5. Skills & rule-guard security boundaries + zero personal-path / secret leaks
//   6. Standalone sync lock isolation & NSH icon pinning contract
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { FREE, TARGET } from "../cloud/src/budget";
import { HISTORY_FILTERS } from "../cloud/src/tools";

const ROOT = resolve(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function walkFiles(dir: string, out: string[] = []): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === ".nsh" || e.name === "dist") continue;
    const rel = join(dir, e.name);
    if (e.isDirectory()) walkFiles(rel, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function extractApiRoutes(files: string[]): Set<string> {
  const routes = new Set<string>();
  for (const rel of files) {
    const src = read(rel);
    for (const m of src.matchAll(/(?:["'`]|(?:GET|POST|PUT|DELETE|PATCH)\s+)(\/api\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)(?:\?|["'`])/g)) {
      routes.add(m[1]!);
    }
  }
  return routes;
}

describe("eval 1: three-implementation API parity (cloud + server + demo)", () => {
  const appSources = walkFiles("app").filter((f) => /\.(?:ts|tsx)$/.test(f) && !f.includes(".test.") && f !== "app/demo.ts" && f !== "app/demo-skills.ts" && f !== "app/testing.ts");
  const cloudSources = walkFiles("cloud/src").filter((f) => f.endsWith(".ts"));
  const appRoutes = extractApiRoutes(appSources);
  const cloudRoutes = extractApiRoutes(cloudSources);
  const serverRoutes = extractApiRoutes(["src/server.ts"]);
  const demoRoutes = extractApiRoutes(["app/demo.ts", "app/demo-skills.ts"]);

  // Worker-only features that intentionally do not exist on a local primary server or offline demo.
  const SERVER_EXEMPT = new Set([
    "/api/auth/start", "/api/auth/verify", "/api/auth/logout",
    "/api/allow-ips",
    "/api/mcp-oauth", "/api/mcp-oauth/start",
    "/api/push/phone", "/api/push/subscribe", "/api/push/test", "/api/push/unsubscribe", "/api/push/vapid",
  ]);
  const DEMO_EXEMPT = new Set([
    "/api/mcp-oauth", "/api/mcp-oauth/start",
  ]);
  const handled = (set: Set<string>, route: string) =>
    set.has(route) || (route.startsWith("/api/skills/") && set.has("/api/skills"));

  test("every /api route called by app/ is implemented in cloud/, src/server.ts and app/demo.ts", () => {
    const missingCloud: string[] = [];
    const missingServer: string[] = [];
    const missingDemo: string[] = [];
    for (const route of [...appRoutes].sort()) {
      // Sub-paths like /api/skills/log are dispatched by cloud/src/skills.ts & app/demo-skills.ts via relative suffix
      if (route.startsWith("/api/skills/")) continue;
      if (!handled(cloudRoutes, route)) missingCloud.push(route);
      if (!SERVER_EXEMPT.has(route) && !handled(serverRoutes, route)) missingServer.push(route);
      if (!DEMO_EXEMPT.has(route) && !handled(demoRoutes, route)) missingDemo.push(route);
    }
    expect(missingCloud).toEqual([]);
    expect(missingServer).toEqual([]);
    expect(missingDemo).toEqual([]);
  });

  test("app/demo.ts GET /api/tasks includes status filter counts matching cloud/src/tools.ts HISTORY_FILTERS", () => {
    const demo = read("app/demo.ts");
    const tasksCase = demo.slice(demo.indexOf('case "GET /api/tasks":'), demo.indexOf('case "GET /api/tasks/get":'));
    expect(tasksCase).toContain("counts");
    for (const key of Object.keys(HISTORY_FILTERS)) {
      expect(tasksCase).toContain(`${key}:`);
    }
  });

  test("app/demo.ts handles secrets/reveal, slack/check, fleet/auth and briefing/feedback", () => {
    const demo = read("app/demo.ts");
    for (const route of ['"POST /api/secrets/reveal"', '"POST /api/slack/check"', '"POST /api/fleet/auth"', '"POST /api/briefing/feedback"']) {
      expect(demo).toContain(route);
    }
  });
});

describe("eval 2: Cloudflare Free Plan budget guardrails", () => {
  test("TARGET stays at most one fifth of FREE on every metric", () => {
    expect(TARGET.requests).toBeLessThanOrEqual(FREE.requests / 5);
    expect(TARGET.rowsRead).toBeLessThanOrEqual(FREE.rowsRead / 5);
    expect(TARGET.rowsWritten).toBeLessThanOrEqual(FREE.rowsWritten / 5);
    expect(TARGET.storageBytes).toBeLessThanOrEqual(FREE.storageBytes / 5);
  });

  test("no OFFSET SQL pagination exists in cloud/src/ outside the legacy /api/host/export copier fallback", () => {
    const bad: string[] = [];
    for (const rel of walkFiles("cloud/src").filter((f) => f.endsWith(".ts"))) {
      for (const [i, line] of read(rel).split("\n").entries()) {
        if (!/\bOFFSET\b/.test(line)) continue;
        // Only the explicit legacy ?offset= fallback on /api/host/export is allowed.
        if (rel === "cloud/src/index.ts" && line.includes('url.searchParams.get("offset")')) continue;
        bad.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    }
    expect(bad).toEqual([]);
  });

  test("forced sync pushes stay restricted to shutdown, owner-visible update steps and owner auth pin", () => {
    const allowed = new Set(["src/cli.ts", "src/server.ts"]);
    const sites: string[] = [];
    for (const rel of walkFiles("src").filter((f) => f.endsWith(".ts"))) {
      for (const [i, line] of read(rel).split("\n").entries()) {
        if (/(?:_?commitPush|pull)\([^)]*force:\s*true/.test(line)) {
          if (!allowed.has(rel)) sites.push(`${rel}:${i + 1}`);
          else sites.push(`${rel}:${i + 1}`);
        }
      }
    }
    // Exactly the three documented sites: server.ts fleet auth pin, cli.ts shutdown, cli.ts update step.
    expect(sites.length).toBeLessThanOrEqual(3);
    for (const s of sites) expect(allowed.has(s.split(":")[0]!)).toBe(true);
  });

  test("read-only GET list endpoints keep working even if file_lines cache writes fail", async () => {
    const { localHub } = await import("./hub-local");
    const h = await localHub(":memory:");
    const origExec = h.hub.ctx.storage.sql.exec;
    h.hub.ctx.storage.sql.exec = (q: string, ...b: unknown[]) => {
      if (/\b(?:INSERT|UPDATE|DELETE)\b/i.test(q) && q.includes("file_lines")) throw new Error("writes refused (simulated quota)");
      return origExec(q, ...b);
    };
    for (const path of ["/api/tasks", "/api/channels", "/api/files/list?prefix=memory/"]) {
      const r = await h.owner(path);
      expect(r.status).toBe(200);
    }
  });
});

describe("eval 3: upstream merge and fork invariants (AGENTS.md)", () => {
  test("one agent, no fixed role directories", () => {
    expect(existsSync(join(ROOT, "templates/agents"))).toBe(false);
    expect(existsSync(join(ROOT, "presets/agents"))).toBe(false);
  });

  test("zero upstream telemetry (nsmetry) or upstream host (allsum.io) references in code and workflows", () => {
    const roots = ["app", "src", "cloud/src", "scripts", "skills", "docs", ".github"];
    const leaks: string[] = [];
    for (const dir of roots) {
      for (const rel of walkFiles(dir)) {
        if (!/\.(?:ts|tsx|js|sh|py|json|toml|yml|yaml|md|ps1)$/.test(rel)) continue;
        const text = read(rel);
        if (/nsmetry/i.test(text)) leaks.push(`${rel}: nsmetry`);
        if (text.includes("allsum.io")) leaks.push(`${rel}: allsum.io`);
      }
    }
    for (const top of ["nsh.json", "package.json", "install.sh", "install.ps1", "install-client.sh", "install-client.ps1"]) {
      if (!existsSync(join(ROOT, top))) continue;
      const text = read(top);
      if (/nsmetry/i.test(text)) leaks.push(`${top}: nsmetry`);
      if (text.includes("allsum.io")) leaks.push(`${top}: allsum.io`);
    }
    expect(leaks).toEqual([]);
  });

  test("Antigravity (agy), owner-held approvals, logo assets and direct update/TestFlight chain survive", () => {
    expect(existsSync(join(ROOT, "src/agy-output.ts"))).toBe(true);
    expect(read("src/server.ts")).toContain('"agy"');
    expect(read("app/parts.tsx")).toContain("export function RunnerPick");
    expect(read("app/hub.ts")).toContain('agy: "Antigravity"');
    expect(read("app/settings/accounts.tsx")).toContain('"agy"');
    expect(walkFiles("src").some((f) => f.endsWith(".ts") && read(f).includes("owner_approval_required"))).toBe(true);
    expect(JSON.parse(read("nsh.json")).updater.url).toBe("https://noop.lvtomatoj.stream/api/updates/direct/latest.json");
    expect(read("src/webclient.ts")).toContain("LVtomatoJ/noob");
    expect(read("install-client.sh")).toContain("LVtomatoJ/noob");
    expect(read("install-client.ps1")).toContain("LVtomatoJ/noob");
    const relYml = read(".github/workflows/release.yml");
    expect(relYml).toContain("macos-15-intel");
    expect(relYml).toContain("testflight");
    expect(relYml).toContain("IOS_SDK_MIN");
    expect(existsSync(join(ROOT, "app/tray.svg"))).toBe(true);
    expect(readdirSync(join(ROOT, "app/logo")).length).toBeGreaterThan(0);
  });
});

describe("eval 4: product naming (Noob vs legacy Noop)", () => {
  // Exact files allowed to mention capitalized "Noop" solely for legacy install compatibility.
  const LEGACY_NOOP_FILES = new Set([
    "app/build-web.sh",
    "src/env.ts",
    "src/guest.ts",
    "src/slack.ts",
    "src/sync.ts",
  ]);

  test("no new user-facing Noop branding slips into app/, src/ or cloud/src/", () => {
    const unexpected: string[] = [];
    for (const dir of ["app", "src", "cloud/src"]) {
      for (const rel of walkFiles(dir)) {
        if (rel.includes(".test.") || !/\.(?:ts|tsx|js|sh)$/.test(rel)) continue;
        if (LEGACY_NOOP_FILES.has(rel)) continue;
        for (const [i, line] of read(rel).split("\n").entries()) {
          if (/\bNoop\b/.test(line)) unexpected.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
        }
      }
    }
    expect(unexpected).toEqual([]);
  });
});

describe("eval 5: security boundaries, acceptRule and zero private data leaks", () => {
  test("gates and decisions never import or read skills", () => {
    for (const rel of ["src/gates.ts", "src/decisions.ts"]) {
      const text = read(rel);
      expect(text).not.toMatch(/from\s+["']\.\/skills["']/);
      expect(text).not.toMatch(/import\(["']\.\/skills["']\)/);
    }
  });

  test("owner writes to settings.json in src/server.ts call acceptRule", () => {
    const lines = read("src/server.ts").split("\n");
    const missing: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (/writeFileSync\([^)]*settings\.json/.test(lines[i]!)) {
        const window = lines.slice(i, i + 4).join("\n");
        if (!window.includes('acceptRule("settings.json")')) missing.push(i + 1);
      }
    }
    expect(missing).toEqual([]);
  });

  test("every shipped skill has valid frontmatter and zero private paths or secrets leak into tracked files", () => {
    const skillDirs = readdirSync(join(ROOT, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(skillDirs.length).toBeGreaterThanOrEqual(10);
    for (const name of skillDirs) {
      const md = read(`skills/${name}/SKILL.md`);
      expect(md.startsWith("---\n")).toBe(true);
      expect(md).toContain(`name: ${name}\n`);
      expect(md).toMatch(/\ndescription:\s+\S+/);
    }

    const ALLOWED_PATH_EXAMPLES = new Set(["app/hub.ts", "src/supervisor.ts"]);
    const SECRET_RE = /(?:sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|xox[pba]-[0-9]{8,}-[a-zA-Z0-9-]+|xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-zA-Z0-9]+|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
    const PERSONAL_PATH_RE = /\/(?:home|Users)\/[a-zA-Z0-9._-]+\//;
    const leaks: string[] = [];
    for (const dir of ["skills", "docs", "scripts", "src", "cloud/src", "app"]) {
      for (const rel of walkFiles(dir)) {
        if (rel.includes(".test.") || !/\.(?:ts|tsx|js|sh|py|md|json|toml)$/.test(rel)) continue;
        const text = read(rel);
        if (SECRET_RE.test(text)) leaks.push(`${rel}: secret pattern`);
        if (!ALLOWED_PATH_EXAMPLES.has(rel) && PERSONAL_PATH_RE.test(text)) leaks.push(`${rel}: personal home path`);
      }
    }
    expect(leaks).toEqual([]);
  });
});

describe("eval 6: sync lock isolation and NSH pinning contract", () => {
  test("scripts/pin-nsh-core.sh is executable and matches icon packages in nsh.lock", () => {
    const pin = join(ROOT, "scripts/pin-nsh-core.sh");
    expect(existsSync(pin)).toBe(true);
    if (process.platform !== "win32") expect(statSync(pin).mode & 0o111).toBeGreaterThan(0);
    const lock = read("nsh.lock");
    expect(lock).toMatch(/"dir":\s*"nsh-icon[^"]*"/);
  });

  test("standalone sync.commitPush on policies/ never clobbers setSyncData or leaks sync.lock", () => {
    const script = `
      import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import * as sync from "./src/sync";
      const W = mkdtempSync(join(tmpdir(), "noob-sync-lock-eval-"));
      try {
        const d = join(W, "a", "data");
        mkdirSync(join(d, "policies"), { recursive: true });
        const t = await sync.fakeTransport(":memory:", "a");
        sync.setSyncData(d); sync.setTransport(t);
        writeFileSync(join(d, "policies", "autonomy.md"), "# rule\\n");
        if (!(await sync.commitPush("a: policy"))) throw new Error("first commit failed");
        if (existsSync(join(W, "a", "sync.lock"))) throw new Error("sync.lock leaked after policy commit");
        writeFileSync(join(d, "policies", "autonomy.md"), "# rule 2\\n");
        if (!(await sync.commitPush("a: policy 2"))) throw new Error("second commit failed");
      } finally { rmSync(W, { recursive: true, force: true }); }
    `;
    const r = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", script], { cwd: ROOT, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  });
});
