// GitHub etiquette: agents use normal `gh` commands (mostly GraphQL), not per-item REST loops via `gh api`,
// so the owner's shared quota is never exhausted. A free `gh api rate_limit` check pauses GitHub-heavy work if low.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Cfg, HOME_DIR } from "./core";
import { parsePrRef, repoFromRemote } from "./merge";
import { trackedPrs } from "./supervisor";
import { worktreeGitDir } from "./workspaces";
import { MAX_PULLS, MAX_PULL_TITLE, type PullState, type TaskPull, parsePulls } from "../cloud/src/tools";

const CACHE = join(HOME_DIR, "github-rate.json");
type Rate = { core: number; graphql: number; reset: number; checked: number };

/** REST shapes agents must not loop over (hard-gated for Claude Code). GraphQL & notifications stay allowed. */
export const GH_REST_GATES = [
  "Bash(gh api repos/:*)", "Bash(gh api /repos/:*)", "Bash(gh api users/:*)", "Bash(gh api /users/:*)",
  "Bash(gh api orgs/:*)", "Bash(gh api /orgs/:*)", "Bash(gh api search/:*)", "Bash(gh api /search/:*)",
  "Bash(gh api --paginate:*)",
];

async function rate(): Promise<Rate | null> {
  const c: Rate | null = existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : null;
  if (c && Date.now() - c.checked < 5 * 60_000) return c;
  if (!Bun.which("gh")) return c; // Bun.spawn throws on a missing binary, which would fail the whole tick
  const p = Bun.spawn(["gh", "api", "rate_limit"], { stdout: "pipe", stderr: "ignore" }); // free call
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) return c;
  try {
    const r = JSON.parse(out).resources;
    const v = { core: r.core.remaining, graphql: r.graphql.remaining, reset: Math.min(r.core.reset, r.graphql.reset) * 1000, checked: Date.now() };
    mkdirSync(join(CACHE, ".."), { recursive: true });
    writeFileSync(CACHE, JSON.stringify(v));
    return v;
  } catch { return c; }
}

/** Pause GitHub-heavy tasks while quota is low (leaves the owner headroom on the shared account). */
export async function githubStarved(cfg: Cfg): Promise<{ starved: boolean; note: string }> {
  const r = await rate();
  if (!r) return { starved: false, note: "" };
  const min = cfg.github?.min_remaining ?? 1000;
  const mins = Math.max(0, Math.round((r.reset - Date.now()) / 60_000));
  return {
    starved: (r.core < min || r.graphql < min) && r.reset > Date.now(),
    note: `GitHub quota (shared with the owner): REST ${r.core}, GraphQL ${r.graphql} left, resets in ${mins}m. Use normal gh commands `
      + `(gh pr list/view/diff/checks, gh issue list/view, gh search, gh run list/view); \`gh api\` only for graphql or one notifications call.`,
  };
}

// ------------------------------------------------------------------ task pull requests

export type GhPull = {
  url?: string;
  title?: string;
  state?: string;
  isDraft?: boolean;
  createdAt?: string;
  updatedAt?: string;
  closedAt?: string;
  mergedAt?: string;
  headRefName?: string;
};

const GH_PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i;

const prKey = (url: string): string | null => {
  const m = url.trim().match(GH_PR_URL);
  return m ? `${m[1].toLowerCase()}#${m[2]}` : null;
};

/** Normalize a GitHub PR returned by `gh` into the compact app shape; null unless confirmed on github.com. */
export function normalizePull(p: GhPull | null | undefined): TaskPull | null {
  if (!p || typeof p !== "object") return null;
  const m = String(p.url ?? "").trim().match(GH_PR_URL);
  if (!m) return null;
  const rawState = String(p.state ?? "").toUpperCase();
  const state: PullState | null = rawState === "MERGED" ? "merged"
    : rawState === "CLOSED" ? "closed"
    : rawState === "OPEN" ? (p.isDraft ? "draft" : "open")
    : null;
  if (!state) return null;
  const clean = String(p.title ?? "").replace(/\s+/g, " ").trim();
  const title = clean.length > MAX_PULL_TITLE ? `${clean.slice(0, MAX_PULL_TITLE - 1).trimEnd()}…` : clean || `#${m[2]}`;
  return { url: `https://github.com/${m[1]}/pull/${m[2]}`, title, state };
}

