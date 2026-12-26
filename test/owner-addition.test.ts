import { expect, test } from "bun:test";
import { resolve } from "node:path";

// The owner adds to a task while it runs. A child process isolates the module mocks; the tick, the worker and the writes to
// the task files are the real ones.
const setup = `
  import { mock } from "bun:test";
  import assert from "node:assert/strict";
  import { existsSync, mkdirSync, unlinkSync } from "node:fs";
  const core = { ...await import("./src/core") };
  const accounts = { ...await import("./src/accounts") };
  const resources = { ...await import("./src/resources") };
  const github = { ...await import("./src/github") };
  const runner = { ...await import("./src/runner") };
  const { P, readDoc, writeDoc } = core;
  for (const d of ["agents", "journal", "tasks/inbox", "tasks/active", "decisions/closed"]) mkdirSync(P(d), { recursive: true });
  let onPush = () => {}; // what the sync after a push brings back
  mock.module("./src/core", () => ({ ...core, hostName: () => "worker", _commitPush: async (message, o) => { const ok = await core._commitPush(message, o); return onPush(message) ?? ok; } }));
  const account = (name) => ({ cli: "bun", name, dir: P("account") });
  let spare = null, onNetworkBlock = () => {}; // the account a failover finds
  mock.module("./src/accounts", () => ({ ...accounts, pickAccount: () => account("one"), taskAccount: () => account("one"), failoverAccount: () => spare,
    reportFailure: async () => {}, reportNetworkBlock: async () => onNetworkBlock(), pendingLoginIds: () => new Set(), retryLogins: async () => {} }));
  mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 1, canRunHeavy: () => true, ensureDisk: async () => {} }));
  mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
  let runs = []; // one step per expected run: what happens while it runs, then its output
  const prompts = [], gates = [];
  mock.module("./src/runner", () => ({ ...runner, runAgent: async (_cli, prompt, _cwd, _cfg, _log, gate, _env, _retry, _skills, steering) => {
    prompts.push(prompt); gates.push(gate);
    assert.ok(runs.length, "one run too many");
    return runs.shift()(steering);
  } }));
  const { tick, appendFollowUp } = await import("./src/cli");
  const { addFollowUp, reopenTask } = await import("./src/brain");
  const { amendDecision } = await import("./src/decisions");

  const cfg = { fleet: { primary: "primary" }, clis: { bun: {} } };
  const file = (dir, id) => P("tasks", dir, id + ".md");
  const say = (id, text) => addFollowUp(file("active", id), text, false);
  const count = (s, part) => s.split(part).length - 1;
  const result = (status, summary) => "\`\`\`json\\n" + JSON.stringify({ status, summary }) + "\\n\`\`\`";
  const QUOTA = "You've hit your usage limit";
  const run = async (id, steps, extra = {}) => {
    runs = steps; prompts.length = gates.length = 0;
    writeDoc(file("inbox", id), { id, title: "work", agent: "lead", cli: "bun", planned: "yes", created: core.now(), ...extra }, "the request");
    await tick(cfg, false);
    assert.equal(runs.length, 0, id + ": a run is missing");
  };
  const amend = (id) => { writeDoc(P("decisions", "closed", "D-1.md"), { id: "D-1", task: id, answer: "A" }, "card"); amendDecision("D-1", "do not merge", "owner(chat)"); };
  const requeuedWithMessage = (id) => {
    const { meta, body } = readDoc(file("inbox", id));
    assert.equal(count(body, "> also the docs"), 1, "the message is lost");
    assert.ok(body.startsWith("the request"));
    assert.equal(meta.claimed_by, undefined);
    assert.ok(!existsSync(file("active", id)));
  };
`;

