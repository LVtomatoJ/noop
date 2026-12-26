import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FilesSql, handleFiles, handleReadFiles, initFilesSchema, prefixEnd, readable } from "../cloud/src/files";
import { taskLine } from "../cloud/src/tools";
import { buildPrompt, filesUsed, noteFileUse } from "../src/runner";
import { fileHistory, listDataFiles, readDataFile, revertLocalFile, searchLocal, snapshotLocalHistory, startServer } from "../src/server";
import { P } from "../src/core";

/** bun:sqlite adapter for the DO SqlStorage subset; records every query. */
function sqlOf(): FilesSql & { queries: string[] } {
  const db = new Database(":memory:");
  const queries: string[] = [];
  return {
    queries,
    exec(q: string, ...raw: any[]) {
      const b = raw.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
      queries.push(q);
      const parts = q.split(";").map((s) => s.trim()).filter(Boolean);
      let rows: any[] = [];
      for (const part of parts) {
        const st = db.query(part);
        if (/^SELECT/i.test(part)) rows = st.all(...b) as any[];
        else st.run(...b);
      }
      return { toArray: () => rows };
    },
  };
}
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("readable whitelist", () => {
  expect(readable("policies/a.md")).toBe(true);
  expect(readable("decisions/closed/D-1.md")).toBe(true);
  expect(readable("config.toml")).toBe(false);
  expect(readable("decisions/open/D-2.md")).toBe(false);
  expect(readable("tasks/")).toBe(false);
  expect(readable("policies/../config.toml")).toBe(false);
  expect(prefixEnd("memory/")).toBe("memory0");
});

test("history and revert reject protected paths before consulting either file table", async () => {
  const sql = sqlOf();
  const invalid = new URL("http://x/api/files/history?path=memory/../config.toml");
  expect((await handleFiles(sql, new Request(invalid.href), invalid, "owner"))!.status).toBe(400);
  for (const path of ["config.toml", "settings.json", "tasks/inbox/T-0001.md"]) {
    for (const suffix of ["", "&content=1"]) {
      const url = new URL(`http://x/api/files/history?path=${path}${suffix}`);
      expect((await handleFiles(sql, new Request(url.href), url, "owner"))!.status).toBe(403);
    }
  }
  for (const path of ["config.toml", "settings.json", "tasks/inbox/T-0001.md", "reports/a.md", "agents/dev/memory.md", "memory/../a.md"]) {
    for (const target of [{ seq: 1 }, { version: 1 }]) {
      const url = new URL("http://x/api/files/revert");
      const req = new Request(url.href, { method: "POST", body: JSON.stringify({ path, ...target }) });
      expect((await handleFiles(sql, req, url, "owner"))!.status).toBe(400);
    }
  }
  expect(sql.queries).toEqual([]);
});

test("worker list/read: files table only, whitelist enforced", async () => {
  const sql = sqlOf();
  initFilesSchema(sql);
  const commit = new Request("http://x/api/files/commit", { method: "POST", body: JSON.stringify({ msg: "seed", changes: [
    { path: "policies/a.md", base_version: 0, content: b64("# 规则") },
    { path: "policies0", base_version: 0, content: b64("x") },
    { path: "config.toml", base_version: 0, content: b64("secret") },
  ] }) });
  expect((await handleFiles(sql, commit, new URL(commit.url), "m"))!.status).toBe(200);
  sql.queries.length = 0;
  let r = handleReadFiles(sql, new URL("http://x/api/files/list?prefix=policies/"))!;
  const list = await r.json() as any;
  expect(list.files.map((f: any) => f.path)).toEqual(["policies/a.md"]);
  expect(list.files[0].size).toBe(Buffer.byteLength("# 规则"));
  expect(sql.queries.some((q) => /history/.test(q))).toBe(false);
  expect(sql.queries[0]).toContain("path >= ? AND path < ?");
  r = handleReadFiles(sql, new URL("http://x/api/files/read?path=policies/a.md"))!;
  expect(((await r.json()) as any).content).toBe("# 规则");
  expect(handleReadFiles(sql, new URL("http://x/api/files/read?path=config.toml"))!.status).toBe(403);
  expect(handleReadFiles(sql, new URL("http://x/api/files/list?prefix="))!.status).toBe(403);
  expect(handleReadFiles(sql, new URL("http://x/api/files/read?path=memory/none.md"))!.status).toBe(404);
});

