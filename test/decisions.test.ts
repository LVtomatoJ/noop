// Judge shadow mode + learning loop: every routed decision records the judge's answer; owner answers score it.
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "../src/runner";
import { choice } from "../src/waits";

const W = mkdtempSync(join(tmpdir(), "hub-decisions-"));
let judgeReply: any = null;
const sent: string[] = [];
let drawn: unknown, items: unknown;
let lastOpts: Record<string, any> | undefined;
let onSent: (() => void) | undefined;
const realRunner = { ...(await import("../src/runner")) };
mock.module("../src/runner", () => ({ ...realRunner, ask: async () => judgeReply }));
const realNotify = { ...(await import("../src/notify")) };
mock.module("../src/notify", () => ({ ...realNotify, openDecisionIds: () => new Set<string>(), pollReplies: async () => [], notify: async (t: string, _: unknown, o?: Record<string, any>) => { sent.push(t); drawn = o?.blocks; items = o?.items; lastOpts = o; onSent?.(); return ["test"]; } }));

let core: typeof import("../src/core"), dec: typeof import("../src/decisions"), auto: typeof import("../src/autonomy");
beforeAll(async () => {
  process.env.HUB_DATA ||= join(W, "data"); // test/preload.ts normally sets a temp dir already
  process.env.HUB_SYNC = "local";
  core = await import("../src/core");
  if (!core.DATA.startsWith(tmpdir())) throw new Error(`DATA=${core.DATA} is not a temp dir; refusing to touch real data`);
  for (const d of ["decisions/open", "decisions/closed"]) rmSync(core.P(d), { recursive: true, force: true });
  rmSync(core.P("memory", "lessons.md"), { force: true });
  dec = await import("../src/decisions");
  auto = await import("../src/autonomy");
  for (const d of ["decisions/open", "decisions/closed", "tasks/blocked", "tasks/inbox", "memory", "journal", "logs/runs"])
    mkdirSync(join(core.DATA, d), { recursive: true });
});
afterAll(() => { // the data dir is shared with every other test file: leave the clean slate beforeAll took
  mock.module("../src/runner", () => realRunner);
  mock.module("../src/notify", () => realNotify);
  for (const d of ["decisions/open", "decisions/closed"]) rmSync(core.P(d), { recursive: true, force: true });
  rmSync(W, { recursive: true, force: true });
});

const cfg = { judge: { enabled: true } } as any; // autonomy level defaults to onboarding → shadow mode
const open = (rec = "A", question = "Merge?") => dec.openDecision({ id: "T-0001", agent: "lead" }, { status: "blocked", summary: "ctx", question, recommendation: rec, options: ["A: merge", "B: wait"] } as any, "h");
const closed = (id: string) => core.readDoc(core.P("decisions", "closed", `${id}.md`)).meta;
const lessons = () => (existsSync(core.P("memory", "lessons.md")) ? readFileSync(core.P("memory", "lessons.md"), "utf8") : "");

test("judge hold is still recorded and scored against the owner", async () => {
  judgeReply = { verdict: "hold", answer: "B: wait", reason: "release gate" };
  const id = open("A");
  await dec.routeDecision(id, cfg, "h");
  const o = core.readDoc(core.P("decisions", "open", `${id}.md`)).meta;
  expect(o.shadow_verdict).toBe("hold");
  expect(o.shadow_answer).toBe("B: wait");
  // the card: the question, the agent's account, its recommendation; never the judge's reason for asking
  expect(sent.at(-1)).toContain("Merge?");
  expect(sent.at(-1)).toContain("建议：*A*");
  expect(sent.at(-1)).not.toContain("release gate");
  dec.closeDecision(id, "B", "owner(chat)");
  expect(closed(id).shadow_agree).toBe("yes");
  // owner chose differently from the agent's recommendation → lesson appended (precedents() lists it too)
  expect(closed(id).overrode_recommendation).toBe("yes");
  expect(lessons()).toContain(`${id} [lead]`);
  expect(core.precedents()).toContain(`${id} [lead] Q: Merge?`);
});

test("shadow decided verdict feeds judgeAccuracy; agreeing with the recommendation adds no lesson", async () => {
  judgeReply = { verdict: "decided", answer: "A", reason: "precedent", cite: "D-0001" };
  const before = lessons();
  const id = open("A");
  await dec.routeDecision(id, cfg, "h");
  expect(existsSync(core.P("decisions", "open", `${id}.md`))).toBe(true); // onboarding: still asks the owner
  dec.closeDecision(id, "A: merge", "owner(cli@h)");
  expect(closed(id).shadow_verdict).toBe("decided");
  expect(closed(id).shadow_agree).toBe("yes");
  expect(lessons()).toBe(before);
  const acc = auto.judgeAccuracy();
  expect(acc.samples).toBe(2);
  expect(acc.would_decide).toBe(1);
  expect(acc.scored).toBe(2); // the held decision is scored too
  expect(acc.agreed).toBe(2);
});

