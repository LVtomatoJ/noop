import { expect, onTestFinished, test } from "bun:test";
import { appendFileSync, rmSync } from "node:fs";
import { openFollowups, sameFollowup } from "../src/cli";
import { newTask, P, type TaskOpts } from "../src/core";

// The inbox is shared with other suites. Remove only the task this test created.
function addFollowup(parent: string, request: TaskOpts & { title: string; body: string }) {
  const id = newTask(request.title, request.body, { ...request, source: `followup:${parent}` });
  onTestFinished(() => {
    for (const dir of ["inbox", "proposed"]) rmSync(P("tasks", dir, `${id}.md`), { force: true });
  });
  return id;
}

const open = [
  { id: "T-1", requires: "ios", title: "Check the app on iOS" },
  { id: "T-2", title: "Fix the app" },
];
const retry = { title: "Verify the iPhone app", requires: "ios" };

test("the same device check asked again by a rerun reuses the open followup", () => {
  expect(sameFollowup(open, retry)?.id).toBe("T-1");
  expect(sameFollowup(open, { ...retry, requires: " ios " })?.id).toBe("T-1");
  // Stored with the repo's cli tag appended by newTask.
  const withTool = [{ ...open[0]!, requires: "ios,cli:cargo" }];
  expect(sameFollowup(withTool, { ...retry, requires: "iOS" })?.id).toBe("T-1");
  const onPhoneHost = [{ ...open[0]!, requires: "ios,host:phone" }];
  expect(sameFollowup(onPhoneHost, { ...retry, requires: "host:phone,os:ios" })?.id).toBe("T-1");
});

test("another requirement, or a plain code followup, is a new task", () => {
  expect(sameFollowup(open, { ...retry, requires: "os:macos" })).toBeUndefined();
  expect(sameFollowup(open, { ...retry, requires: "" })).toBeUndefined();
});

test("a host pin does not conflate distinct engineering followups", () => {
  const parent = "T-900001";
  const request = {
    requires: "host:builder,docker",
    title: "Fix the dashboard\ntotals",
    repo: " acme/dashboard ",
    body: "Compare the daily totals.",
  };
  const id = addFollowup(parent, request);
  const [first] = openFollowups(parent);
  expect(first?.id).toBe(id);
  appendFileSync(first!.path, "\n\n## Run 2026-01-01T00:00:00Z · builder · codex\n**waiting** — waiting for a build\n");
  const children = openFollowups(parent);
  expect(sameFollowup(children, request)?.id).toBe(id);
  expect(sameFollowup(children, { ...request, title: "Backfill archive records" })).toBeUndefined();
  expect(sameFollowup(children, { ...request, repo: "acme/reports" })).toBeUndefined();
  expect(sameFollowup(children, { ...request, body: "Only check the monthly totals." })).toBeUndefined();
});

test("a new task with an explicit host matches an exact repeat on that host", () => {
  const parent = "T-900002";
  const request = { title: "Verify the migration", body: "Check the import.", host: "builder" };
  const id = addFollowup(parent, request);
  const children = openFollowups(parent);
  expect(sameFollowup(children, request)?.id).toBe(id);
  expect(sameFollowup(children, { ...request, host: "other-builder" })).toBeUndefined();
});
