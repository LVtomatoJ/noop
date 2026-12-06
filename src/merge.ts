// `noop pr merge`: the only way an agent merges a PR without an owner card.
// `gh pr merge` stays hard-gated for every repo (gates.ts). The owner lists the repos whose green PRs agents may merge
// in config.toml `[gates] agent_merge = ["owner/repo", …]`; this command checks the repo and the PR in code, then
// merges pinned to the head SHA it checked. Repos not listed (e.g. longbridge/nsh) still need an owner decision.
import type { Cfg } from "./core";

export type PrState = {
  state: string;
  isDraft: boolean;
  mergeable: string; // MERGEABLE | CONFLICTING | UNKNOWN
  mergeStateStatus?: string; // BLOCKED when a required check or review is missing, even if every reported check is green
  reviewDecision: string | null;
  headRefOid: string;
  statusCheckRollup: { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string }[];
};

export const agentMergeRepos = (cfg: Cfg): string[] =>
  [cfg.gates?.agent_merge ?? []].flat().map((r) => String(r).trim().toLowerCase()).filter(Boolean);

/** `https://github.com/o/r/pull/12`, `o/r#12`, or `12` with `-R o/r`. */
export function parsePrRef(ref: string, repo?: string): { repo: string; number: number } | null {
  const url = ref.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i);
  if (url) return { repo: url[1].toLowerCase(), number: Number(url[2]) };
  const short = ref.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (short) return { repo: short[1].toLowerCase(), number: Number(short[2]) };
  if (/^\d+$/.test(ref) && repo && /^[\w.-]+\/[\w.-]+$/.test(repo)) return { repo: repo.toLowerCase(), number: Number(ref) };
  return null;
}

const GREEN = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** Every reason the PR may not be merged by an agent; empty = allowed. Pure, so it is tested without GitHub. */
export function mergeRefusals(cfg: Cfg, repo: string, pr: PrState | null): string[] {
  const allowed = agentMergeRepos(cfg);
  if (!allowed.includes(repo.toLowerCase()))
    return [`${repo} is not in [gates] agent_merge (${allowed.join(", ") || "empty"}): the owner merges it, ask with needs_decision`];
  if (!pr) return ["could not read the PR"];
  const why: string[] = [];
  if (pr.state !== "OPEN") why.push(`PR is ${pr.state}`);
  if (pr.isDraft) why.push("PR is a draft");
  if (pr.mergeable === "CONFLICTING") why.push("PR has merge conflicts");
  if (pr.reviewDecision === "CHANGES_REQUESTED") why.push("a review requested changes");
  if (pr.mergeStateStatus === "BLOCKED") why.push("branch protection blocks it (a required check or review is missing)");
  const checks = pr.statusCheckRollup ?? [];
  if (!checks.length) why.push("no CI checks reported (fork runs waiting for approval show none): wait or ask the owner");
  for (const c of checks) {
    const name = c.name ?? c.context ?? "check";
    // CheckRun: status + conclusion; StatusContext: state
    const done = c.__typename === "StatusContext" || c.state ? (c.state ?? "") : c.status === "COMPLETED" ? (c.conclusion ?? "") : "";
    if (!done || done === "PENDING" || done === "EXPECTED") why.push(`${name} is still running`);
    else if (!GREEN.has(done)) why.push(`${name} ${done.toLowerCase()}`);
  }
  return why;
}

async function gh(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

export async function prMergeCmd(cfg: Cfg, ref: string, o: { repo?: string; method?: string; dryRun?: boolean }): Promise<string> {
  const target = parsePrRef(ref, o.repo);
  if (!target) throw new Error("usage: noop pr merge <PR url | owner/repo#N | N -R owner/repo> [--method squash|merge|rebase] [--dry-run]");
  const method = o.method ?? "squash";
  if (!["squash", "merge", "rebase"].includes(method)) throw new Error(`unknown --method ${method}`);
  const label = `${target.repo}#${target.number}`;
  let pr: PrState | null = null;
  if (agentMergeRepos(cfg).includes(target.repo)) {
    const r = await gh(["pr", "view", String(target.number), "-R", target.repo, "--json", "state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,statusCheckRollup"]);
    if (r.code !== 0) throw new Error(`gh pr view ${label} failed: ${r.err.trim()}`);
    pr = JSON.parse(r.out) as PrState;
  }
  const why = mergeRefusals(cfg, target.repo, pr);
  if (why.length) throw new Error(`refused to merge ${label}:\n- ${why.join("\n- ")}`);
  if (o.dryRun) return `would merge ${label} at ${pr!.headRefOid.slice(0, 9)} (--${method}): allowed`;
  const r = await gh(["pr", "merge", String(target.number), "-R", target.repo, `--${method}`, "--match-head-commit", pr!.headRefOid]);
  if (r.code !== 0) throw new Error(`gh pr merge ${label} failed: ${(r.err || r.out).trim()}`);
  return `merged ${label} at ${pr!.headRefOid.slice(0, 9)} (--${method})`;
}

/** Prompt lines for agents, only when the owner listed repos. */
export function mergePrompt(cfg: Cfg): string {
  const repos = agentMergeRepos(cfg);
  if (!repos.length) return "";
  return `# Merging PRs
\`gh pr merge\` is denied to you unless an owner decision approved it. In ${repos.join(", ")} the owner lets agents merge green PRs: run \`noop pr merge <PR url>\` (add \`--method merge|rebase\` if the repo disallows squash). It merges only an open, non-draft PR without conflicts or requested changes whose CI checks all passed, pinned to the head it checked. If it refuses, do not work around it: wait for CI or ask the owner. Every other repo still needs the owner's decision.

`;
}