test("judge failure is recorded as error; judge auto-decision keeps its shadow fields and is not self-scored", async () => {
  judgeReply = null;
  const id = open();
  await dec.routeDecision(id, cfg, "h");
  expect(core.readDoc(core.P("decisions", "open", `${id}.md`)).meta.shadow_verdict).toBe("error");
  dec.closeDecision(id, "B", "owner(chat)");
  expect(closed(id).shadow_agree).toBeUndefined();

  judgeReply = { verdict: "decided", answer: "A", reason: "precedent" };
  const id2 = open("A", "Which fix?"); // merge cards are always held (rule D), so a non-merge card
  await dec.routeDecision(id2, { ...cfg, autonomy: { level: "trusted" } }, "h");
  expect(closed(id2).answered_by).toBe("judge");
  expect(closed(id2).shadow_verdict).toBe("decided");
  expect(closed(id2).shadow_agree).toBeUndefined();
});

test("choice() normalises option answers", () => {
  expect(choice("B: wait")).toBe("B");
  expect(choice(" a ")).toBe("A");
  expect(choice("1, 3")).toBe("1,3");
  expect(choice("Approve it")).toBe("approve it");
});

test("linkRefs expands a task repository even without a HOME variable", () => {
  const file = core.P("tasks", "inbox", "T-ref-7812.md");
  const home = process.env.HOME;
  const git = spyOn(Bun, "spawnSync").mockReturnValue({ stdout: Buffer.from("https://github.com/example/project.git") } as ReturnType<typeof Bun.spawnSync>);
  try {
    delete process.env.HOME;
    core.writeDoc(file, { id: "T-ref-7812", repo: "~" }, "");
    expect(dec.linkRefs("PR #23", "T-ref-7812")).toBe("PR [#23](https://github.com/example/project/pull/23)");
    expect(git.mock.calls[0][0]).toEqual(["git", "-C", homedir(), "remote", "get-url", "origin"]);
  } finally {
    git.mockRestore();
    if (home !== undefined) process.env.HOME = home;
    rmSync(file, { force: true });
  }
});

test("linkRefs links PR references using the repositories the decision mentions", () => {
  const opts = "A: squash 合并 https://github.com/longbridge/nsh/pull/747 — 发布";
  expect(dec.linkRefs("合并 nsh #747 吗？", undefined, opts)).toBe("合并 [nsh#747](https://github.com/longbridge/nsh/pull/747) 吗？");
  expect(dec.linkRefs("见 PR #747", undefined, opts)).toBe("见 PR [#747](https://github.com/longbridge/nsh/pull/747)");
  expect(dec.linkRefs("改 a/b#3", undefined, "")).toBe("改 [a/b#3](https://github.com/a/b/pull/3)");
  // an unknown repository, an existing link and no repository at all stay as they are
  expect(dec.linkRefs("见 other#3 与 [#9](u)", undefined, opts)).toBe("见 other#3 与 [#9](u)");
  expect(dec.linkRefs("见 #5", undefined, "")).toBe("见 #5");
});

test("ignoring a question closes it without a lesson and hands the call back to the agent", async () => {
  judgeReply = { verdict: "hold", reason: "owner call" };
  const before = lessons();
  const id = open("A");
  core.writeDoc(core.P("tasks", "blocked", "T-0001.md"), { id: "T-0001", title: "t" }, "body");
  expect(dec.ignoreDecision(id, "owner(chat)")).toBe(true);
  expect(closed(id).ignored).toBe("yes");
  expect(closed(id).overrode_recommendation).toBeUndefined();
  expect(lessons()).toBe(before);
  expect(existsSync(core.P("tasks", "blocked", "T-0001.md"))).toBe(false);
  expect(existsSync(core.P("tasks", "rejected", "T-0001.md"))).toBe(false);
  const t = core.readDoc(core.P("tasks", "inbox", "T-0001.md"));
  expect(t.meta.gate_override).toBeUndefined();
  expect(t.body).toContain("NOT a rejection");
  expect(dec.ignoreDecision(id, "owner(chat)")).toBe(false);
});