/** Candidate PR references mentioned in a run's result. Only links later confirmed by `gh` are kept. */
export function extractResultPrRefs(
  res: { summary?: string; waiting_on?: string; question?: string; options?: string[]; blocks?: unknown },
  defaultRepo?: string,
): { repo: string; number: number }[] {
  const text = [res.summary, res.waiting_on, res.question, ...(res.options ?? []), res.blocks ? JSON.stringify(res.blocks) : ""]
    .filter(Boolean).join("\n");
  if (!text) return [];
  const seen = new Set<string>(), out: { repo: string; number: number }[] = [];
  const add = (r: { repo: string; number: number } | null) => {
    if (!r || out.length >= MAX_PULLS + 2) return;
    const k = `${r.repo.toLowerCase()}#${r.number}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ repo: r.repo.toLowerCase(), number: r.number });
  };
  for (const m of text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi)) add(parsePrRef(m[0]));
  for (const m of text.matchAll(/(?:^|[^\w/])([\w.-]+\/[\w.-]+)#(\d+)\b/g)) add(parsePrRef(`${m[1]}#${m[2]}`));
  if (defaultRepo && /^[\w.-]+\/[\w.-]+$/.test(defaultRepo)) {
    for (const m of text.matchAll(/\b(?:PR|pull(?:\s+request)?)\s*#(\d+)\b/gi)) add(parsePrRef(m[1], defaultRepo));
  }
  return out;
}

/** Whether a PR confirmed by `gh` belongs to this task (vs. an older background PR cited in its summary). Pure. */
export function belongsToTask(
  pr: GhPull,
  meta: Record<string, string>,
  tracked: Set<string>,
  existing: Set<string>,
  fromBranch = false,
): boolean {
  const key = prKey(String(pr?.url ?? ""));
  if (!key) return false;
  if (fromBranch || existing.has(key)) return true;
  const created = Date.parse(meta.created ?? "");
  const settled = Date.parse(pr.mergedAt || pr.closedAt || "");
  if (Number.isFinite(created) && Number.isFinite(settled) && settled < created) return false;
  if (tracked.has(key)) return true;
  if (meta.id && pr.headRefName && pr.headRefName.toLowerCase().includes(meta.id.toLowerCase())) return true;
  if (Number.isFinite(created)) {
    const c = Date.parse(pr.createdAt ?? ""), u = Date.parse(pr.updatedAt ?? "");
    return (Number.isFinite(c) && c >= created - 60_000) || (Number.isFinite(u) && u >= created - 60_000);
  }
  return String(pr.state ?? "").toUpperCase() === "OPEN";
}

/** Run `gh ...` expecting JSON, bounded by a timeout; null when `gh` is missing, fails or times out. */
export async function ghJson(args: string[], timeoutMs = 8000): Promise<any | null> {
  if (timeoutMs <= 0 || !Bun.which("gh")) return null;
  try {
    const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    clearTimeout(timer);
    if (p.signalCode || code !== 0) return null;
    return JSON.parse(out);
  } catch { return null; }
}

async function gitOut(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  if (timeoutMs <= 0) return "";
  try {
    const p = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    clearTimeout(timer);
    return !p.signalCode && code === 0 ? out.trim() : "";
  } catch { return ""; }
}

export type BranchRepo = { branch?: string; repo?: string; upstream?: string; defaultBranch?: string };

/** Current branch and GitHub remote(s) of a task's own linked worktree. Empty when `cwd` is not one. */
export async function gitBranchRepo(cwd: string, timeoutMs = 2000): Promise<BranchRepo> {
  if (!worktreeGitDir(cwd)) return {};
  const [branch, origin, upstream, def] = await Promise.all([
    gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], timeoutMs),
    gitOut(cwd, ["remote", "get-url", "origin"], timeoutMs),
    gitOut(cwd, ["remote", "get-url", "upstream"], timeoutMs),
    gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], timeoutMs),
  ]);
  const repo = origin ? repoFromRemote(origin) ?? undefined : undefined;
  const up = upstream ? repoFromRemote(upstream) ?? undefined : undefined;
  const defaultBranch = def ? def.replace(/^origin\//, "") : undefined;
  return { ...(branch ? { branch } : {}), ...(repo ? { repo } : {}), ...(up ? { upstream: up } : {}), ...(defaultBranch ? { defaultBranch } : {}) };
}

export type PullLookupOpts = {
  runGh?: (args: string[], timeoutMs?: number) => Promise<any | null>;
  branchInfo?: () => Promise<BranchRepo>;
  timeoutMs?: number;
};

/** Look up the task's pull requests once when a run ends: those on its worktree branch, and those of this task named in
 *  its result, plus refreshing any still-open PRs already recorded on the task. At most 6, confirmed on github.com. */