test("directory listings walk live rows only, never the tombstones every task move leaves behind", async () => {
  // 2026-11-26: tasks/inbox/ and tasks/active/ held a tombstone for each of ~11k tasks; the MCP resource list (after
  // every commit) and /api/channels listed them on the primary key and read 6.9M rows in a day, 138% of the free plan.
  const db = new Database(":memory:");
  const plans: string[] = [];
  const sql: FilesSql = {
    exec(q: string, ...raw: any[]) {
      const b = raw.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
      let rows: any[] = [];
      for (const part of q.split(";").map((s) => s.trim()).filter(Boolean)) {
        if (/^SELECT/i.test(part) && /path >= \? AND path < \?/.test(part))
          plans.push((db.query(`EXPLAIN QUERY PLAN ${part}`).all(...b) as { detail: string }[]).map((r) => r.detail).join(" | "));
        const st = db.query(part);
        if (/^SELECT/i.test(part)) rows = st.all(...b) as any[]; else st.run(...b);
      }
      return { toArray: () => rows };
    },
  };
  initFilesSchema(sql);
  const { Mcp } = await import("../cloud/src/mcp");
  const { listTasks } = await import("../cloud/src/tools");
  let rev = 0;
  const row = (path: string, deleted: boolean) => sql.exec("INSERT INTO files (path, content, hash, version, updated, by, deleted, rev) VALUES (?, ?, '', 1, '', 'x', ?, ?)",
    path, deleted ? null : new TextEncoder().encode(`---\nid: ${path.split("/").pop()!.slice(0, -3)}\ntitle: t\n---\n`), deleted ? 1 : 0, ++rev);
  for (let i = 0; i < 300; i++) { row(`tasks/inbox/T-${1000 + i}.md`, true); row(`policies/old-${i}.md`, true); }
  row("tasks/inbox/T-2000.md", false); row("policies/a.md", false);
  const open = listTasks(new Mcp({ sql } as never).store(), "open");
  expect(open.map((t) => t.id)).toEqual(["T-2000"]);
  const list = await handleReadFiles(sql, new URL("http://x/api/files/list?prefix=policies/"))!.json() as { files: { path: string }[] };
  expect(list.files.map((f) => f.path)).toEqual(["policies/a.md"]);
  expect(plans.length).toBeGreaterThan(1);
  for (const p of plans) expect(p).toContain("files_live");
});

test("local server list/read", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-read-"));
  mkdirSync(join(root, "agents/lead"), { recursive: true });
  writeFileSync(join(root, "agents/lead/profile.md"), "hi");
  writeFileSync(join(root, "config.toml"), "secret");
  expect(listDataFiles("agents", root)!.map((f) => f.path)).toEqual(["agents/lead/profile.md"]);
  expect(readDataFile("agents/lead/profile.md", root)!.content).toBe("hi");
  expect(readDataFile("config.toml", root)).toBeNull();
  expect(readDataFile("memory/x.md", root)).toBeUndefined();
  expect(listDataFiles("tasks/", root)).toBeNull();
  rmSync(root, { recursive: true, force: true });
});

