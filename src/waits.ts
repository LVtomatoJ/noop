// Wait tiers, routine silence and merge cards: pure rules the daemon applies (kept here so they are unit-tested).

import { L } from "./core";

/** event: a days-long external event (a stable release, someone else merging upstream); wait_check wakes it, the clock is a daily fallback. */
export type WaitKind = "human" | "ci" | "event";

const HUMAN = /owner|老板|CEO|你(来|手动|点|合并|确认|发布)|手动|人工|manual|by hand|decision|决策|决定|approv|批准|确认后|answer|回复卡/i;

const EVENT = /正式版|下(一|个)+(个)?(正式)?(版本|版)|发版|release (is )?(out|published|tagged)|next (stable )?release|upstream (merge|release)|上游(合并|发布)|等.{0,12}(发布|上线)/i;
const MACHINE = /\bCI\b|workflow|actions\/runs|gh (pr|run) checks|构建|测试运行/i;

export function waitKind(res: { wait_kind?: string; waiting_on?: string }): WaitKind {
  if (res.wait_kind === "human" || res.wait_kind === "event") return res.wait_kind;
  const on = res.waiting_on ?? "";
  // agents label every non-human wait "ci"; a wait on a release days away must not wake like a CI run (T-10651)
  if (EVENT.test(on) && !MACHINE.test(on)) return "event";
  if (res.wait_kind === "ci") return "ci";
  return HUMAN.test(on) ? "human" : "ci";
}

/** Clock fallback for an event wait: the agent's expected date (wait_until) within 30 days, else 24 hours. */
export const EVENT_FALLBACK_MIN = 24 * 60;

/** Poll interval for a CI wait_check after `checks` earlier polls: 5 → 10 → 20 → 40 minutes, then stays at 40. */
export const backoffMinutes = (checks: number) => 5 * 2 ** Math.min(3, Math.max(0, checks));

/** Commands that only look at this machine: a check made of nothing else costs no request. */
const LOCAL_CMDS = new Set(["", "[", "[[", "test", "true", "false", "exit", "uname", "date", "grep", "egrep", "cat", "head", "tail", "wc", "ls", "stat", "pgrep", "systemctl"]);
const SHELL_WORDS = /^(?:(?:if|then|elif|else|fi|!|[A-Za-z_]\w*=\S*)(?:\s+|$))+/;
/** Does this wait_check only read local files, processes and the clock? Such a check needs no backoff. Anything it cannot
 *  tell (a script, an interpreter, gh, curl, a remote systemctl) counts as external and keeps backing off. */
export function isLocalCheck(cmd: string): boolean {
  if (/\s(-H|--host\b)|\/dev\/(tcp|udp)\//.test(cmd)) return false;
  // quoted text is an argument, unless it runs something itself; then drop redirections and split at every command position
  const bare = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (q) => (q[0] === '"' && /\$\(|`/.test(q) ? q.slice(1, -1) : "x"));
  const flat = bare.replace(/\d?>>?\s*(&\d|[^\s;|&)]+)/g, "");
  // `$(…)` leaves its value behind as an argument, so check the inside and put a plain word in its place
  const inner: string[] = [];
  let s = flat;
  for (let p = ""; p !== s;) { p = s; s = s.replace(/\$\(([^()]*)\)/g, (_, c) => { inner.push(c); return "x"; }); }
  return [s, ...inner].flatMap((c) => c.split(/[;|&\n(){}`]/)).every((c) => LOCAL_CMDS.has(c.trim().replace(SHELL_WORDS, "").split(/\s/)[0]!));
}

/** How often the daemon looks at local wait_checks between two ticks. */
export const LOCAL_CHECK_MS = 20_000;

/** A CI wait whose wait_check the daemon polls wakes its agent on the clock only after this long without a change. */
export const CHECKED_FALLBACK_MIN = 120;

/** Wake-ups after which a task stops cycling and is parked as blocked. */
export const MAX_WAKES = 6;
export const tooManyWakes = (wakes: number) => wakes > MAX_WAKES;

/** A human wait has no deadline: it wakes only on an event (its wait_check changes, the owner answers or writes). */
export function waitMeta(res: { wait_kind?: string; waiting_on?: string; wait_minutes?: number; wait_check?: string; wait_until?: string }, now = Date.now()) {
  const kind = waitKind(res);
  if (kind === "human") return { kind, wake_at: undefined as string | undefined, minutes: 0 };
  if (kind === "event") {
    const until = Date.parse(res.wait_until ?? "");
    const at = until > now + 60 * 60_000 && until < now + 30 * 86_400_000 ? until : now + EVENT_FALLBACK_MIN * 60_000;
    return { kind, wake_at: new Date(at).toISOString(), minutes: Math.round((at - now) / 60_000) };
  }
  const minutes = Math.min(120, Math.max(5, Number(res.wait_minutes) || 15));
  return { kind, wake_at: new Date(now + minutes * 60_000).toISOString(), minutes };
}

/** Leading option letter/number of an answer ("B: merge…" → "B"; "1,3" → "1,3"); free text → whole text, lower-cased. */
export function choice(s: string | undefined): string {
  const t = (s ?? "").trim();
  const m = t.match(/^([A-Za-z]|\d+(?:\s*[,，]\s*\d+)*)(?=$|[\s:：.)、,，])/);
  return m ? m[1].replace(/\s/g, "").replace(/，/g, ",").toUpperCase() : t.toLowerCase();
}

/** An answer in words: a bare option letter as the option it stands for. */
export function answerText(meta: Record<string, string | undefined>, answer = ""): string {
  const letter = /^[A-Z]$/i.test(answer.trim()) && answer.trim().toUpperCase();
  return (letter && (meta.options ?? "").split(" | ").map((o) => o.trim()).find((o) => o.toUpperCase().startsWith(`${letter}:`))) || answer;
}

/** Merge cards are never answered by the judge: its answer cannot open the merge gate, so the owner clicks anyway. */
export function isMergeCard(meta: { question?: string; options?: string; kind?: string }): boolean {
  if (meta.kind === "menu") return false;
  return /合并|\bmerge\b/i.test(meta.question ?? "");
}

/** An option that merges a PR ("现在合并 https://…/pull/75 — …"). Cards ask neutral questions ("#75 怎么处理？"), so the
 *  question alone does not show that the answer needs the merge gate; it may be the only place that names the PR. */
export const mergesPr = (option: string, question = ""): boolean =>
  /(?<![不别未已]|不要|没有)合并(?!进|冲突|到(?!\s*main))|(?<!not |n't |without )\bmerge\b(?! main| into| conflict)/i.test(option)
  && /(?:\/pull\/|#)\d+/.test(`${option}\n${question}`);

/** First line of a merge card: the PR link and what the owner has to do. */
export function mergeHeadline(text: string): string {
  const url = text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0];
  return url ? L(`${url} needs you to merge`, `${url} 需要你点合并`) : L("needs you to merge", "需要你点合并");
}

export { isNoChangeRoutine } from "../cloud/src/tools";

/** Re-parked on the same thing after a wake: nothing changed, so it is not news for the owner's channel. */
export const sameWaitAgain = (meta: { resumed?: string; waiting_on?: string; wakes?: string }, waitingOn: string | undefined) =>
  meta.resumed === "yes" && (meta.waiting_on ?? "").trim() !== "" && (meta.waiting_on ?? "").trim() === (waitingOn ?? "").trim();

/** Capabilities only a specific machine has: a followup that needs one is a check the fleet can still run elsewhere. */
export const VERIFY_CAP = /^(os:macos|os:windows|windows-vm|ios|android)$/;
