// Regression tests for Cloudflare free-plan quota & performance optimizations across cloud/src/ and src/.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleFiles, handleReadFiles, initFilesSchema, pruneHistory } from "../cloud/src/files";
import { guestApi, guestJoin, guestWho, guestsAdmin, initGuestSchema } from "../cloud/src/guests";
import { Mcp } from "../cloud/src/mcp";
import { handleSkills, initSkillsSchema } from "../cloud/src/skills";
import { statusShape } from "../src/cloud";
import { DATA } from "../src/core";
import { fileHistory, recordLocalHistory, status } from "../src/server";
import { localHub } from "./hub-local";

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

function makeSpySql(db: Database) {
  let queries: string[] = [];
  let blobBytes = 0;
  const conv = (v: unknown) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
  const back = (r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v]));
  const sql = {
    databaseSize: 0,
    exec(q: string, ...b: unknown[]) {
      queries.push(q.trim());
      if (!b.length && q.trim().replace(/;\s*$/, "").includes(";")) {
        db.exec(q);
        return { toArray: () => [] };
      }
      const rows = db.query(q).all(...(b.map(conv) as any[])).map(back);
      for (const r of rows) for (const v of Object.values(r)) if (v instanceof ArrayBuffer) blobBytes += v.byteLength;
      return { toArray: () => rows };
    },
  };
  return {
    sql,
    reset: () => { queries = []; blobBytes = 0; },
    queries: () => queries,
    blobBytes: () => blobBytes,
  };
}