test("worker /api/files/list returns title, by and used; memory/lessons.md keeps history with task and reverts by seq", async () => {
  const sql = sqlOf();
  initFilesSchema(sql);
  const commit = async (msg: string, changes: any[], actor = "linux-box") =>
    (await handleFiles(sql, new Request("http://x/api/files/commit", { method: "POST", body: JSON.stringify({ msg, changes }) }), new URL("http://x/api/files/commit"), actor))!;

  expect((await commit("seed", [
    { path: "knowledge/website.md", base_version: 0, content: b64("# Website\n\nDeploys from main.\n") },
    { path: "memory/lessons.md", base_version: 0, content: b64("# Lessons\n\n") },
    { path: "decisions/closed/D-0038.md", base_version: 0, content: b64("---\nid: D-0038\nquestion: Merge the checkout fix?\nanswer: B\n---\n## Context\nDetails.\n") },
  ], "studio")).status).toBe(200);

  // a long plan stands in the front matter before what the run used
  const task = `---\nid: T-0116\ntitle: Fix login test\nplan: ${"步".repeat(1500)}\nfiles_used: knowledge/website.md, memory/lessons.md\n---\ndone\n`;
  const lines = () => [taskLine({ path: "tasks/done/T-0116.md", text: task, updated: "2026-12-26" })!];
  // Run T-0116 reads knowledge/website.md and appends to memory/lessons.md in one commit
  expect((await commit("[linux-box] done T-0116: Fix login test", [
    { path: "memory/lessons.md", base_version: 1, content: b64("# Lessons\n\n- Wait for session cookie (T-0116).\n") },
    { path: "tasks/done/T-0116.md", base_version: 0, content: b64(task) },
  ], "linux-box")).status).toBe(200);

  const knowledge = await handleReadFiles(sql, new URL("http://x/api/files/list?prefix=knowledge/"), lines)!.json() as any;
  expect(knowledge.files).toEqual([expect.objectContaining({ path: "knowledge/website.md", title: "Website", by: "studio", used: ["T-0116"] })]);
  const decisions = await handleReadFiles(sql, new URL("http://x/api/files/list?prefix=decisions/closed/"))!.json() as any;
  expect(decisions.files).toEqual([expect.objectContaining({ path: "decisions/closed/D-0038.md", title: "Merge the checkout fix?", by: "studio" })]);

  // memory/lessons.md keeps history, tags task T-0116, and reverts by seq
  const hist = await (await handleFiles(sql, new Request("http://x/api/files/history?path=memory/lessons.md&content=1"), new URL("http://x/api/files/history?path=memory/lessons.md&content=1"), "owner"))!.json() as any;
  expect(hist.history.map((h: any) => [h.version, h.by, h.task])).toEqual([[2, "linux-box", "T-0116"], [1, "studio", undefined]]);
  const v1Seq = hist.history[1].seq;
  const rev = (await handleFiles(sql, new Request("http://x/api/files/revert", { method: "POST", body: JSON.stringify({ path: "memory/lessons.md", seq: v1Seq }) }), new URL("http://x/api/files/revert"), "owner"))!;
  expect(rev.status).toBe(200);
  expect(await rev.json()).toMatchObject({ path: "memory/lessons.md", version: 3 });
  const after = await handleReadFiles(sql, new URL("http://x/api/files/read?path=memory/lessons.md"))!.json() as any;
  expect(after.content).toBe("# Lessons\n\n");
  const afterList = await handleReadFiles(sql, new URL("http://x/api/files/list?prefix=memory/"), lines)!.json() as any;
  expect(afterList.files[0]).toMatchObject({ path: "memory/lessons.md", title: "Lessons", by: "owner", used: ["T-0116"] });
});

test("run tracks knowledge/memory pages given in prompt/recall or opened in tool calls", () => {
  mkdirSync(P("memory"), { recursive: true });
  mkdirSync(P("knowledge"), { recursive: true });
  writeFileSync(P("memory/owner.md"), "# Owner\n- Likes short answers.\n");
  writeFileSync(P("knowledge/website.md"), "# Website\n- Checkout cookie timeout is five seconds on staging.\n");
  try {
    const used = new Set<string>();
    buildPrompt({ id: "T-0200", title: "Fix checkout cookie timeout", channels: "website" }, "Investigate checkout cookie timeout on staging.", {}, "", undefined, new Set(), undefined, "claude", used);
    expect(used.has("memory/owner.md")).toBe(true);
    expect(used.has("knowledge/website.md")).toBe(true);
    noteFileUse(used, JSON.stringify({ file_path: P("memory/preferences.md") }));
    noteFileUse(used, `cat /other/memory/fake.md ${P("policies/gates.md")} ${P("memory/../config.toml")}`);
    expect(filesUsed("memory/owner.md", used)).toBe("knowledge/website.md, memory/owner.md, memory/preferences.md, policies/gates.md");
  } finally {
    rmSync(P("memory/owner.md"), { force: true });
    rmSync(P("knowledge/website.md"), { force: true });
  }
});