export async function taskPulls(
  meta: Record<string, string>,
  body: string,
  res: { summary?: string; waiting_on?: string; question?: string; options?: string[]; blocks?: unknown },
  cwd?: string,
  opts: PullLookupOpts = {},
): Promise<TaskPull[] | undefined> {
  const runGh = opts.runGh ?? ghJson;
  const deadline = Date.now() + (opts.timeoutMs ?? 8000);
  const left = () => Math.max(0, deadline - Date.now());
  const prev = parsePulls(meta.pulls) ?? [];
  const info: BranchRepo = opts.branchInfo
    ? await opts.branchInfo().catch(() => ({}))
    : (cwd && meta.repo ? await gitBranchRepo(cwd, Math.min(2000, left())) : {});
  const defaultRepo = info.repo ?? meta.repo?.match(/^[\w.-]+\/[\w.-]+$/)?.[0]?.toLowerCase();
  const refs = extractResultPrRefs(res, defaultRepo);
  const hasFeatureBranch = !!(info.branch && info.repo && info.branch !== "main" && info.branch !== "master" && info.branch !== info.defaultBranch);
  const openPrev = prev.filter((p) => p.state === "open" || p.state === "draft");
  if (!hasFeatureBranch && !refs.length && !openPrev.length) return prev.length ? prev : undefined;

  const byKey = new Map<string, TaskPull>();
  for (const p of prev) { const k = prKey(p.url); if (k) byKey.set(k, p); }
  const existingKeys = new Set(byKey.keys());
  const checked = new Set<string>();
  const tracked = new Set(trackedPrs(meta, body).map((r) => r.toLowerCase()));

  if (hasFeatureBranch && left() > 200) {
    let items = await runGh(["pr", "list", "-R", info.repo!, "--head", info.branch!, "--state", "all", "--limit", String(MAX_PULLS), "--json", "url,title,state,isDraft"], left());
    if ((!Array.isArray(items) || !items.length) && info.upstream && info.upstream !== info.repo && left() > 200) {
      const owner = info.repo!.split("/")[0];
      items = await runGh(["pr", "list", "-R", info.upstream, "--head", `${owner}:${info.branch!}`, "--state", "all", "--limit", String(MAX_PULLS), "--json", "url,title,state,isDraft"], left());
    }
    if (Array.isArray(items)) {
      for (const raw of items) {
        const p = normalizePull(raw);
        if (!p) continue;
        const k = prKey(p.url)!;
        byKey.set(k, p);
        checked.add(k);
      }
    }
  }

  const toView: { repo: string; number: number; key: string; fromExisting: boolean }[] = [];
  const queued = new Set(checked);
  for (const r of refs) {
    const key = `${r.repo}#${r.number}`;
    if (queued.has(key)) continue;
    queued.add(key);
    toView.push({ ...r, key, fromExisting: existingKeys.has(key) });
  }
  for (const p of openPrev) {
    const r = parsePrRef(p.url);
    if (!r) continue;
    const key = `${r.repo}#${r.number}`;
    if (queued.has(key)) continue;
    queued.add(key);
    toView.push({ ...r, key, fromExisting: true });
  }

  if (toView.length && left() > 200) {
    const viewed = await Promise.all(toView.slice(0, MAX_PULLS + 2).map(async (q) => ({
      q,
      raw: await runGh(["pr", "view", String(q.number), "-R", q.repo, "--json", "url,title,state,isDraft,createdAt,updatedAt,closedAt,mergedAt,headRefName"], left()),
    })));
    for (const { q, raw } of viewed) {
      const p = normalizePull(raw);
      if (!p) continue;
      if (q.fromExisting || belongsToTask(raw, meta, tracked, existingKeys)) {
        const k = prKey(p.url)!;
        byKey.set(k, p);
      }
    }
  }

  const out = [...byKey.values()].slice(0, MAX_PULLS);
  return out.length ? out : undefined;
}

/** Refresh still-open/draft pulls recorded on a task where the daemon already woke for a wait or merge card. */
export async function refreshOpenPulls(
  raw: string | undefined,
  opts: { runGh?: (args: string[], timeoutMs?: number) => Promise<any | null>; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const prev = parsePulls(raw);
  if (!prev?.length) return raw;
  const open = prev.filter((p) => p.state === "open" || p.state === "draft");
  if (!open.length) return raw;
  const runGh = opts.runGh ?? ghJson;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const updates = new Map<string, TaskPull>();
  await Promise.all(open.map(async (p) => {
    const ref = parsePrRef(p.url);
    if (!ref) return;
    const data = await runGh(["pr", "view", String(ref.number), "-R", ref.repo, "--json", "url,title,state,isDraft"], timeoutMs);
    const norm = normalizePull(data);
    if (norm) updates.set(prKey(p.url)!, norm);
  }));
  if (!updates.size) return raw;
  let changed = false;
  const next = prev.map((p) => {
    const u = updates.get(prKey(p.url)!);
    if (!u || (u.state === p.state && u.title === p.title && u.url === p.url)) return p;
    changed = true;
    return u;
  });
  return changed ? JSON.stringify(next) : raw;
}