describe("cloud/src/files.ts quota and query optimizations", () => {
  test("commit skips files_meta.rev writes, deduplicates row lookups, and caches daily prune check", async () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initFilesSchema(spy.sql);

    const commit = (changes: any[]) =>
      handleFiles(spy.sql, new Request("http://hub/api/files/commit", { method: "POST", body: JSON.stringify({ msg: "t", changes }) }), new URL("http://hub/api/files/commit"), "h1");

    const r1 = await commit([{ path: "a.md", base_version: 0, content: b64("one") }]);
    expect(r1!.status).toBe(200);
    expect(db.query("SELECT v FROM files_meta WHERE k = 'rev'").get()).toBeNull();

    spy.reset();
    const r2 = await commit([
      { path: "a.md", base_version: 1, content: b64("two") },
      { path: "b.md", base_version: 0, content: b64("bee") },
    ]);
    expect(r2!.status).toBe(200);
    const qs = spy.queries();
    expect(qs.filter((q) => q.includes("files_meta"))).toHaveLength(0);
    // Each path looked up once in applyCas (not twice: conflict check + apply loop)
    expect(qs.filter((q) => q.startsWith("SELECT path, version, deleted, hash FROM files WHERE path = ?"))).toHaveLength(2);
  });

  test("/api/files/changes short-circuits idle polls, preserves replaced-Worker rev, and batches small rows", async () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initFilesSchema(spy.sql);
    const changes = Array.from({ length: 5 }, (_, i) => ({ path: `f/${i}.md`, base_version: 0, content: b64(`file-${i}`) }));
    await handleFiles(spy.sql, new Request("http://hub/api/files/commit", { method: "POST", body: JSON.stringify({ msg: "seed", changes }) }), new URL("http://hub/api/files/commit"), "h1");

    // Idle poll (since === head): 1 query
    spy.reset();
    const idle = await (await handleFiles(spy.sql, new Request("http://hub/api/files/changes?since=5"), new URL("http://hub/api/files/changes?since=5"), "h1"))!.json() as any;
    expect(idle).toEqual({ rev: 5, more: false, files: [] });
    expect(spy.queries()).toHaveLength(1);

    // Replaced Worker (since > head): returns head (< since) so sync.ts triggers rebase
    const behind = await (await handleFiles(spy.sql, new Request("http://hub/api/files/changes?since=99"), new URL("http://hub/api/files/changes?since=99"), "h1"))!.json() as any;
    expect(behind).toEqual({ rev: 5, more: false, files: [] });

    // Batching: 5 tiny files fetched in 1 range query (+1 head query) instead of 5+ LIMIT 1 queries
    spy.reset();
    const page = await (await handleFiles(spy.sql, new Request("http://hub/api/files/changes?since=0"), new URL("http://hub/api/files/changes?since=0"), "h1"))!.json() as any;
    expect(page.files).toHaveLength(5);
    expect(page.more).toBe(false);
    expect(spy.queries().filter((q) => q.includes("WHERE rev > ?"))).toHaveLength(1);
  });

  test("/api/files/history without content=1 loads zero BLOB bytes; empty /api/files/search does zero reads", async () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initFilesSchema(spy.sql);
    const payload = "x".repeat(40_000);
    for (let v = 0; v < 4; v++) {
      await handleFiles(spy.sql, new Request("http://hub/api/files/commit", { method: "POST", body: JSON.stringify({ msg: `v${v + 1}`, changes: [{ path: "memory/doc.md", base_version: v, content: b64(payload) }] }) }), new URL("http://hub/api/files/commit"), "h1");
    }

    spy.reset();
    const res = await (await handleFiles(spy.sql, new Request("http://hub/api/files/history?path=memory/doc.md"), new URL("http://hub/api/files/history?path=memory/doc.md"), "owner"))!.json() as any;
    expect(res.history).toHaveLength(4);
    expect(res.history[0].size).toBe(40_000);
    expect(res.history[0].deleted).toBe(false);
    expect(res.history[0].content).toBeUndefined();
    expect(spy.blobBytes()).toBe(0);

    // content=1 still returns base64 payload
    const withBody = await (await handleFiles(spy.sql, new Request("http://hub/api/files/history?path=memory/doc.md&content=1&limit=1"), new URL("http://hub/api/files/history?path=memory/doc.md&content=1&limit=1"), "owner"))!.json() as any;
    expect(Buffer.from(withBody.history[0].content, "base64").toString()).toBe(payload);

    // Empty search short-circuits without touching SQLite
    spy.reset();
    const emptySearch = await handleReadFiles(spy.sql, new URL("http://hub/api/files/search?q=%20%20"))!.json() as any;
    expect(emptySearch).toEqual({ files: [] });
    expect(spy.queries()).toHaveLength(0);
  });

  test("pruneHistory drops no-history and expired rows in one DELETE pass", () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initFilesSchema(spy.sql);
    const old = new Date(Date.now() - 120 * 86_400_000).toISOString();
    const fresh = new Date().toISOString();
    spy.sql.exec("INSERT INTO history (path, version, ts) VALUES (?, ?, ?)", "journal/2026-01-01.md", 1, fresh);
    spy.sql.exec("INSERT INTO history (path, version, ts) VALUES (?, ?, ?)", "tasks/done/T-1.md", 1, old);
    spy.sql.exec("INSERT INTO history (path, version, ts) VALUES (?, ?, ?)", "tasks/done/T-1.md", 2, old);
    spy.reset();
    pruneHistory(spy.sql);
    expect(spy.queries().filter((q) => q.startsWith("DELETE FROM history"))).toHaveLength(1);
    expect(db.query("SELECT path, version FROM history").all()).toEqual([{ path: "tasks/done/T-1.md", version: 2 }]);
  });
});