test("local server: list metadata, history with task, revert by seq, and local search", () => {
  const base = mkdtempSync(join(tmpdir(), "hub-local-srv-"));
  const root = join(base, "data"), feedDir = join(base, "feed"), mediaDir = join(base, "media");
  try {
    mkdirSync(join(root, "memory"), { recursive: true });
    mkdirSync(join(root, "tasks/done"), { recursive: true });
    mkdirSync(join(root, "decisions/closed"), { recursive: true });
    mkdirSync(feedDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });

    writeFileSync(join(root, "memory/lessons.md"), "# Lessons\n\n");
    writeFileSync(join(root, "decisions/closed/D-0010.md"), "---\nid: D-0010\nquestion: Ship v2?\nanswer: A\n---\n");
    snapshotLocalHistory("seed", "studio", root);

    writeFileSync(join(root, "memory/lessons.md"), "# Lessons\n\n- Always wait for cookie (T-0116).\n");
    writeFileSync(join(root, "tasks/done/T-0116.md"), "---\nid: T-0116\ntitle: Fix login\nfiles_used: memory/lessons.md\n---\ndone\n");
    snapshotLocalHistory("[linux-box] done T-0116: Fix login", "linux-box", root);

    const listed = listDataFiles("memory/", root)!;
    expect(listed).toEqual([expect.objectContaining({ path: "memory/lessons.md", title: "Lessons", by: "linux-box", used: ["T-0116"] })]);
    expect(listDataFiles("decisions/closed/", root)![0]).toMatchObject({ path: "decisions/closed/D-0010.md", title: "Ship v2?" });

    const hist = fileHistory("memory/lessons.md", { content: true, root })!;
    expect(hist.map((h) => [h.version, h.by, h.task])).toEqual([[2, "linux-box", "T-0116"], [1, "studio", undefined]]);
    expect(Buffer.from(hist[0].content!, "base64").toString()).toContain("Always wait for cookie");

    const rev = revertLocalFile("memory/lessons.md", { seq: hist[1].seq }, root);
    expect(rev.status).toBe(200);
    expect(readFileSync(join(root, "memory/lessons.md"), "utf8")).toBe("# Lessons\n\n");
    expect(listDataFiles("memory/", root)![0].by).toBe("owner");
    expect(fileHistory("config.toml", { root })).toBeNull();
    expect(revertLocalFile("config.toml", { seq: 1 }, root).status).toBe(400);

    // Local search: messages + media reports
    writeFileSync(join(feedDir, "2026-12-26.jsonl"), [
      JSON.stringify({ id: "e1", ts: "2026-12-26T01:00:00Z", from: "owner", kind: "owner", text: "检查登录缓存问题" }),
      JSON.stringify({ id: "e2", ts: "2026-12-26T02:00:00Z", from: "hub", kind: "login", text: "登录链接" }),
      JSON.stringify({ id: "e3", ts: "2026-12-26T03:00:00Z", from: "noob@studio", kind: "notice", ref: "T-0116", text: "登录缓存已修复" }),
    ].join("\n") + "\n");
    writeFileSync(join(mediaDir, "1762650000000-audit.md"), "# 缓存报告\n\n修复了登录缓存失效的问题。\n");
    const found = searchLocal("登录 缓存", { feedDir, mediaDir });
    expect(found.messages.map((m) => m.id)).toEqual(["e3", "e1"]);
    expect(found.reports).toEqual([expect.objectContaining({ path: "/media/1762650000000-audit.md", title: "缓存报告" })]);
    expect(found.reports[0].line).toContain("登录缓存");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("local server HTTP routes: /api/search, /api/files/history and /api/files/revert", async () => {
  const srv = startServer({ server: { host: "127.0.0.1", port: 0, token: "tok" } }, async () => {})!;
  const call = (p: string, body?: unknown) => fetch(`${srv.url}${p.replace(/^\//, "")}`, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer tok", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  try {
    const w1 = await (await call("/api/files/write", { path: "memory/http-test.md", content: "# One\n- a\n", version: 0 })).json() as any;
    expect(w1.version).toBeGreaterThan(0);
    const w2 = await (await call("/api/files/write", { path: "memory/http-test.md", content: "# One\n- a\n- b\n", version: w1.version })).json() as any;
    expect(w2.version).toBeGreaterThan(0);
    const hist = await (await call("/api/files/history?path=memory/http-test.md&content=1")).json() as any;
    expect(hist.history.length).toBeGreaterThanOrEqual(2);
    expect(Buffer.from(hist.history[1].content, "base64").toString()).toBe("# One\n- a\n");
    const rev = await call("/api/files/revert", { path: "memory/http-test.md", seq: hist.history[1].seq });
    expect(rev.status).toBe(200);
    expect((await (await call("/api/files/read?path=memory/http-test.md")).json() as any).content).toBe("# One\n- a\n");
    expect((await call("/api/files/history?path=config.toml&content=1")).status).toBe(403);
    expect((await call("/api/files/revert", { path: "reports/a.md", version: 1 })).status).toBe(400);
    expect((await (await call("/api/search?q=")).json() as any)).toEqual({ messages: [], reports: [] });
  } finally {
    srv.stop(true);
    rmSync(P("memory/http-test.md"), { force: true });
  }
});
