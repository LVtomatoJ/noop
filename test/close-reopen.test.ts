import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("closing a task discards only the run that was alive: the run after a reopen reports", () => {
  // A child process isolates module mocks and daemon counters. The tick, the close and the reopen are the real ones.
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    const { P, readDoc, writeDoc } = core;
    for (const d of ["agents", "journal", "tasks/inbox", "tasks/waiting", "tasks/active", "tasks/rejected", "fleet/hosts"]) mkdirSync(P(d), { recursive: true });
    mock.module("./src/core", () => ({ ...core, hostName: () => "worker" }));
    const account = { cli: "sh", name: "default", dir: P("account") };
    mock.module("./src/accounts", () => ({ ...accounts, pickAccount: () => account, taskAccount: () => account, pendingLoginIds: () => new Set(), retryLogins: async () => {} }));
    mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 3, canRunHeavy: () => true, ensureDisk: async () => {} }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }) }));
    console.error = () => {};
    const { closeTask, tick } = await import("./src/cli");
    const { agentProcs } = await import("./src/runner");
    const { reopenTask } = await import("./src/brain");

    // the agent logs its start and runs until the test lets it finish
    const starts = P("starts"), go = P("go");
    const agent = 'const fs = require("node:fs"); fs.appendFileSync(process.argv[1], "x");'
      + 'const t = setInterval(() => { if (!fs.existsSync(process.argv[2])) return; clearInterval(t);'
      + 'console.log("\`\`\`json\\\\n" + JSON.stringify({ status: "done", summary: "agent result" }) + "\\\\n\`\`\`"); }, 20);';
    const cfg = { fleet: { primary: "primary" }, clis: { sh: { command: [process.execPath, "-e", agent, starts, go] } } };
    const file = (dir, id) => P("tasks", dir, id + ".md");
    const add = (dir, id) => writeDoc(file(dir, id), { id, title: "work", agent: "lead", cli: "sh", planned: "yes", created: core.now() }, "work");
    const started = () => existsSync(starts) ? readFileSync(starts, "utf8").length : 0;
    const reset = () => { rmSync(starts, { force: true }); rmSync(go, { force: true }); };
    const until = async (ok) => { for (let i = 0; i < 500 && !ok(); i++) await Bun.sleep(20); assert.ok(ok(), String(ok) + "\\n" + readFileSync(P("journal", core.today() + ".md"), "utf8")); };
    const begin = async (id) => { reset(); add("inbox", id); await tick(cfg, true); await until(() => started() === 1); };
    // one full run; its result must be the one on the task
    const runReopened = async (id) => {
      reset(); writeFileSync(go, "");
      reopenTask(file("done", id), "one more thing");
      // a run that was just stopped may still be ending: the task is picked up once it has
      for (let i = 0; i < 100 && !started(); i++) { await tick(cfg, false); if (!started()) await Bun.sleep(200); }
      assert.equal(started(), 1, id + " agent starts");
      assert.ok(existsSync(file("done", id)), id + ": the reopened run's result was dropped");
      assert.match(readDoc(file("done", id)).body, /agent result/);
      assert.ok(!existsSync(file("active", id)));
    };

    // 1. Cancelling a running task stops its agent and drops its result.
    await begin("T-9601");
    assert.ok(agentProcs.has("T-9601"));
    assert.equal(await closeTask("worker", "T-9601"), "cancelled");
    await tick(cfg, false);
    await until(() => !agentProcs.has("T-9601"));
    assert.equal(started(), 1);
    assert.ok(existsSync(file("rejected", "T-9601")) && !["active", "inbox", "done", "failed"].some((d) => existsSync(file(d, "T-9601"))));
    assert.doesNotMatch(readDoc(file("rejected", "T-9601")).body, /agent result/);

    // 2. Marked done while it ran, then reopened: the next run counts.
    await begin("T-9602");
    assert.equal(await closeTask("worker", "T-9602", true), "done");
    assert.doesNotMatch(readDoc(file("done", "T-9602")).body, /agent result/);
    await runReopened("T-9602");

    // 3. Marked done while it waited, with no run to stop, then reopened: the next run counts too.
    add("waiting", "T-9603");
    assert.equal(await closeTask("worker", "T-9603", true), "done");
    await runReopened("T-9603");

    // 4. A failed task can be put away too.
    add("failed", "T-9604");
    assert.equal(await closeTask("worker", "T-9604", true), "done");
    assert.ok(existsSync(file("done", "T-9604")) && !existsSync(file("failed", "T-9604")));
    process.exit(0);
  `], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 120_000);

test("retry and restore keep notes and runs, clear gate overrides, and pin retry cli for one run only", () => {
  const proc = Bun.spawnSync([process.execPath, "--preload", "./test/preload.ts", "--eval", `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
    const core = { ...await import("./src/core") };
    const accounts = { ...await import("./src/accounts") };
    const resources = { ...await import("./src/resources") };
    const github = { ...await import("./src/github") };
    const { P, readDoc, writeDoc } = core;
    for (const d of ["agents", "journal", "tasks/inbox", "tasks/waiting", "tasks/blocked", "tasks/active", "tasks/failed", "tasks/done", "tasks/rejected", "decisions/open", "decisions/closed", "fleet/hosts"])
      mkdirSync(P(d), { recursive: true });
    mock.module("./src/core", () => ({ ...core, hostName: () => "worker" }));
    const seenClis = [];
    mock.module("./src/accounts", () => ({
      ...accounts,
      pickAccount: () => ({ cli: "claude", name: "default", dir: P("account") }),
      taskAccount: (_cfg, meta) => {
        const cli = core.allowedClis(meta, _cfg)[0];
        seenClis.push(cli);
        return { cli, name: "default", dir: P("account") };
      },
      pendingLoginIds: () => new Set(),
      retryLogins: async () => {},
    }));
    mock.module("./src/resources", () => ({ ...resources, sample: () => ({ loadRatio: 0 }), allowedParallel: () => 3, canRunHeavy: () => true, ensureDisk: async () => {} }));
    mock.module("./src/github", () => ({ ...github, githubStarved: async () => ({ starved: false }), taskPulls: async () => undefined, refreshOpenPulls: async (r) => r }));
    console.error = () => {};
    Bun.which = (c) => "/bin/" + c; // the CLIs it names need not be installed
    const { closeTask, restoreTask, retryTask, tick } = await import("./src/cli");

    const doneAgent = 'console.log("\`\`\`json\\\\n" + JSON.stringify({ status: "done", summary: "finished on retry" }) + "\\\\n\`\`\`");';
    const cfg = {
      fleet: { primary: "primary" },
      clis: {
        claude: { command: [process.execPath, "-e", doneAgent] },
        codex: { command: [process.execPath, "-e", doneAgent] },
      },
    };
    const file = (dir, id) => P("tasks", dir, id + ".md");
    const runLog = "\\n\\n## Run 2026-12-20T09:00:00Z · studio · claude\\n**failed** — first run hit a snag\\n";

    // 1. Retry a failed task with a runner pin: clears gate_override, leaves open card intact, keeps notes, unpins after that one run.
    writeDoc(P("decisions", "open", "D-9701.md"), { id: "D-9701", task: "T-9701", question: "Merge?", options: "A | B" }, "ctx");
    writeDoc(file("failed", "T-9701"), { id: "T-9701", title: "Fix parser", agent: "lead", cli: "claude", planned: "yes", decision: "D-9701", gate_override: "D-9701", attempt: "2", created: core.now() }, "original request" + runLog);
    assert.equal(await retryTask("worker", "T-9701", "codex"), "ok");
    assert.equal(await retryTask("worker", "T-9701"), "not failed"); // no longer failed
    assert.ok(!existsSync(file("failed", "T-9701")));
    const queued = readDoc(file("inbox", "T-9701"));
    assert.equal(queued.meta.cli, "codex");
    assert.equal(queued.meta.cli_restore, "claude");
    assert.equal(queued.meta.gate_override, undefined);
    assert.equal(queued.meta.decision, "D-9701");
    assert.ok(existsSync(P("decisions", "open", "D-9701.md"))); // open question stays untouched
    assert.ok(queued.body.includes("first run hit a snag"));
    assert.ok(!queued.body.includes("## Owner follow-up"));

    await tick(cfg, false);
    assert.ok(existsSync(file("done", "T-9701")));
    const finished = readDoc(file("done", "T-9701"));
    assert.equal(finished.meta.cli_used, "codex");
    assert.equal(finished.meta.cli, "claude"); // restored after the one pinned run
    assert.equal(finished.meta.cli_restore, undefined);
    assert.ok(seenClis.includes("codex"));

    // 2. Cancel from blocked (with open decision card) and restore → card reopens, task returns to blocked without gate_override.
    writeDoc(P("decisions", "open", "D-9702.md"), { id: "D-9702", task: "T-9702", question: "Deploy?", options: "A | B" }, "## Context\\nctx\\n");
    writeDoc(file("blocked", "T-9702"), { id: "T-9702", title: "Deploy app", agent: "lead", decision: "D-9702", created: core.now() }, "deploy" + runLog);
    assert.equal(await closeTask("worker", "T-9702"), "cancelled");
    assert.ok(existsSync(P("decisions", "closed", "D-9702.md")) && !existsSync(P("decisions", "open", "D-9702.md")));
    assert.deepEqual(await restoreTask("worker", "T-9702"), { ok: true, state: "blocked" });
    assert.ok(existsSync(file("blocked", "T-9702")) && !existsSync(file("rejected", "T-9702")));
    assert.ok(existsSync(P("decisions", "open", "D-9702.md")) && !existsSync(P("decisions", "closed", "D-9702.md")));
    const reopenedCard = readDoc(P("decisions", "open", "D-9702.md"));
    assert.equal(reopenedCard.meta.answer, undefined);
    assert.equal(reopenedCard.meta.cancelled_with, undefined);
    assert.equal(readDoc(file("blocked", "T-9702")).meta.gate_override, undefined);
    assert.ok(readDoc(file("blocked", "T-9702")).body.includes("first run hit a snag"));
    assert.ok(!readDoc(file("blocked", "T-9702")).body.includes("## Cancelled"));

    // 3. Cancel from waiting (with wake_at and a child) and restore → parent + child return with wake_at intact.
    writeDoc(file("waiting", "T-9703"), { id: "T-9703", title: "Parent wait", wake_at: "2026-12-29T00:00:00Z", children: "T-9704", created: core.now() }, "parent");
    writeDoc(file("inbox", "T-9704"), { id: "T-9704", title: "Child work", parent: "T-9703", created: core.now() }, "child");
    assert.equal(await closeTask("worker", "T-9703"), "cancelled");
    assert.ok(existsSync(file("rejected", "T-9704")));
    assert.deepEqual(await restoreTask("worker", "T-9703"), { ok: true, state: "parked" });
    assert.equal(readDoc(file("waiting", "T-9703")).meta.wake_at, "2026-12-29T00:00:00Z");
    assert.ok(existsSync(file("inbox", "T-9704")));

    // The owner's words had woken the parent: its sub-task still comes back with it.
    writeDoc(file("inbox", "T-9710"), { id: "T-9710", title: "Woken parent", children: "T-9711", created: core.now() }, "parent");
    writeDoc(file("waiting", "T-9711"), { id: "T-9711", title: "Its child", parent: "T-9710", wake_at: "2026-12-29T00:00:00Z", created: core.now() }, "child");
    assert.equal(await closeTask("worker", "T-9710"), "cancelled");
    assert.ok(existsSync(file("rejected", "T-9711")));
    assert.deepEqual(await restoreTask("worker", "T-9710"), { ok: true, state: "inbox" });
    assert.ok(existsSync(file("waiting", "T-9711")));
    unlinkSync(file("inbox", "T-9710"));

    // A proposal an older version cancelled (it did not write down from where) goes on waiting for its yes.
    writeDoc(file("rejected", "T-9712"), { id: "T-9712", title: "Old proposal", source: "followup:T-9000", cancelled: core.now(), created: core.now() }, "proposal");
    assert.deepEqual(await restoreTask("worker", "T-9712"), { ok: true, state: "proposed" });
    unlinkSync(file("proposed", "T-9712"));

    // 4. Cancel from failed → restore returns to failed; cancel from active → restore returns to inbox with prior runs & requeue_note.
    writeDoc(file("failed", "T-9705"), { id: "T-9705", title: "Failed then cancelled", created: core.now() }, "work" + runLog);
    assert.equal(await closeTask("worker", "T-9705"), "cancelled");
    assert.deepEqual(await restoreTask("worker", "T-9705"), { ok: true, state: "failed" });
    assert.ok(existsSync(file("failed", "T-9705")));

    writeDoc(file("active", "T-9706"), { id: "T-9706", title: "Active then cancelled", claimed_by: "worker", started: core.now(), planned: "yes", cli: "claude", created: core.now() }, "work" + runLog);
    assert.equal(await closeTask("worker", "T-9706"), "cancelled");
    assert.deepEqual(await restoreTask("worker", "T-9706"), { ok: true, state: "inbox" });
    const restoredInbox = readDoc(file("inbox", "T-9706"));
    assert.equal(restoredInbox.meta.resumed, "yes");
    assert.match(restoredInbox.meta.requeue_note ?? "", /do not repeat work/);
    assert.ok(restoredInbox.body.includes("first run hit a snag"));
    assert.ok(!restoredInbox.body.includes("## Cancelled"));
    // ticking runs the restored task and keeps its prior run notes alongside the new run
    await tick(cfg, false);
    assert.ok(existsSync(file("done", "T-9706")));
    assert.ok(readDoc(file("done", "T-9706")).body.includes("first run hit a snag"));
    assert.ok(readDoc(file("done", "T-9706")).body.includes("finished on retry"));

    // 5. Unapproved proposal in rejected/ is NOT cancelled → restore refuses with error.
    writeDoc(file("rejected", "T-9707"), { id: "T-9707", title: "Unapproved", approval: "rejected:P-1", created: core.now() }, "proposal");
    assert.deepEqual(await restoreTask("worker", "T-9707"), { error: "not cancelled" });
    assert.ok(existsSync(file("rejected", "T-9707")));

    // Follow-ups beside a menu are written down; a rerun does not offer the same automation twice.
    const says = (r) => ({ ...cfg, clis: { claude: { command: [process.execPath, "-e", "console.log(" + JSON.stringify("\`\`\`json\\n" + JSON.stringify(r) + "\\n\`\`\`") + ")"] } } });
    writeDoc(file("inbox", "T-9720"), { id: "T-9720", title: "Look around", agent: "lead", cli: "claude", planned: "yes", created: core.now() }, "look");
    await tick(says({ status: "needs_decision", summary: "Next", items: [{ title: "Fix the checkout", prompt: "Fix it" }], followups: [{ title: "Rotate the leaked key", body: "It is in the public log" }] }), false);
    const noted = readDoc(file("blocked", "T-9720")).body;
    for (const part of ["Followups not created (the card already lists what to pick from)", "- **Rotate the leaked key**", "  It is in the public log"]) assert.ok(noted.includes(part), part);
    for (let i = 0; i < 2; i++) {
      writeDoc(file("inbox", "T-9721"), { id: "T-9721", title: "Check the shop", agent: "lead", cli: "claude", planned: "yes", created: core.now() }, "check");
      await tick(says({ status: "done", summary: "ok", followups: [{ title: "Check the shop every day", body: "Open it", every: "daily 08:00" }] }), false);
      assert.equal(core.list(P("tasks", "proposed")).length, 1);
    }

    // 6. A repo task records worktree changes at run end; a task without a repo leaves changes absent.
    assert.equal(finished.meta.changes, undefined);
    const repo = P("repo-src");
    mkdirSync(repo, { recursive: true });
    Bun.spawnSync(["git", "-C", repo, "init", "-q", "-b", "main"]);
    writeFileSync(repo + "/a.txt", "one\\n");
    Bun.spawnSync(["git", "-C", repo, "add", "."]);
    Bun.spawnSync(["git", "-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--no-gpg-sign", "-m", "init"]);
    const editAgent = 'require("node:fs").writeFileSync("a.txt", "one\\\\ntwo\\\\n");'
      + 'console.log("\`\`\`json\\\\n" + JSON.stringify({ status: "done", summary: "edited file" }) + "\\\\n\`\`\`");';
    const repoCfg = { ...cfg, resources: { workspace_dir: P("work") }, clis: { claude: { command: [process.execPath, "-e", editAgent] } } };
    writeDoc(file("inbox", "T-9708"), { id: "T-9708", title: "Edit repo", agent: "lead", cli: "claude", repo, planned: "yes", created: core.now() }, "edit");
    await tick(repoCfg, false);
    assert.ok(existsSync(file("done", "T-9708")));
    assert.deepEqual(JSON.parse(readDoc(file("done", "T-9708")).meta.changes), { files: 1, added: 1, removed: 0 });
    process.exit(0);
  `], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 90_000 });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}, 120_000);