describe("Hub DO, MCP, channels, skills, and guests optimizations", () => {
  test("cold DO wake uses schema_v fast path (1 SQL query), and cold task commit skips MCP directory scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-perf-"));
    const dbPath = join(dir, "hub.sqlite");
    try {
      const h1 = await localHub(dbPath);
      await h1.machine("/api/files/commit", {
        body: {
          msg: "seed",
          changes: [
            { path: "channels/alpha.md", base_version: 0, content: b64("---\nname: Alpha\ngoal: Ship\ncreated: 2026-12-01T00:00:00Z\n---\n") },
            { path: "reports/T-0001/big.md", base_version: 0, content: b64("# Big\n" + "z".repeat(25_000)) },
            { path: "tasks/done/T-0001.md", base_version: 0, content: b64("---\nid: T-0001\ntitle: One\nchannels: alpha\nfinished: 2026-12-20T00:00:00Z\n---\nSee reports/T-0001/big.md\n") },
          ],
        },
      });

      // Cold wake on existing DB: only 1 SQL call in Hub constructor
      const rawDb = new Database(dbPath);
      let initCalls = 0;
      const workerModule = "../cloud/src/index"; // its Workers types are not this project's
      const { Hub } = await import(workerModule);
      new Hub({
        storage: {
          sql: {
            exec: (q: string, ...b: any[]) => {
              initCalls++;
              const rows = !b.length && q.includes(";") ? (rawDb.exec(q), []) : rawDb.query(q).all(...b);
              return { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 };
            },
            databaseSize: 0,
          },
          transactionSync: (fn: () => void) => fn(),
        },
        setWebSocketAutoResponse() {},
        getWebSockets: () => [],
        waitUntil() {},
      } as any, { HUB_TOKEN: "tok" } as any);
      expect(initCalls).toBe(1);

      // Verify index plans on the migrated DB
      const cutoff = Date.now() - 7 * 86_400_000;
      const bound = `${String(Math.max(0, Math.floor(cutoff))).padStart(13, "0")}-`;
      const mediaPlan = rawDb.query("EXPLAIN QUERY PLAN DELETE FROM media WHERE id >= '0000000000000-' AND id < ? AND instr(id, '-') = 14 AND CAST(substr(id, 1, 13) AS INTEGER) < ?").all(bound, cutoff).map((r: any) => String(r.detail)).join(" ");
      expect(mediaPlan).toContain("SEARCH media USING");
      expect(mediaPlan).not.toContain("SCAN media");

      const mcpPlan = rawDb.query("EXPLAIN QUERY PLAN SELECT id, level, subs, g_seen FROM mcp_sessions WHERE g_seen > 0 AND g_seen >= ?").all(cutoff).map((r: any) => String(r.detail)).join(" ");
      expect(mcpPlan).toContain("mcp_sessions_stream");

      const guestPlan = rawDb.query("EXPLAIN QUERY PLAN SELECT id, guest, result, ts FROM guest_tasks WHERE state = 'done' ORDER BY ts LIMIT 50").all().map((r: any) => String(r.detail)).join(" ");
      expect(guestPlan).toContain("guest_tasks_done");
      rawDb.close();

      // Cold task commit with 0 MCP sessions must not scan tasks/ or decisions/ directories
      const h2 = await localHub(dbPath);
      const seenQueries: string[] = [];
      let blobBytes = 0;
      const origExec = h2.hub.sql.exec.bind(h2.hub.sql);
      h2.hub.sql.exec = ((q: string, ...args: any[]) => {
        seenQueries.push(q.trim());
        const c = origExec(q, ...args);
        const origArr = c.toArray.bind(c);
        c.toArray = () => {
          const rows = origArr();
          for (const r of rows) for (const v of Object.values(r)) if (v instanceof ArrayBuffer) blobBytes += v.byteLength;
          return rows;
        };
        return c;
      }) as any;

      const cRes = await h2.machine("/api/files/commit", {
        body: { msg: "new", changes: [{ path: "tasks/inbox/T-0002.md", base_version: 0, content: b64("---\nid: T-0002\ntitle: Two\n---\n") }] },
      });
      expect(cRes.status).toBe(200);
      expect(seenQueries.some((q) => q.includes("WHERE path >= ? AND path < ?"))).toBe(false);

      // Moving/deleting a task file (content: null) must work cleanly through recordUses
      const moveRes = await h2.machine("/api/files/commit", {
        body: {
          msg: "claim",
          changes: [
            { path: "tasks/inbox/T-0002.md", base_version: 1, deleted: true },
            { path: "tasks/active/T-0002.md", base_version: 0, content: b64("---\nid: T-0002\ntitle: Two\n---\n") },
          ],
        },
      });
      expect(moveRes.status).toBe(200);

      // GET /api/channels & GET /api/channels/feed must NOT load the 25 KB report BLOB
      seenQueries.length = 0;
      blobBytes = 0;
      const chRes = await h2.owner("/api/channels");
      expect(chRes.status).toBe(200);
      expect(chRes.json.channels[0].items.some((i: any) => i.id === "reports/T-0001/big.md")).toBe(true);
      expect(blobBytes).toBeLessThan(5_000);

      seenQueries.length = 0;
      blobBytes = 0;
      const feedRes = await h2.owner("/api/channels/feed?slug=alpha");
      expect(feedRes.status).toBe(200);
      expect(blobBytes).toBeLessThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("listLines advances only the header row when >200 unrelated files change", () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initFilesSchema(spy.sql);
    const mcp = new Mcp({
      sql: spy.sql,
      status: () => ({}),
      events: () => [],
      say: () => ({ id: "1", ts: "", from: "owner", kind: "owner", text: "" }),
      enqueue: () => {},
      startCode: async () => ({ status: 200, body: {} }),
      checkCode: async () => ({}),
      newSession: async () => "s",
      dropSession: async () => {},
    });

    // Seed >200 decisions so file_lines persists them
    let rev = 0;
    for (let i = 1; i <= 210; i++) {
      rev++;
      const id = `D-${String(i).padStart(4, "0")}`;
      db.query("INSERT INTO files (path, content, hash, version, updated, by, deleted, rev) VALUES (?, ?, 'h', 1, '2026-12-20T00:00:00Z', 'h1', 0, ?)")
        .run(`decisions/closed/${id}.md`, Buffer.from(`---\nid: ${id}\nquestion: Q${i}\n---\n`), rev);
    }
    expect(mcp.store().lines("decisions/")).toHaveLength(210);

    // Add 205 unrelated files (journals/tasks) — decisions/ is unchanged
    for (let i = 1; i <= 205; i++) {
      rev++;
      db.query("INSERT INTO files (path, content, hash, version, updated, by, deleted, rev) VALUES (?, ?, 'h', 1, '2026-12-20T00:00:00Z', 'h1', 0, ?)")
        .run(`journal/day-${i}.md`, Buffer.from("log"), rev);
    }
    spy.reset();
    expect(mcp.store().lines("decisions/")).toHaveLength(210);
    const qs = spy.queries();
    expect(qs.some((q) => q.startsWith("DELETE FROM file_lines"))).toBe(false);
    expect(qs.some((q) => q.startsWith("UPDATE file_lines SET json = ? WHERE dir = ? AND part = 0"))).toBe(true);
  });

  test("GET /api/skills avoids N+1 on draft skills and GET /api/skills/get stays O(1)", async () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initSkillsSchema(spy.sql);
    for (let i = 0; i < 15; i++) {
      const md = `---\nname: sk-${i}\ndescription: Desc ${i}\n---\nBody ${i}\n`;
      const r = await handleSkills(spy.sql, new Request("http://hub/api/skills/propose", {
        method: "POST",
        body: JSON.stringify({ name: `sk-${i}`, files: [{ path: "SKILL.md", content: b64(md) }], note: "seed", evidence: "T-1" }),
      }), new URL("http://hub/api/skills/propose"), { owner: false, actor: "h1" });
      expect(r!.status).toBe(200);
    }
    spy.reset();
    const listRes = await (await handleSkills(spy.sql, new Request("http://hub/api/skills"), new URL("http://hub/api/skills"), { owner: true, actor: "owner" }))!.json() as any;
    expect(listRes.skills).toHaveLength(15);
    expect(listRes.pending).toBe(15);
    expect(spy.queries().length).toBeLessThanOrEqual(5);

    spy.reset();
    const getRes = await (await handleSkills(spy.sql, new Request("http://hub/api/skills/get?id=sk-0"), new URL("http://hub/api/skills/get?id=sk-0"), { owner: true, actor: "owner" }))!.json() as any;
    expect(getRes.id).toBe("sk-0");
    expect(getRes.pending).toBe(1);
    expect(getRes.description).toBe("Desc 0");
    expect(spy.queries().some((q) => q.includes("LEFT JOIN skill_versions"))).toBe(false);
  });

  test("guest heartbeat skips duplicate last_seen write after guestWho", async () => {
    const db = new Database(":memory:");
    const spy = makeSpySql(db);
    initGuestSchema(spy.sql);
    const minted = await (await guestsAdmin(spy.sql, new Request("http://hub/api/guests/code", { method: "POST", body: JSON.stringify({ label: "g1" }) }), new URL("http://hub/api/guests/code"), "owner"))!.json() as any;
    const joined = await (await guestJoin(spy.sql, new Request("http://hub/api/guest/join", { method: "POST", body: JSON.stringify({ code: minted.code }) }), () => {})).json() as any;
    // Force last_seen to be stale so guestWho updates it
    db.query("UPDATE guests SET last_seen = 0 WHERE id = ?").run(joined.id);
    spy.reset();
    const g = await guestWho(spy.sql, joined.token);
    expect(g?.touched).toBe(true);
    const hb = await guestApi(spy.sql, new Request("http://hub/api/guest/heartbeat", { method: "PUT" }), new URL("http://hub/api/guest/heartbeat"), g!, () => {});
    expect(hb.status).toBe(200);
    expect(spy.queries().filter((q) => q.startsWith("UPDATE guests SET last_seen"))).toHaveLength(1);
  });
});