test("D: the judge never answers a merge card, even when allowed to decide", async () => {
  judgeReply = { verdict: "decided", answer: "A", reason: "precedent", cite: "D-0107" };
  sent.length = 0;
  const id = dec.openDecision({ id: "T-0002", agent: "reviewer" }, { status: "needs_decision", summary: "https://github.com/huacnlee/omamail/pull/457 fixes x",
    question: "现在合并 omamail #457 吗？", recommendation: "A", options: ["A: merge", "B: wait"] } as any, "h");
  await dec.routeDecision(id, { judge: { enabled: true }, autonomy: { level: "trusted" } } as any, "h");
  expect(existsSync(core.P("decisions", "open", `${id}.md`))).toBe(true);
  expect(sent.at(-1)!.split("\n")[0]).toBe("https://github.com/huacnlee/omamail/pull/457 需要你点合并");
});

test.each(["decided", "sent_back"] as const)("an owner approval card stays open when the judge returns %s", async (verdict) => {
  judgeReply = { verdict, answer: "A", reason: "precedent" };
  const task = { id: "T-owner-approval-test", agent: "lead" };
  const result: Result = { status: "needs_decision", summary: "The new build is ready for rollout.",
    question: "Switch the running service to the new build?", recommendation: "A",
    options: ["A: switch the build", "B: wait"], owner_approval_required: true };
  const id = dec.openDecision(task, result, "h");
  const refreshed = { ...result, owner_approval_required: undefined };
  expect(dec.openDecision(task, refreshed, "h")).toBe(id);
  await dec.routeDecision(id, { judge: { enabled: true }, autonomy: { level: "assisted" } } as any, "h");

  const pending = core.P("decisions", "open", `${id}.md`);
  expect(existsSync(pending)).toBe(true);
  expect(core.readDoc(pending).meta.shadow_verdict).toBe(verdict);
  expect(sent.at(-1)).toContain("Switch the running service to the new build?");
  expect(existsSync(core.P("decisions", "closed", `${id}.md`))).toBe(false);
  dec.closeDecision(id, "A", "owner(chat)");
  expect(closed(id).answered_by).toBe("owner(chat)");
});

test("D: the judge does not answer a neutral question with an option that merges a PR", async () => {
  const trusted = { judge: { enabled: true }, autonomy: { level: "trusted" } } as any;
  const ask = async (answer: string) => {
    judgeReply = { verdict: "decided", answer, reason: "precedent", cite: "D-0001" };
    const id = dec.openDecision({ id: "T-0003", agent: "lead" }, { status: "needs_decision", summary: "ctx", question: "#75 怎么处理？", recommendation: "A",
      options: ["A: 现在合并 https://github.com/o/r/pull/75 — 不发布新版本", "B: 先不合并 https://github.com/o/r/pull/75 — 继续用 NSH 0.10"] } as any, "h");
    await dec.routeDecision(id, trusted, "h");
    return existsSync(core.P("decisions", "open", `${id}.md`)); // still open: held for the owner
  };
  expect(await ask("A")).toBe(true);
  expect(await ask("现在合并 https://github.com/o/r/pull/75")).toBe(true); // the option's text without its letter
  expect(await ask("B")).toBe(false);
});

test("followups of an owner-answered idle menu count as the owner's pick; a skipped or judged menu does not", () => {
  const menuTask = (tid: string) => {
    const id = dec.openDecision({ id: tid, agent: "chief-of-staff", kind: "menu" }, { status: "needs_decision", summary: "idle", question: "Which next actions?", recommendation: "1", options: ["1. a", "2. b"] } as any, "h");
    core.writeDoc(core.P("tasks", "blocked", `${tid}.md`), { id: tid, agent: "chief-of-staff", kind: "menu", source: "idle", decision: id }, "menu");
    return id;
  };
  const resumed = (tid: string) => core.readDoc(core.P("tasks", "inbox", `${tid}.md`)).meta;
  dec.closeDecision(menuTask("T-0301"), "all", "owner(chat)");
  expect(dec.ownerPickedMenu(resumed("T-0301"))).toBe(true);
  dec.ignoreDecision(menuTask("T-0302"), "owner(chat)");
  expect(dec.ownerPickedMenu(resumed("T-0302"))).toBe(false);
  dec.closeDecision(menuTask("T-0303"), "1", "judge");
  expect(dec.ownerPickedMenu(resumed("T-0303"))).toBe(false);
  expect(dec.ownerPickedMenu({ id: "T-0304", kind: "menu" })).toBe(false); // first run: nothing answered yet
});

