import { describe, expect, test } from "bun:test";
import { mergePrompt, mergeRefusals, parsePrRef, type PrState } from "../src/merge";

const cfg = { gates: { agent_merge: ["huacnlee/omamail", "Huacnlee/Noop"] } };
const green: PrState = {
  state: "OPEN", isDraft: false, mergeable: "MERGEABLE", reviewDecision: null, headRefOid: "abc123def",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SKIPPED" },
    { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" },
  ],
};

describe("parsePrRef", () => {
  test("url, short form and number with repo", () => {
    expect(parsePrRef("https://github.com/huacnlee/omamail/pull/601")).toEqual({ repo: "huacnlee/omamail", number: 601 });
    expect(parsePrRef("huacnlee/noop#525")).toEqual({ repo: "huacnlee/noop", number: 525 });
    expect(parsePrRef("12", "longbridge/nsh")).toEqual({ repo: "longbridge/nsh", number: 12 });
    expect(parsePrRef("12")).toBeNull();
  });
});

describe("mergeRefusals", () => {
  test("listed repo with green CI is allowed, case-insensitively", () => {
    expect(mergeRefusals(cfg, "huacnlee/omamail", green)).toEqual([]);
    expect(mergeRefusals(cfg, "huacnlee/noop", green)).toEqual([]);
  });
  test("unlisted repos stay with the owner", () => {
    expect(mergeRefusals(cfg, "longbridge/nsh", green)[0]).toContain("not in [gates] agent_merge");
    expect(mergeRefusals({}, "huacnlee/omamail", green)[0]).toContain("empty");
    expect(mergeRefusals({ gates: { agent_merge: "huacnlee/omamail" } }, "huacnlee/omamail", green)).toEqual([]);
  });
  test("pending, failed or missing CI is refused", () => {
    const pending = { ...green, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: "" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", pending)).toEqual(["test is still running"]);
    const failed = { ...green, statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", failed)).toEqual(["test failure"]);
    const status = { ...green, statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }] };
    expect(mergeRefusals(cfg, "huacnlee/omamail", status)).toEqual(["ci is still running"]);
    expect(mergeRefusals(cfg, "huacnlee/omamail", { ...green, statusCheckRollup: [] })[0]).toContain("no CI checks");
    expect(mergeRefusals(cfg, "huacnlee/omamail", { ...green, mergeStateStatus: "BLOCKED" })[0]).toContain("branch protection");
  });
  test("closed, draft, conflicting or changes-requested PRs are refused", () => {
    const bad = { ...green, state: "MERGED", isDraft: true, mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED" };
    expect(mergeRefusals(cfg, "huacnlee/omamail", bad)).toHaveLength(4);
  });
});

test("prompt names the repos only when some are listed", () => {
  expect(mergePrompt({})).toBe("");
  expect(mergePrompt(cfg)).toContain("noop pr merge");
  expect(mergePrompt(cfg)).toContain("huacnlee/noop");
});