describe("primary bridge and local server optimizations", () => {
  test("statusShape ignores volatile heartbeat seen/stats and live activity/findings, keeps real transitions", () => {
    const base = {
      tasks: { inbox: 0, active: 0, done: 1 },
      decisions: [],
      hosts: [{ host: "mac", online: true, state: "idle", seen: 1000, stats: { cpuBusyPct: 10, memFreePct: 70 }, running: [], recent: [] }],
      active: [{ id: "T-0001", activity: { at: "t1", step: "a" }, findings: [{ text: "x", at: "t1" }] }],
    };
    const nextBeat = {
      ...base,
      hosts: [{ ...base.hosts[0], seen: 61000, stats: { cpuBusyPct: 22, memFreePct: 68 } }],
      active: [{ id: "T-0001", activity: { at: "t2", step: "b" }, findings: [{ text: "y", at: "t2" }] }],
    };
    expect(statusShape(nextBeat)).toBe(statusShape(base));

    const offline = { ...base, hosts: [{ ...base.hosts[0], online: false }] };
    expect(statusShape(offline)).not.toBe(statusShape(base));

    const busy = { ...base, hosts: [{ ...base.hosts[0], state: "busy" }] };
    expect(statusShape(busy)).not.toBe(statusShape(base));
  });

  test("local status() and fileHistory() preserve outputs without loading history BLOBs", () => {
    const dir = mkdtempSync(join(tmpdir(), "srv-perf-"));
    try {
      mkdirSync(join(dir, "memory"), { recursive: true });
      const content = Buffer.from("# Doc\n" + "a".repeat(8192));
      writeFileSync(join(dir, "memory", "a.md"), content);
      recordLocalHistory("memory/a.md", content, "owner", "init", dir);
      const metaOnly = fileHistory("memory/a.md", { root: dir })!;
      expect(metaOnly).toHaveLength(1);
      expect(metaOnly[0].size).toBe(content.length);
      expect(metaOnly[0].deleted).toBe(false);
      expect(metaOnly[0].content).toBeUndefined();

      const withBody = fileHistory("memory/a.md", { root: dir, content: true })!;
      expect(Buffer.from(withBody[0].content!, "base64").toString()).toBe(content.toString());

      // status() smoke check on DATA
      mkdirSync(join(DATA, "tasks", "done"), { recursive: true });
      const s = status();
      expect(typeof s.tasks.done).toBe("number");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