test("a task that asks twice refreshes its card instead of opening a second one", async () => {
  const r = { status: "needs_decision", summary: "ctx", question: "Which CIDR?", recommendation: "1", options: ["1: fill it", "2: skip"] } as any;
  const first = dec.openDecision({ id: "T-0008", agent: "chief-of-staff", kind: "menu" }, r, "h");
  const again = dec.openDecision({ id: "T-0008", agent: "chief-of-staff", kind: "menu" }, { ...r, question: "W8 verified, which CIDR?" }, "h");
  expect(again).toBe(first);
  const open = core.list(core.P("decisions", "open")).filter((p) => core.readDoc(p).meta.task === "T-0008");
  expect(open.length).toBe(1);
  expect(core.readDoc(open[0]).meta.question).toBe("W8 verified, which CIDR?");
});

test("a different task still gets its own card", () => {
  const r = { status: "needs_decision", summary: "ctx", question: "Merge?", recommendation: "A", options: ["A: merge", "B: wait"] } as any;
  const a = dec.openDecision({ id: "T-0010", agent: "lead" }, r, "h");
  const b = dec.openDecision({ id: "T-0011", agent: "lead" }, r, "h");
  expect(a).not.toBe(b);
});

test("a routine that re-asks its standing question refreshes one card and lists both runs", () => {
  const r = (summary: string) => ({ status: "needs_decision", summary, question: "焦点文件改哪几项？", recommendation: "1", options: ["1. a", "2. b"] }) as any;
  const first = dec.openDecision({ id: "T-0012", agent: "chief-of-staff", source: "routine:focus-check" }, r("week 1"), "h");
  const again = dec.openDecision({ id: "T-0013", agent: "chief-of-staff", source: "routine:focus-check" }, r("week 2, new evidence"), "h");
  expect(again).toBe(first);
  const card = core.readDoc(core.P("decisions", "open", `${first}.md`)).meta;
  expect(card.tasks).toBe("T-0012,T-0013");
  expect(card.source).toBe("routine:focus-check");
  expect(card.question).toBe("焦点文件改哪几项？");
  expect(core.readDoc(core.P("decisions", "open", `${first}.md`)).body).toContain("week 2, new evidence");
});

test("cards opened before the source was stored are matched through their task", () => {
  core.writeDoc(core.P("tasks", "blocked", "T-0020.md"), { id: "T-0020", agent: "ops-watcher", source: "routine:security-check" }, "scan 1");
  const old = dec.openDecision({ id: "T-0020", agent: "ops-watcher", source: "routine:security-check" }, { status: "needs_decision", summary: "scan 1", question: "修复高风险？", recommendation: "A", options: ["A: fix", "B: accept"] } as any, "h");
  // D-0201 was written before the card recorded `source`: drop it, as the older code would have.
  const path = core.P("decisions", "open", `${old}.md`);
  const { meta, body } = core.readDoc(path);
  core.writeDoc(path, { ...meta, source: undefined }, body);
  const neu = dec.openDecision({ id: "T-0021", agent: "ops-watcher", source: "routine:security-check" }, { status: "needs_decision", summary: "scan 2", question: "修复高风险?", recommendation: "A", options: ["A: fix", "B: accept"] } as any, "h");
  expect(neu).toBe(old);
  expect(core.readDoc(path).meta.tasks).toBe("T-0020,T-0021");
});

test("the same question from a different routine still gets its own card", () => {
  const r = { status: "needs_decision", summary: "ctx", question: "Merge?", recommendation: "A", options: ["A: merge", "B: wait"] } as any;
  const a = dec.openDecision({ id: "T-0014", agent: "lead", source: "routine:triage-inbound" }, r, "h");
  const b = dec.openDecision({ id: "T-0015", agent: "lead", source: "routine:own-prs-ci" }, r, "h");
  expect(a).not.toBe(b);
});

test("the same routine asking a different question still gets its own card", () => {
  const q = (question: string) => ({ status: "needs_decision", summary: "ctx", question, recommendation: "A", options: ["A: yes", "B: no"] }) as any;
  const a = dec.openDecision({ id: "T-0016", agent: "architect", source: "routine:evolve" }, q("清理记忆吗？"), "h");
  const b = dec.openDecision({ id: "T-0017", agent: "architect", source: "routine:evolve" }, q("合并这个补丁吗？"), "h");
  expect(a).not.toBe(b);
});