const cases: Record<string, string> = {
  "a reply to a running task is a request even when it looks like a card answer, and a receipt prevents a rerun": `
    const { handleOwnerMessage, setOwnerTask, pendingInbound } = await import("./src/server");
    const card = P("decisions", "open", "D-0001.md");
    writeDoc(card, { id: "D-0001", task: "T-9612" }, "approve?");
    setOwnerTask(async (text, o) => {
      assert.equal(o.running, true);
      assert.ok(await appendFollowUp(cfg, o.reply, text, { ...o, direct: true }));
    });
    await run("T-9612", [async (steering) => {
      for (let i = 0; i < 2; i++) await handleOwnerMessage("D-0001 A", "T-9612", false, { key: "message-1" });
      const { body, meta } = readDoc(steering.path);
      assert.equal(count(body, "> D-0001 A"), 1);
      assert.match(body, /message-1/);
      assert.equal(meta.gate_override, undefined);
      steering.answered.add(body.slice(steering.body.length));
      return result("done", "responded");
    }]);
    assert.match(readDoc(file("done", "T-9612")).body, /> D-0001 A/);
    assert.ok(!existsSync(file("inbox", "T-9612")));
    assert.ok(existsSync(card));
    assert.deepEqual(pendingInbound(), []);`,
  "one message can add several things to a running task, each of them once": `
    await run("T-9615", [async (steering) => {
      for (const text of ["update the docs", "do not merge before Monday", "update the docs"]) assert.ok(await appendFollowUp(cfg, "T-9615", text, { message: "message-1" }));
      const { body } = readDoc(steering.path);
      assert.deepEqual([count(body, "> update the docs"), count(body, "> do not merge before Monday")], [1, 1]);
      return result("done", "responded");
    }]);`,
  "a late reply stays after the run note, only the reply Claude answered goes before it": `
    await run("T-9613", [(steering) => {
      addFollowUp(steering.path, "first", false, "message-1");
      steering.answered.add(readDoc(steering.path).body.slice(steering.body.length));
      addFollowUp(steering.path, "second", false, "message-2");
      return result("done", "responded");
    }]);
    const { body } = readDoc(file("inbox", "T-9613"));
    assert.deepEqual([count(body, "> first"), count(body, "> second")], [1, 1]);
    assert.ok(body.indexOf("> first") < body.indexOf("responded") && body.indexOf("responded") < body.indexOf("> second"));`,
  "a card that opens in transit is left open even when the owner wrote a bare option letter": `
    const { pendingInbound } = await import("./src/server");
    const card = P("decisions", "open", "D-0001.md"), task = file("blocked", "T-9614");
    writeDoc(card, { id: "D-0001", task: "T-9614" }, "approve?");
    writeDoc(task, { id: "T-9614", decision: "D-0001", finished: "2026-01-01T00:00:05Z" }, "work");
    assert.ok(await appendFollowUp(cfg, "T-9614", "A", { direct: true, message: "late", sentAt: "2026-01-01T00:00:04.999Z" }));
    assert.match(readDoc(task).body, /> A/);
    assert.ok(existsSync(card));
    assert.deepEqual(pendingInbound(), []);`,
  "a message that wins the race with a completed run keeps the report and requests only the late work": `
    let claim;
    onPush = (message) => {
      if (!message.includes("done T-9615")) return;
      writeDoc(file("active", "T-9615"), claim.meta, claim.body);
      say("T-9615", "also the docs");
      return false;
    };
    await run("T-9615", [(steering) => {
      addFollowUp(steering.path, "first", false, "message-1");
      claim = readDoc(steering.path);
      steering.answered.add(claim.body.slice(steering.body.length));
      return result("done", "responded");
    }]);
    requeuedWithMessage("T-9615");
    assert.ok(!existsSync(file("done", "T-9615")));
    const { body } = readDoc(file("inbox", "T-9615"));
    assert.ok(body.indexOf("> first") < body.indexOf("responded") && body.indexOf("responded") < body.indexOf("> also the docs"));`,
  "an account failover starts the next account with the message, and nothing is left to run again for": `
    spare = account("two");
    await run("T-9601", [() => { say("T-9601", "also the docs"); return QUOTA; }, () => result("done", "did both")]);
    assert.equal(count(readDoc(file("done", "T-9601")).body, "> also the docs"), 1);
    assert.equal(count(prompts[1], "> also the docs"), 1, "the second account did not get the message");
    assert.ok(!existsSync(file("inbox", "T-9601")));`,
  "a message to the run after a failover still brings the task back": `
    spare = account("two");
    await run("T-9602", [() => { say("T-9602", "first"); return QUOTA; }, () => { say("T-9602", "second"); return result("done", "did the first"); }]);
    const { body } = readDoc(file("inbox", "T-9602"));
    assert.deepEqual([count(body, "> first"), count(body, "> second")], [1, 1]);
    assert.ok(body.indexOf("did the first") < body.indexOf("> second"), "the second message reads as answered");`,
  "a quota requeue keeps the message": `
    await run("T-9603", [() => { say("T-9603", "also the docs"); return QUOTA; }]);
    requeuedWithMessage("T-9603");`,
  "a stall requeue keeps the message": `
    await run("T-9604", [() => { say("T-9604", "also the docs"); return runner.STALLED + " no output for 20 minutes"; }]);
    requeuedWithMessage("T-9604");
    assert.equal(readDoc(file("inbox", "T-9604")).meta.stalls, "1");`,
  "a requeue keeps a message that comes back with the claim, and closes the gate a changed answer revoked": `
    let claim;
    onPush = (message) => { // the primary pushed it just before; this machine had not pulled yet
      if (!message.includes("requeue")) return;
      onPush = () => {};
      const queued = readDoc(file("inbox", "T-9610")); unlinkSync(file("inbox", "T-9610")); // on the primary there is only the claim
      writeDoc(file("active", "T-9610"), claim.meta, claim.body);
      say("T-9610", "also the docs"); amend("T-9610");
      writeDoc(file("inbox", "T-9610"), queued.meta, queued.body);
    };
    await run("T-9610", [() => { claim = readDoc(file("active", "T-9610")); return QUOTA; }], { gate_override: "D-1" });
    requeuedWithMessage("T-9610");
    assert.equal(readDoc(file("inbox", "T-9610")).meta.gate_override, undefined);`,
  "so does a rerun for an earlier message": `
    let claim;
    onPush = (message) => {
      if (!message.endsWith("follow-up")) return;
      onPush = () => {};
      writeDoc(file("active", "T-9611"), claim.meta, claim.body);
      say("T-9611", "second");
    };
    await run("T-9611", [() => { say("T-9611", "first"); claim = readDoc(file("active", "T-9611")); return result("done", "did it"); }]);
    const { body } = readDoc(file("inbox", "T-9611"));
    assert.deepEqual([count(body, "> first"), count(body, "> second"), count(body, "did it")], [1, 1, 1]);
    assert.ok(!existsSync(file("active", "T-9611")));`,
  "a changed answer to a card runs the finished task again, without the old approval": `
    let onDisk; // what another run starts from when this one dies
    await run("T-9605", [() => { amend("T-9605"); onDisk = readDoc(file("active", "T-9605")).meta; return result("done", "merged"); }], { gate_override: "D-1" });
    const { meta, body } = readDoc(file("inbox", "T-9605"));
    assert.match(body, /do not merge/);
    assert.deepEqual([gates[0], meta.gate_override], [true, undefined]);
    assert.equal(onDisk.gate_override, undefined);`,
  "a changed answer to a card reaches the next account, without the old approval": `
    spare = account("two");
    await run("T-9606", [() => { amend("T-9606"); return QUOTA; }, () => result("done", "left it open")], { gate_override: "D-1" });
    assert.match(prompts[1], /do not merge/);
    assert.deepEqual(gates, [true, false]);`,
  "a changed answer to a card closes the gate for the checkpoint too, and brings the task back": `
    await run("T-9608", [() => { amend("T-9608"); return "working" + runner.RUN_LIMIT; }, () => result("done", "saved")], { gate_override: "D-1" });
    assert.deepEqual(gates, [true, false]);
    assert.match(readDoc(file("inbox", "T-9608")).body, /do not merge/);`,
  "an automatic retry takes in a message that reached the claim after the result": `
    onNetworkBlock = () => { // sync puts the claim back with the message pushed from another host
      const { meta } = readDoc(file("failed", "T-9609"));
      writeDoc(file("active", "T-9609"), { ...meta, status: undefined }, "the request");
      say("T-9609", "also the docs");
    };
    await run("T-9609", [() => "This model is not currently available in your location"]);
    await Bun.sleep(50); await core.locked(async () => {});
    requeuedWithMessage("T-9609");
    assert.equal(readDoc(file("inbox", "T-9609")).meta.attempt, "2");`,
  "a failed task the owner reopens before its automatic retry keeps the message": `
    onNetworkBlock = () => void core.locked(async () => reopenTask(file("failed", "T-9607"), "try the other way"));
    await run("T-9607", [() => "This model is not currently available in your location"]);
    await Bun.sleep(50); await core.locked(async () => {});
    assert.match(readDoc(file("inbox", "T-9607")).body, /> try the other way/);`,
};

// Run the isolated child processes with bounded concurrency instead of sequentially.
const root = resolve(import.meta.dir, "..");
const runCase = async (body: string) => {
  const proc = Bun.spawn([process.execPath, "--preload", "./test/preload.ts", "--eval", `${setup}${body}\n    process.exit(0);`],
    { cwd: root, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 90_000);
  try {
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    return { code, stderr };
  } finally { clearTimeout(timer); }
};
const pending = new Map<string, Promise<{ code: number; stderr: string }>>();
const entries = Object.entries(cases);
let started = false;
function startPool() {
  if (started) return;
  started = true;
  let next = 0;
  const resolvers = new Map<string, (r: { code: number; stderr: string }) => void>();
  for (const [name] of entries) pending.set(name, new Promise((res) => resolvers.set(name, res)));
  const worker = async () => {
    while (next < entries.length) {
      const [name, body] = entries[next++]!;
      resolvers.get(name)!(await runCase(body));
    }
  };
  for (let i = 0; i < Math.min(6, entries.length); i++) void worker();
}

for (const [name] of entries) test(name, async () => {
  startPool();
  const res = await pending.get(name)!;
  expect(res.stderr).toBe("");
  expect(res.code).toBe(0);
}, 120_000);
