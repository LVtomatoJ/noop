// Skills through the whole Worker: who may do what, the status revision owner clients follow, and use counted from
// ordinary task commits. Also what the Worker drops and cuts down on a busy day, on the free and on the paid plan.
import { expect, test } from "bun:test";
import { localHub } from "./hub-local";

const files = (body: string) => [{ path: "SKILL.md", text: `---\nname: ship\ndescription: Use when shipping.\n---\n${body}\n` }];

test("the Worker serves skills to machines and owners, and only a signed-in owner publishes", async () => {
  const h = await localHub();
  expect((await h.call("wrong", "/api/skills")).status).toBe(401);
  expect((await h.machine("/api/skills/seed", { body: { skills: [{ name: "ship", files: files("Build.") }] } })).json.added).toBe(1);
  const before = (await h.owner("/api/status")).json.skills;
  expect(before).toMatchObject({ mode: "review", pending: 0 });

  const p = (await h.machine("/api/skills/propose", { body: { name: "ship", files: files("Build.\nTest."), headline: "Run tests before shipping", note: "tests were missed", evidence: ["T-7"], task: "T-7" } }, "h2")).json;
  expect(p).toMatchObject({ version: 2, state: "proposed" });
  expect((await h.machine("/api/skills/publish", { body: { id: "ship", version: 2 } })).status).toBe(403);
  expect((await h.owner("/api/status")).json.skills).toMatchObject({ pending: 1, rev: before.rev + 1 });
  expect((await h.owner("/api/skills/reject", { body: { id: "ship", version: 2 } })).status).toBe(200);
  expect((await h.machine("/api/skills/reopen", { body: { id: "ship", version: 2 } })).status).toBe(403);
  expect((await h.owner("/api/skills/reopen", { body: { id: "ship", version: 2 } })).status).toBe(200);
  expect((await h.owner("/api/skills/reopen", { body: { id: "ship", version: 2 } })).status).toBe(409);
  expect((await h.owner("/api/status")).json.skills).toMatchObject({ pending: 1 });
  expect((await h.owner("/api/skills/publish", { body: { id: "ship", version: 2 } })).status).toBe(200);
  const s = (await h.owner("/api/skills/get?id=ship")).json;
  expect(s).toMatchObject({ version: 2, files: [{ path: "SKILL.md" }] });
  expect(s.versions[0]).toMatchObject({ by: "h2/T-7", evidence: ["T-7"], headline: "Run tests before shipping" });

  const task = btoa("---\nid: T-9\nskills_used: ship@2\nclaimed_by: h2\ncli_used: agy\n---\nbody\n");
  expect((await h.machine("/api/files/commit", { body: { msg: "done", changes: [{ path: "tasks/done/T-9.md", base_version: 0, content: task }] } }, "h2")).status).toBe(200);
  expect((await h.owner("/api/skills/get?id=ship")).json.recent).toMatchObject([{ task: "T-9", version: 2, host: "h2", cli: "agy", outcome: "done" }]);
});

test("one skill costs the same number of reads as unrelated skills and proposals accumulate", async () => {
  const h = await localHub();
  const propose = (name: string) => h.machine("/api/skills/propose", { body: {
    name, files: [{ path: "SKILL.md", text: `---\nname: ${name}\ndescription: Try ${name}.\n---\nDo it.\n` }], note: "reason", evidence: ["T-7"],
  } });
  const read = async () => {
    const before = h.hub.usage.rowsRead;
    const result = await h.owner("/api/skills/get?id=ship");
    expect(result.json).toMatchObject({ id: "ship", version: 0, pending: 1, hash: "", description: "Try ship." });
    return h.hub.usage.rowsRead - before;
  };
  expect((await propose("ship")).status).toBe(200);
  const cost = await read();
  expect(cost).toBeGreaterThan(0);
  for (let i = 0; i < 10; i++) expect((await propose(`other-${i}`)).status).toBe(200);
  expect(await read()).toBe(cost);
});

test("a busy day is measured against the plan the deployment names, and never costs the owner a task's result", async () => {
  const at = async (env: Record<string, string>, used: object) => {
    const h = await localHub(":memory:", env);
    h.hub.usage = { day: new Date().toISOString().slice(0, 10), requests: 1000, rowsRead: 0, rowsWritten: 90_000, routes: {}, ...used };
    return h;
  };
  const view = async (env: Record<string, string>, used = {}) => (await (await at(env, used)).owner("/api/usage")).json;
  expect(await view({})).toMatchObject({ plan: "free", level: "shed", dailyWriteBudget: 100_000, free: { requests: 100_000 } });
  expect(await view({ HUB_PLAN: "paid" })).toMatchObject({ plan: "paid", level: "ok", dailyWriteBudget: 1_666_666, free: { requests: 100_000 } });
  expect((await view({ HUB_PLAN: "paid" }, { requests: 75_000 })).level).toBe("ok"); // the free plan is shedding by then
  expect(await view({ HUB_PLAN: "paid", HUB_DAILY_WRITE_BUDGET: "100000" })).toMatchObject({ level: "shed", dailyWriteBudget: 100_000 });

  const h = await at({}, {}), say = async (e: object) => (await h.machine("/api/events", { body: { from: "noob@h1", text: "x", ...e } })).json.dropped ?? "kept";
  expect(await say({ kind: "notice", ref: "T-0001" })).toBe("kept"); // what the owner asked for (src/cli.ts)
  expect(await say({ kind: "system", ref: "T-0002" })).toBe("write budget"); // a routine's result line
  expect(await say({ kind: "notice" })).toBe("write budget");
  expect(await say({ kind: "system", from: "hub" })).toBe("kept"); // the primary's answer to the owner's chat message
});

test("history is cut down past the size the plan allows", async () => {
  for (const [env, kept] of [[{}, [2]], [{ HUB_PLAN: "paid" }, [2, 1]]] as [Record<string, string>, number[]][]) {
    const h = await localHub(":memory:", env);
    h.hub.ctx.storage.sql.databaseSize = 600_000_000;
    for (const v of [0, 1]) await h.machine("/api/files/commit", { body: { msg: "m", changes: [{ path: "reports/a.md", base_version: v, content: btoa(`v${v}`) }] } });
    expect((await h.owner("/api/files/history?path=reports/a.md")).json.history.map((x: any) => x.version)).toEqual(kept);
  }
});