test("a fresh menu card closes the older unanswered one and parks its idle task", () => {
  const r = (q: string) => ({ status: "needs_decision", summary: "idle", question: q, recommendation: "1", options: ["1. a", "2. b"] }) as any;
  core.writeDoc(core.P("tasks", "blocked", "T-0401.md"), { id: "T-0401", agent: "chief-of-staff", kind: "menu", source: "idle" }, "old menu");
  const old = dec.openDecision({ id: "T-0401", agent: "chief-of-staff", kind: "menu" }, r("What next?"), "h");
  const neu = dec.openDecision({ id: "T-0402", agent: "chief-of-staff", kind: "menu" }, r("What next?"), "h");
  expect(existsSync(core.P("decisions", "open", `${old}.md`))).toBe(false);
  expect(closed(old).answer).toBe("superseded (refreshed)");
  expect(closed(old).answered_by).toBe("system");
  expect(existsSync(core.P("decisions", "open", `${neu}.md`))).toBe(true);
  expect(existsSync(core.P("tasks", "blocked", "T-0401.md"))).toBe(false);
  expect(core.readDoc(core.P("tasks", "rejected", "T-0401.md")).meta.approval).toBe("superseded:T-0402");
});

import { chosenOptions } from "../src/decisions";
test("chosenOptions quotes the picked option text (D-1180)", () => {
  const opts = "A: 不接受，回复作者在应用侧实现 — 不新增公开 API | B: 接受这个 API — 长期兼容 | C: 只接受部分平台";
  expect(chosenOptions(opts, "A")).toContain("> A: 不接受");
  expect(chosenOptions(opts, "A")).not.toContain("B: 接受");
  expect(chosenOptions(opts, "随便改改")).toBe("");
  expect(chosenOptions("1: x | 2: y | 3: z", "1,3")).toContain("> 3: z");
});

test("amendDecision updates the closed decision record, shadow score, and precedents", async () => {
  judgeReply = { verdict: "hold", answer: "A", reason: "scope call" };
  core.writeDoc(core.P("tasks", "blocked", "T-0501.md"), { id: "T-0501", agent: "lead" }, "ship acme/core-api change");
  const id = dec.openDecision(
    { id: "T-0501", agent: "lead" },
    { status: "needs_decision", summary: "ctx", question: "Ship approach A or B for acme/core-api?", recommendation: "A", options: ["A: keep simple path", "B: full rewrite"] } as any,
    "h",
  );
  await dec.routeDecision(id, cfg, "h");
  dec.closeDecision(id, "B", "owner(chat)");
  expect(closed(id).answer).toBe("B");
  expect(closed(id).shadow_agree).toBe("no");
  expect(closed(id).overrode_recommendation).toBe("yes");
  expect(core.precedents()).toContain(`${id} [lead] Q: Ship approach A or B for acme/core-api?\n  → **B**`);

  const tid = dec.amendDecision(id, "A", "owner(chat)");
  expect(tid).toBe("T-0501");
  expect(closed(id).answer).toBe("A");
  expect(closed(id).shadow_agree).toBe("yes");
  expect(closed(id).overrode_recommendation).toBeUndefined();
  expect(closed(id).amended).toBe("yes");
  const closedBody = core.readDoc(core.P("decisions", "closed", `${id}.md`)).body;
  expect(closedBody).toContain("## Answer (owner(chat))\nB");
  expect(closedBody).toContain("## Owner correction (owner(chat))\nA");
  expect(core.precedents()).toContain(`${id} [lead] Q: Ship approach A or B for acme/core-api?\n  → **A**`);
  expect(core.precedents()).not.toContain(`${id} [lead] Q: Ship approach A or B for acme/core-api?\n  → **B**`);
  const taskBody = core.readDoc(core.P("tasks", "inbox", "T-0501.md")).body;
  expect(taskBody).toContain("> A: keep simple path");

  // Amending from recommendation A to non-recommendation B flips shadow_agree and overrode_recommendation back
  expect(dec.amendDecision(id, "B", "owner(chat)")).toBe("T-0501");
  expect(closed(id).answer).toBe("B");
  expect(closed(id).shadow_agree).toBe("no");
  expect(closed(id).overrode_recommendation).toBe("yes");

  // Non-owner amendment clears stale owner scoring fields instead of leaving retracted values
  expect(dec.amendDecision(id, "A", "system")).toBe("T-0501");
  expect(closed(id).answer).toBe("A");
  expect(closed(id).shadow_agree).toBeUndefined();
  expect(closed(id).overrode_recommendation).toBeUndefined();
});

test("amendDecision clears ignored flag and updates closed card when task is active", () => {
  core.writeDoc(core.P("tasks", "blocked", "T-0503.md"), { id: "T-0503", agent: "lead" }, "check api");
  const id = dec.openDecision(
    { id: "T-0503", agent: "lead" },
    { status: "needs_decision", summary: "ctx", question: "Proceed?", recommendation: "A", options: ["A: go", "B: stop"] } as any,
    "h",
  );
  dec.ignoreDecision(id, "owner(chat)");
  expect(closed(id).ignored).toBe("yes");
  // Simulate task already claimed into active when owner corrects
  core.writeDoc(core.P("tasks", "active", "T-0503.md"), { id: "T-0503", agent: "lead" }, "running");
  rmSync(core.P("tasks", "inbox", "T-0503.md"));
  expect(dec.amendDecision(id, "A", "owner(chat)")).toBe("T-0503");
  expect(closed(id).answer).toBe("A");
  expect(closed(id).ignored).toBeUndefined();
  expect(closed(id).amended).toBe("yes");
  expect(core.readDoc(core.P("tasks", "active", "T-0503.md")).body).toContain("> A: go");
});

test("amendDecision leaves closed card untouched when the task is missing", () => {
  const id = dec.openDecision(
    { id: "T-0502", agent: "lead" },
    { status: "needs_decision", summary: "ctx", question: "Missing task?", recommendation: "A", options: ["A: yes", "B: no"] } as any,
    "h",
  );
  dec.closeDecision(id, "A", "owner(chat)");
  expect(dec.amendDecision(id, "B", "owner(chat)")).toBeNull();
  expect(closed(id).answer).toBe("A");
  expect(closed(id).amended).toBeUndefined();
});

test("a card answered while its message goes out stays closed", async () => {
  judgeReply = { verdict: "hold", reason: "taste" };
  const id = open("A");
  onSent = () => dec.closeDecision(id, "B", "owner(chat)");
  try { await dec.routeDecision(id, cfg, "h"); } finally { onSent = undefined; }
  expect(existsSync(core.P("decisions", "open", `${id}.md`))).toBe(false);
  expect(closed(id).answer).toBe("B");
});

test("the owner reads all of the agent's account, headings included", async () => {
  judgeReply = { verdict: "hold", reason: "taste" };
  const id = dec.openDecision({ id: "T-0601", agent: "noob" }, { status: "needs_decision", summary: "Small change.\n\n## Options\nB waits.\n\n## Risk\nIt drops a column.", question: "Migrate?", recommendation: "A", options: ["A: yes", "B: no"] }, "h");
  await dec.routeDecision(id, cfg, "h");
  expect(sent.at(-1)).toContain("It drops a column.");
  expect(sent.at(-1)).not.toContain("- A: yes"); // the options are the card's buttons
});

test("a card carries what the agent wants drawn, and a refreshed one none of the old", async () => {
  judgeReply = { verdict: "hold", reason: "taste" };
  const bars = { type: "bars", items: [{ label: "a", value: 1 }, { label: "b", value: 2 }] } as const;
  const ask = (blocks?: any) => dec.openDecision({ id: "T-0602", agent: "noob" }, { status: "needs_decision", summary: "ctx", question: "Which?", options: ["A: a", "B: b"], blocks }, "h");
  const id = ask([bars]);
  await dec.routeDecision(id, cfg, "h");
  expect(drawn).toEqual([bars]);
  expect(sent.at(-1)).not.toContain("bars"); // the other channels get the words alone
  expect(ask()).toBe(id);
  await dec.routeDecision(id, cfg, "h");
  expect(drawn).toEqual([]);
  // the file may come from another machine
  const p = core.P("decisions", "open", `${id}.md`), { meta, body } = core.readDoc(p);
  core.writeDoc(p, { ...meta, blocks: '[{"type":"next","items":["Merge it"]}, {' }, body);
  await dec.routeDecision(id, cfg, "h");
  expect(drawn).toEqual([]);
});

test("the idle menu sends validated items to the app and the same choices in numbered text", async () => {
  const id = dec.openDecision({ id: "T-0310", kind: "menu", source: "idle" }, { status: "needs_decision", summary: "Next", items: [
    { title: "Check links", why: "Two links broke.", every: "daily 08:00", prompt: "Check the links and report failures." },
    { title: "Ship notes", why: "The release is ready.", every: "0m" },
  ] }, "studio");
  await dec.routeDecision(id, { autonomy: { level: "autonomous" } }, "studio", { verdict: "decided", answer: "all", reason: "test" });
  expect(JSON.parse(JSON.stringify(items))).toEqual([
    { n: 1, title: "Check links", why: "Two links broke.", every: "daily 08:00" },
    { n: 2, title: "Ship notes", why: "The release is ready." },
  ]);
  expect(sent.at(-1)).toContain("1. Check links");
  expect(sent.at(-1)).toContain("daily 08:00");
  expect(sent.at(-1)).toContain("2. Ship notes");
  expect(sent.at(-1)).not.toContain("0m");
  expect(sent.at(-1)).not.toContain("1,3");
  expect(existsSync(core.P("decisions/open", `${id}.md`))).toBe(true);
});

test("similar settled owner decisions attach to a held card (best first, max 3), and near misses return none", async () => {
  for (const d of ["decisions/open", "decisions/closed"]) rmSync(core.P(d), { recursive: true, force: true });
  mkdirSync(core.P("decisions", "open"), { recursive: true });
  mkdirSync(core.P("decisions", "closed"), { recursive: true });
  const put = (id: string, meta: Record<string, string>) => core.writeDoc(core.P("decisions", "closed", `${id}.md`), { id, ...meta }, "");
  // owner-answered matches (EN + ZH), plus answers by judge/system/ignored/proposals/menu that must stay out
  put("D-0010", { question: "Merge the fix of the flaky checkout test?", options: "A: Merge it | B: Close it and look for the cause", answer: "B", answered_by: "owner(app)", answered: "2026-12-20T10:00:00Z" });
  put("D-0011", { question: "Merge the flaky login test fix?", options: "A: Merge it | B: Wait", answer: "A", answered_by: "owner(chat)", answered: "2026-12-21T10:00:00Z" });
  put("D-0012", { question: "Flaky login test timeout fix — merge now?", options: "A: Merge it | B: Retry", answer: "A", answered_by: "owner(chat)", answered: "2026-12-22T10:00:00Z" });
  put("D-0013", { question: `Flaky login test fix ${"with very long details ".repeat(10)}?`, options: "A: Yes | B: No", answer: "A", answered_by: "owner(chat)", answered: "2026-12-19T10:00:00Z" });
  put("D-0014", { question: "Merge PR #42 (flaky login test fix)?", options: "A: Merge | B: Wait", answer: "A", answered_by: "judge", answered: "2026-12-23T10:00:00Z" });
  put("D-0015", { question: "Merge PR #42 (flaky login test fix)?", options: "A: Merge | B: Wait", answer: "忽略", ignored: "yes", answered_by: "owner(chat)", answered: "2026-12-23T10:00:00Z" });
  put("D-0016", { question: "Merge PR #42 (flaky login test fix)?", options: "A: Merge | B: Wait", answer: "superseded", answered_by: "system", superseded_by: "D-0017", answered: "2026-12-23T10:00:00Z" });
  put("P-0001", { kind: "proposals", question: "Merge PR #42 (flaky login test fix)?", answer: "all", answered_by: "owner(chat)", answered: "2026-12-23T10:00:00Z" });
  put("D-0018", { kind: "menu", question: "Merge PR #42 (flaky login test fix)?", answer: "1", answered_by: "owner(chat)", answered: "2026-12-23T10:00:00Z" });
  put("D-0020", { question: "合并结账测试的修复吗？", options: "A: 合并 | B: 关掉，先找原因", answer: "B", answered_by: "owner(app)", answered: "2026-12-20T10:00:00Z" });
  put("D-0021", { question: "现在合并这个 PR 吗？修复登录超时", options: "A: 合并 | B: 等等", answer: "A", answered_by: "owner(chat)", answered: "2026-12-20T10:00:00Z" });
  put("D-0022", { question: "Rotate the Stripe webhook secret?", options: "A: Rotate | B: Keep", answer: "A", answered_by: "owner(chat)", answered: "2026-12-20T10:00:00Z" });
  put("D-0023", { question: "把测试数据库迁到新主机吗？", options: "A: 迁移 | B: 暂缓", answer: "B", answered_by: "owner(chat)", answered: "2026-12-20T10:00:00Z" });

  judgeReply = { verdict: "hold", reason: "taste" };
  const id = dec.openDecision({ id: "T-0701", agent: "noob" }, { status: "needs_decision", summary: "ctx",
    question: "Merge PR #42 (flaky login test fix)?", recommendation: "A", options: ["A: Merge it", "B: Wait"] }, "h");
  await dec.routeDecision(id, cfg, "h");
  expect(existsSync(core.P("decisions", "open", `${id}.md`))).toBe(true); // informs only, never answers
  expect(lastOpts?.similar?.length).toBe(3);
  expect(lastOpts?.similar?.map((s: any) => s.id)).toEqual(["D-0011", "D-0012", "D-0010"]);
  expect(lastOpts?.similar?.[2]).toEqual({ id: "D-0010", question: "Merge the fix of the flaky checkout test?", answer: "B: Close it and look for the cause", at: "2026-12-20T10:00:00Z" });

  // Chinese match + ranking + question truncation
  const zhId = dec.openDecision({ id: "T-0702", agent: "noob" }, { status: "needs_decision", summary: "ctx",
    question: "合并 PR #42（登录测试修复）吗？", options: ["A: 合并", "B: 等等"] }, "h");
  await dec.routeDecision(zhId, cfg, "h");
  expect(lastOpts?.similar?.map((s: any) => s.id)).toEqual(["D-0020", "D-0021"]);
  expect(lastOpts?.similar?.[0]).toEqual({ id: "D-0020", question: "合并结账测试的修复吗？", answer: "B: 关掉，先找原因", at: "2026-12-20T10:00:00Z" });
  const { similarDecisions } = await import("../src/recall");
  const longHit = similarDecisions(`Flaky login test fix ${"with very long details ".repeat(10)}?`).find((s) => s.id === "D-0013");
  expect(longHit?.question.length).toBeLessThanOrEqual(140);
  expect(longHit?.question.endsWith("…")).toBe(true);

  // Near misses: boilerplate merge cards, single shared word, generic question, unrelated ZH DB card
  for (const miss of [
    "Merge PR #99 (update footer colors)?",
    "Merge PR #99 to fix the footer alignment?",
    "现在合并这个 PR 吗？更新页脚颜色",
    "Add a new pricing tier in Stripe?",
    "清理生产数据库的旧日志表吗？",
    "Merge?",
  ]) expect(similarDecisions(miss)).toEqual([]);

  // No matches or menu card → similar omitted
  const missId = dec.openDecision({ id: "T-0703", agent: "noob" }, { status: "needs_decision", summary: "ctx",
    question: "Add a new pricing tier in Stripe?", options: ["A: Yes", "B: No"] }, "h");
  await dec.routeDecision(missId, cfg, "h");
  expect(lastOpts?.similar).toBeUndefined();
  const menuId = dec.openDecision({ id: "T-0704", agent: "noob", kind: "menu" }, { status: "needs_decision", summary: "idle",
    question: "Merge PR #42 (flaky login test fix)?", options: ["1. a"] }, "h");
  await dec.routeDecision(menuId, cfg, "h");
  expect(lastOpts?.similar).toBeUndefined();
});

test("a decision of an urgent task goes out with priority urgent; normal tasks and menus do not", async () => {
  judgeReply = { verdict: "hold", reason: "owner call" };
  const normal = dec.openDecision({ id: "T-0801", agent: "noob", priority: "high" }, { status: "needs_decision", summary: "ctx",
    question: "Deploy docs?", options: ["A: Yes", "B: No"] }, "h");
  await dec.routeDecision(normal, cfg, "h");
  expect(lastOpts?.priority).toBeUndefined();

  // urgent recorded on the task when opened
  const urgent = dec.openDecision({ id: "T-0802", agent: "noob", priority: "urgent" }, { status: "needs_decision", summary: "ctx",
    question: "Roll back production?", options: ["A: Roll back", "B: Keep"] }, "h");
  await dec.routeDecision(urgent, cfg, "h");
  expect(lastOpts?.priority).toBe("urgent");

  // or raised to urgent on the blocked task file before routing
  core.writeDoc(core.P("tasks", "blocked", "T-0803.md"), { id: "T-0803", agent: "noob", priority: "urgent" }, "outage");
  const raised = dec.openDecision({ id: "T-0803", agent: "noob" }, { status: "needs_decision", summary: "ctx",
    question: "Fail over database?", options: ["A: Yes", "B: No"] }, "h");
  await dec.routeDecision(raised, cfg, "h");
  expect(lastOpts?.priority).toBe("urgent");

  // menus never carry urgent priority
  const menu = dec.openDecision({ id: "T-0804", agent: "noob", kind: "menu", priority: "urgent" }, { status: "needs_decision", summary: "idle",
    question: "What next?", options: ["1. a"] }, "h");
  await dec.routeDecision(menu, cfg, "h");
  expect(lastOpts?.priority).toBeUndefined();
  rmSync(core.P("tasks", "blocked", "T-0803.md"), { force: true });
});
