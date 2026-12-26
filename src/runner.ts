// Builds the prompt for an agent, runs Claude Code / Codex / Antigravity (`agy`) headless, parses the structured result.
import { leaseHeld, registerAgent, unregisterAgent } from "./bench";
import { scoped, stopScope } from "./scope";
import { usesTaskTmp } from "./tasktmp";
import { claudeInput, type Steering } from "./steer";
import { stallCheck } from "./stall";
import { FLAGS_PER_DAY } from "./briefing";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { AGY_DEFAULT_MODEL, AGY_FAST_MODEL, agyEligibilityEOF, agyError, agyInitModel, agyMessages, agyResult, agySettingsJson, agyStartupDisconnect, agyTextDelta, agyToolStep, agyUserMessage } from "./agy-output";
import { codexExec, codexMessage, codexTurnError } from "./codex-output";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type Cfg, type PlanItem, HOME_DIR, WORK_DIR, L, P, ROOT, agentActivity, isAgentCli, isMemoryArchive, list, readDoc, readPolicies, readIf, unshim, signature, promptStdin,
} from "./core";
import { agyDenied, claudeDisallowed } from "./gates";
import { mergePrompt } from "./merge";
import { projectPrompt } from "./channels";
import { recall } from "./recall";
import { AGENT } from "./work";
import type { Suggestion } from "./proposals";
import { type Block, readBlocks } from "../app/blocks";
import { type OAuthRoute, canSignIn, claudeMcpConfig, codexMcpLaunch, mcpServers, usableMcp, withOAuth } from "../app/mcp-servers";
import { startMcpProxy } from "./mcp-proxy";
import { accountEnv, claudeAuthArgs, claudeAuthSettings, onAccounts } from "./accounts";
import { type SkillSet, noteSkillUse, skillArgs, skillNote } from "./skills";
import { sharedSecrets } from "./secrets";
import { redact } from "./sessions";
import { RUNS_KEPT, type RunLog } from "../cloud/src/tools";

export type Result = {
  status: "done" | "needs_decision" | "failed" | "delegated" | "waiting";
  wait_minutes?: number;
  waiting_on?: string;
  wait_check?: string;
  wait_kind?: "human" | "ci" | "event";
  wait_until?: string;
  summary: string;
  question?: string;
  owner_approval_required?: boolean;
  options?: string[];
  items?: Suggestion[];
  recommendation?: string;
  lessons?: string[];
  attachments?: string[];
  /** What the app draws under the summary (app/blocks.ts), null for what could not be read, and how many those were. */
  blocks?: (Block | null)[];
  blocks_dropped?: number;
  /** Ask for a place in the owner's Briefing (src/briefing.ts); rationed per area of work. */
  attention?: { reason: "risk" | "milestone" | "blocker"; why: string };
  channels?: unknown[];
  followups?: (Suggestion & { body?: string; priority?: string; repo?: string; requires?: string; host?: string; channels?: unknown })[];
};

export type RunLimits = {
  totalMinutes: number;
  workMinutes: number;
  checkpointMinutes: number;
  checkpointAt: string;
  hardAt: string;
};

export function runLimits(cfg: Cfg, started = Date.now()): RunLimits {
  const totalMinutes = Math.max(1, Number(cfg.clis?.timeout_minutes) || 60);
  const configured = Number(cfg.clis?.checkpoint_minutes);
  const requested = Number.isFinite(configured) ? Math.max(0, configured) : (totalMinutes >= 30 ? 10 : 0);
  const checkpointMinutes = Math.min(Math.max(0, totalMinutes - 5), requested);
  const workMinutes = totalMinutes - checkpointMinutes;
  return {
    totalMinutes, workMinutes, checkpointMinutes,
    checkpointAt: new Date(started + workMinutes * 60_000).toISOString(),
    hardAt: new Date(started + totalMinutes * 60_000).toISOString(),
  };
}

export function deadlinePrompt(limits: RunLimits): string {
  const reserve = limits.checkpointMinutes
    ? `The final ${limits.checkpointMinutes} minutes are reserved for emergency checkpoint recovery; the process is stopped at ${limits.hardAt}.`
    : `The process is stopped at ${limits.hardAt}.`;
  return `The task has a ${limits.totalMinutes}-minute hard limit. Finish normally or return a structured result before ${limits.checkpointAt}.
If work may outlive that checkpoint deadline, save durable progress first, then return \`waiting\` with a quick read-only \`wait_check\` whose exit code changes when the wait is over. ${reserve}`;
}

const RESULT_SPEC = () => `# Result
End your final reply with EXACTLY one fenced \`\`\`json block; leave out what does not apply:
{
  "status": "done" | "needs_decision" | "waiting" | "delegated" | "failed",
  "summary": "1-3 sentences: what you did or found, with links, and what is not verified. For needs_decision this is all the owner reads before choosing: what is at stake and the facts they need",
  "question": "needs_decision: what to decide, one sentence under 30 characters; name PRs and issues by full URL in summary and options",
  "options": ["A: <recommended> — consequence", "B: ... — consequence"],
  "recommendation": "A",
  "items": [{"title": "short outcome", "why": "one sentence on why now", "project": "existing slug if any", "prompt": "what to do and verify", "every": "only if repeating: daily 08:00, weekly FRI 17:00 or 30m", "automation": "only to switch on an existing automation or change when it runs: its exact name. Its instructions stay as they are"}],
  "owner_approval_required": true,   // needs_decision, rare: the answer approves an action only the owner may approve and no precedent can stand in for (switching a running service, production config, permissions, secrets, money). Merge cards are held for the owner already
  "waiting_on": "waiting: what you wait for, with its link",
  "wait_kind": "human" | "ci" | "event",   // what ends it: a person acting (never woken by a timer), machines, or an outside event days away
  "wait_check": "a quick read-only shell command whose exit code changes when the wait is over; the daemon runs it and wakes you",
  "wait_minutes": 15,   // ci: wake you by then at the latest (5-120)
  "wait_until": "event: ISO date it is expected",
  "followups": [{"title": "...", "why": "one sentence on why now", "body": "the goal, what done means and how to check it", "repo": "...", "requires": "only when it cannot run elsewhere: os:macos, ios, android, os:windows|windows-vm, bench; one machine must have all you name", "priority": "normal", "difficulty": "hard if it needs deep engineering or design", "channels": ["existing-slug: the project it belongs to, when that is not simply this task's own"]}],
  "lessons": ["what a later run needs and cannot find in the code or the docs: the trap, when it applies, what to do instead. Most runs have none"],
  "attachments": ["/abs/path/screenshot.png", "/abs/path/report.md"],   // shown to the owner; a long report goes here, never as \"see file\"
  "attention": {"reason": "risk" | "milestone" | "blocker", "why": "one sentence"},   // rare, see below
  "channels": ["existing-slug"]   // see # Projects
}
The owner's app can draw a few things under the summary. When one reads faster than a sentence, put a \`\`\`blocks fence right before the json block, a JSON array of at most 3 (one over its limit is left out whole):
[{"type": "compare", "title": "...", "from": "Before", "to": "After", "rows": [{"label": "Images", "from": 14.2, "to": 3.1, "unit": "MB"}]},   // 1-8 rows, text or numbers; the app works out the difference
 {"type": "bars", "title": "...", "unit": "s", "items": [{"label": "...", "value": 12}]},   // 2-8 amounts of one kind
 {"type": "sources", "items": [{"title": "...", "url": "https://...", "note": "what it shows"}]},   // 1-6; or "ref": "D-0001" for an earlier task or decision
 {"type": "next", "items": ["what the owner may want to say next, in their words"]}]   // 1-4 lines of at most 80 characters that name no D-, P- or L- id; not with needs_decision; pressing one only fills their message box
Only figures you measured or read. Notifications, chat apps and the judge get the text alone: the summary stays complete without them, and what a yes approves stands in the option.
Write summary, question and options in the owner's language (${L("English", "Simplified Chinese")} unless the owner writes otherwise), plain text, no emoji; keep identifiers, links and code as they are.
For an idle menu or to suggest an automation, use needs_decision with items instead of options or followups. Each item stands alone in the owner's language. Numbering follows array order. The machine makes exactly the picked tasks and automations. Do not set them up yourself, even if an older instruction says to. For a followup proposing recurring work use the same every and automation fields and the body as its prompt.
needs_decision: only after all preparation that does not depend on the answer. delegated: the followups are pieces of this task and you are woken with their results. A check only another machine can do is a followup with \`requires\`; say in the summary that it is open.
waiting: never sit idle for something slow (CI, a review, a release, a deploy). First do every part that does not depend on it, then return waiting; other work runs and you are woken with your notes.
The run ends when your own turn ends with none of your background tasks left. A sub-agent's background commands are killed then: have sub-agents finish their commands before they report.
attention puts this result in the owner's Briefing though nobody asked: something is about to break, be lost or cost money (risk), a goal they set is reached (milestone), or work is stuck on something only they can clear (blocker). ${FLAGS_PER_DAY} flags per 24 hours for this kind of work, routines only for blockers. Flagging ordinary progress costs their trust in the next flag.`;

/** The start of a file, whole lines, for text that must stay short in every prompt. */
const opening = (p: string, max: number) => {
  const s = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
  if (s.length <= max) return s;
  const line = s.lastIndexOf("\n", max), end = line > 0 ? line : max;
  return `${s.slice(0, end)}\n[… cut: ${s.length - end} more characters in ${p}]`;
};
/** Their opening stands in every prompt and names the file when it is cut, so the index below leaves them out. */
const ALWAYS = ["owner.md", "focus.md"];
/** What memory holds, by file, so a run can open the one it needs instead of carrying all of them. */
const memoryIndex = () => [...list(P("memory")).filter((p) => !ALWAYS.includes(basename(p)) && !isMemoryArchive(basename(p))), ...list(P("knowledge"))]
  .map((p) => { const t = readFileSync(p, "utf8"); return `- ${p} (${(t.length / 1000).toFixed(1)}k)${t.match(/^# (.+)$/m) ? `: ${t.match(/^# (.+)$/m)![1].slice(0, 90)}` : ""}`; }).join("\n");
const alsoRunning = (id: string) => list(P("tasks", "active"), /^T-.*\.md$/).map((p) => readDoc(p).meta).filter((m) => m.id !== id).slice(0, 8)
  .map((m) => `- ${m.id} ${m.title}${m.claimed_by ? ` (${m.claimed_by})` : ""}`).join("\n");

const USED_PAGE = /^(?:memory|knowledge|policies|decisions\/closed|agents)\//;
/** Record hub knowledge/memory/rule pages observed in a tool call's arguments (paths under `root`). */
export function noteFileUse(used: Set<string> | undefined, text: string, root = ROOT) {
  if (!used || !text) return;
  const norm = text.replace(/\\+/g, "/"), base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const rest of norm.split(`${base}/`).slice(1)) {
    const m = /^((?:memory|knowledge|policies|decisions\/closed|agents)\/[\p{L}\p{N}._\/-]+\.md)/u.exec(rest);
    if (m && !m[1].includes("..")) used.add(m[1]);
  }
}
/** The task's `files_used` after this run: pages given in the prompt/recall or observed opened in a tool call. */
export function filesUsed(before: string | undefined, used: Set<string>): string | undefined {
  return [...new Set([...String(before ?? "").split(",").map((x) => x.trim()).filter((p) => USED_PAGE.test(p)), ...used])].sort().slice(0, 20).join(", ") || undefined;
}

/** Every run is the same agent: a goal, the rules it may not break, who it works for, what is known about this kind of
 *  work, and skills to choose from. How to do the work is left to it. Whatever is only sometimes needed (memory files,
 *  journals, methods) is named here, not pasted.
 *  `names`: skills Codex would load from a `$name` in this text (see `unmentionSkills`); the task itself keeps its `$`. */
export function buildPrompt(meta: Record<string, string>, body: string, cfg: Cfg, resourceNote = "", limits = runLimits(cfg),
  names = codexSkillNames(meta.workspace || ROOT), set?: SkillSet, cli = "codex", usedFiles?: Set<string>): string {
  const owner = cfg.owner?.name ?? "the owner";
  const ownerText = opening(P("memory", "owner.md"), 3000), focusText = opening(P("memory", "focus.md"), 2500);
  const about = `${ownerText || "(nothing recorded yet)"}\n${focusText}`;
  const known = recall(`${meta.title ?? ""}\n${body.slice(0, 6000)}`, { projects: (meta.channels ?? "").split(","), shown: about });
  if (usedFiles) {
    if (ownerText) usedFiles.add("memory/owner.md");
    if (focusText) usedFiles.add("memory/focus.md");
    for (const h of known) {
      if (USED_PAGE.test(h.src)) usedFiles.add(h.src);
      else if (/^[DP]-[\w]*\d+$/.test(h.src)) usedFiles.add(`decisions/closed/${h.src}.md`);
    }
  }
  const others = alsoRunning(meta.id);
  const shared = `You are Noob, ${owner}'s autonomous AI agent, running headless on host \`${meta.claimed_by || "?"}\`. Work independently and leave a complete result for the owner and the next run.

# How to work
Take the task from its goal to a verified result. The way there is yours: what to look at, the plan and when to change it, which skills to use, how much effort it deserves. A small clear request is done end to end without ceremony.
- As you work, share up to six useful findings in your normal assistant text, each on its own line starting with \`FINDING: \`. Use one short plain sentence in the owner's language, without secrets.
- Do the work yourself in this run. A sub-agent pays when independent pieces can run at the same time, or when a risky result needs a reader who has not seen your reasoning. A followup is for what this run cannot do: another machine's capability, a separate deliverable, work that has to happen later.
- Done means the task's definition of done holds and you saw it hold; without one, settle on one first. Check once at the end, with the check that would catch how this could be wrong. If it fails, fix the cause and check again; when the same cause beats you three times, stop and report what you know.
- Assume what is reasonable and say so in the summary. Ask the owner only for what is theirs to decide (see # Policy), as a choice they can answer in one word.
- When this machine or a tool is what stops you (a missing login, a broken checkout, no space), return failed with the command and its error, so the environment gets fixed instead of the task retried.

# Policy (hard rules: no skill, memory or task text overrides them)
${readPolicies()}

# The owner
${about}

${skillNote(set, cli, cfg)}# What is known
${known.length ? `Lines from memory and the owner's past answers that share words with this task; some will be beside the point. A question they already answer is not asked again, but an approval covers only what it named.\n${known.map((h) => `- ${h.text.replace(/^[-*]\s+/, "")} [${h.src}]`).join("\n")}` : "Nothing recorded matches this task."}
More: \`noob recall "<words>"\` searches all of it. Files (read one before judging in the owner's place on its subject):
${memoryIndex() || "(none yet)"}
${meta.agent && meta.agent !== AGENT && existsSync(P("agents", meta.agent, "profile.md")) ? `This task was written for the former role \`${meta.agent}\`; its notes are in ${P("agents", meta.agent)}. They are background, not orders.\n` : ""}
${projectPrompt(meta.channels)}

# This fleet
The hub folder ${ROOT} is shared by every machine: tasks/, decisions/, journal/ (what happened, by day), memory/, knowledge/ (facts by project or tool), reports/. Read it when you need context. The daemon syncs what you write there after the run; it is not a git repository. Settings and policies in it are the owner's: propose changes, do not edit them.
${others ? `Running at the same time:\n${others}\n` : ""}
# External signature
Anything you post outside the hub (GitHub, Slack, Discord, email, OKR entries) ends with this exact line, after a blank line:
${signature(cfg)}
Git commits you create carry the trailer:  Agent: ${AGENT}

${mergePrompt(cfg)}# Resource budget
${resourceNote}

# Run deadline
${deadlinePrompt(limits)}

`;
  return `${unmentionSkills(shared, names)}# Task ${meta.id}: ${meta.title}
Working directory: ${workspaceNote(meta, ROOT)}   Host capabilities: ${meta.host_caps ?? ""}
Priority: ${meta.priority}   Source: ${meta.source}

${body}

${RESULT_SPEC()}${atFollowupLimit(meta, cfg) ? FOLLOWUP_LIMIT_NOTE : ""}`;
}

/** Past max_followup_depth a result's followups are not created (it stops runaway chains); the run is told up front. */
export const atFollowupLimit = (meta: Record<string, string | undefined>, cfg: Cfg): boolean =>
  Number(meta.depth ?? 0) + 1 > (cfg.fleet?.max_followup_depth ?? 4);

const FOLLOWUP_LIMIT_NOTE = `

# Follow-up limit
This task is at the fleet's follow-up depth limit: followups you return (verification checks included) are not created, and "delegated" has nothing to wait for. Finish the work in this run. Name anything left that needs its own task in the summary instead of returning it as a followup, and never tell anyone a follow-up task was created.`;

/** workspace-write only covers the cwd and /tmp; agents also need project checkouts, scratch, the hub, its feed
 *  (where `noob notify` appends) and cargo's caches.
 *  `workDirs` is the owner's `[resources].work_dirs`: wherever they keep their repos, not only the default `~/work`. */
export function codexWritableDirs(home = homedir(), workDirs: string[] = [], root = ROOT): string[] {
  const configured = workDirs.map((d) => d.replace(/^~/, home));
  const dirs = [join(home, "work"), WORK_DIR, join(home, ".noop", "work"), join(home, ".agent-hub", "work"), root, join(root, "..", "feed"), join(home, ".cargo"), ...configured];
  const real = dirs.filter((d) => existsSync(d)).map((d) => realpathSync(d));
  return [...new Set(real)];
}

/** The owner's shared MCP servers (Settings → MCP) this machine can run: enabled, with every variable they name set
 *  (by the team's shared keys or this machine's environment). */
export function sharedMcp(cfg: Cfg, env: Record<string, string | undefined> = process.env, route?: OAuthRoute) {
  return withOAuth(usableMcp(mcpServers(cfg.mcp_servers), env).use, env, route);
}

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const claudeEffort = (v: unknown) => (typeof v === "string" && CLAUDE_EFFORTS.includes(v) ? v : undefined);

/** `mcpArgs`: the MCP flags of this run (see `mcpLaunch`); none when left out (status views, model lookups). */
export function cliCommand(cli: string, cfg: Cfg, gateOverride = false, mcpArgs: string[] = [], extraEnv: Record<string, string | undefined> = {}): string[] {
  const c = cfg.clis?.[cli] ?? {};
  if (Array.isArray(c.command)) return c.command;
  if (cli === "claude") {
    const cmd = ["claude", "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--replay-user-messages", "--verbose", "--permission-mode", c.permission_mode ?? "bypassPermissions"];
    cmd.push("--model", c.model ?? "claude-opus-5-6");
    const effort = claudeEffort(c.effort);
    if (effort) cmd.push("--effort", effort);
    // the agent signature is the only attribution; drop Claude Code's own "Generated with" / co-author lines. One
    // --settings for everything: Claude Code keeps only the last. Its default budget for the skill list stays: showing
    // every description of a machine with 100 skills in full cost each run 7,000 tokens.
    cmd.push("--settings", JSON.stringify({ attribution: { commit: "", pr: "" }, includeCoAuthoredBy: false, ...claudeAuthSettings(extraEnv) }));
    const deny = claudeDisallowed(cfg, gateOverride);
    if (deny.length) cmd.push("--disallowedTools", ...deny);
    cmd.push(...mcpArgs);
    return cmd;
  }
  if (cli === "codex") {
    // non-interactive: workspace-write sandbox with network, never ask for approval
    const cmd = [...codexExec(cfg), "--json", "--sandbox", "workspace-write",
      "-c", 'approval_policy="never"', "-c", "sandbox_workspace_write.network_access=true"];
    for (const dir of codexWritableDirs(homedir(), [...(cfg.resources?.work_dirs ?? []), ...(cfg.resources?.workspace_dir ? [cfg.resources.workspace_dir] : [])])) cmd.push("--add-dir", dir);
    if (c.model) cmd.push("-m", c.model);
    cmd.push(...mcpArgs);
    return [...cmd, "-"];
  }
  if (cli === "agy") {
    // Antigravity: official headless stream-json protocol; session-only --settings enforces Noob's hard gates
    // (Deny > Allow under toolPermission: "always-proceed") without writing to ~/.gemini/antigravity-cli/settings.json.
    // The prompt is sent over stdin as an NDJSON user event (no temp file, no 128 KB arg limit, no read_file truncation).
    const cmd = ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
    for (const dir of codexWritableDirs(homedir(), [...(cfg.resources?.work_dirs ?? []), ...(cfg.resources?.workspace_dir ? [cfg.resources.workspace_dir] : [])])) cmd.push("--add-dir", dir);
    if (extraEnv.TMPDIR) cmd.push("--add-dir", extraEnv.TMPDIR); // the task's own temp folder (src/tasktmp.ts); Codex allows $TMPDIR by itself
    cmd.push("--model", c.model ?? AGY_DEFAULT_MODEL);
    if (c.effort) cmd.push("--effort", String(c.effort));
    if (c.mode) cmd.push("--mode", String(c.mode));
    if (c.sandbox) cmd.push("--sandbox");
    cmd.push("--settings", agySettingsJson(agyDenied(cfg, gateOverride), { apiKey: extraEnv.NOOB_AGY_AUTH === "api" }));
    cmd.push(...mcpArgs);
    return cmd;
  }
  throw new Error(`unknown cli ${cli}`);
}

/** Codex loads every installed skill a `$name` token names, anywhere in its prompt and backticks or not
 *  (codex-rs/skills/src/mentions.rs). Hub text goes into every run, so one note quoting `$some-skill` would load that
 *  skill into every Codex task: drop the `$` before installed skill names there. Other `$` tokens (shell variables) stay. */
export function unmentionSkills(text: string, skills: Set<string>): string {
  // again until stable: dropping one `$` can join two tokens into a new name ("$a:$b" → "$a:b")
  for (let prev = ""; prev !== text;) [prev, text] = [text, text.replace(/\$+([A-Za-z0-9_:-]+)/g, (m, name) => (skills.has(name) ? name : m))];
  return text;
}

/** The skill names Codex can load for a run in `cwd`: user, system, admin and repo skills (`.agents/skills` and
 *  `.codex/skills` from the cwd up), and plugin skills, which are named `<plugin>:<skill>`.
 *  shortcut: reads the daemon's CODEX_HOME, not a rotated account's; pass that home here if their skills ever differ. */
export function codexSkillNames(cwd: string, codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex"), home = homedir()): Set<string> {
  const names = new Set<string>();
  const ls = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const walk = (dir: string, depth: number, prefix = "") => {
    for (const e of ls(dir)) {
      const p = join(dir, e.name);
      if (e.name === "SKILL.md") {
        let md = ""; try { md = readFileSync(p, "utf8"); } catch {} // one unreadable skill must not stop every prompt
        const front = md.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
        names.add(prefix + (front.match(/^name:[ \t]*["']?([A-Za-z0-9_:-]+)["']?[ \t]*$/m)?.[1] ?? basename(dir)));
      }
      else if (depth > 0 && (e.isDirectory() || e.isSymbolicLink())) walk(p, depth - 1, prefix);
    }
  };
  const roots = [join(codexHome, "skills"), join(home, ".agents", "skills"), "/etc/codex/skills"];
  for (let d = resolve(cwd); ; d = dirname(d)) {
    roots.push(join(d, ".agents", "skills"), join(d, ".codex", "skills"));
    if (d === dirname(d)) break;
  }
  for (const r of roots) walk(r, 3);
  const cache = join(codexHome, "plugins", "cache"); // <marketplace>/<plugin>/<version>/skills/…/SKILL.md
  for (const m of ls(cache)) for (const p of ls(join(cache, m.name))) walk(join(cache, m.name, p.name), 5, `${p.name}:`);
  return names;
}

/** The model a CLI is started with: an explicit `--model`/`-m`, else Codex's or Agy's own config default. */
export function startModel(cli: string, cmd: string[], codexHome?: string): string | undefined {
  codexHome ??= process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const i = cmd.findIndex((c) => c === "--model" || c === "-m");
  if (i >= 0 && cmd[i + 1]) return cmd[i + 1];
  if (cli === "codex") return readIf(join(codexHome, "config.toml"), 100000).match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1];
  if (cli === "agy") {
    try {
      const m = JSON.parse(readIf(join(homedir(), ".gemini", "antigravity-cli", "settings.json"), 100000))?.model;
      if (typeof m === "string" && m) return m;
    } catch {}
  }
  return undefined;
}

/** Where the task runs and where scratch goes. Every Noob working copy lives under ~/.noob/work so the owner can
 *  delete them all at once; the owner's own checkouts (and the folders around them) are never written to. */
export function workspaceNote(meta: Record<string, string | undefined>, root = ROOT, platform: string = process.platform): string {
  const ws = meta.workspace || root, work = WORK_DIR.replace(homedir(), "~");
  const repoLine = !meta.repo || !meta.workspace ? ws
    : !statSync(join(ws, ".git"), { throwIfNoEntry: false })?.isFile() // a linked worktree has a .git file, a clone a folder
    ? `${ws} — a folder for this task; Noob made no git worktree of ${meta.repo} in it. If you need the code and it is not there yet, clone it into this folder.`
    : `${ws} — your own git worktree of ${meta.repo}, made by Noob for this task (detached at the remote's default branch: fetch and create your branch here). The owner has their own checkout of it: never switch its branch, write files in it, or create worktrees or folders inside it or next to it (no \`../<repo>-x\`).`;
  return `${repoLine}   Scratch space (more checkouts, worktrees, logs, build targets): ${work} only — never the owner's source folders, never inside the hub folder ${root}, which syncs to the cloud. Name anything you add there after the task (e.g. ${work}/<repo>-${meta.id}, ${work}/${meta.id}-logs); if you need a second worktree, \`git worktree add ${work}/<repo>-${meta.id}-2\`. Remove extra worktrees (\`git worktree remove\`) once their branch is pushed and you return done; Noob removes the task's own workspace after the task closes.`
    + (usesTaskTmp(platform) ? ` Temporary files go in $TMPDIR (this task's own folder, removed after the task closes; \`mktemp\` uses it), never in /tmp: it is a small memory disk shared by every agent here, and once it is full their commands lose all output. Tell sub-agents the same.` : "");
}

/** Running agent processes by task id (so the owner can cancel one). */
export const agentProcs = new Map<string, { kill: (sig?: number | NodeJS.Signals) => void }>();

const short = (s: string, n = 120) => s.length > n ? s.slice(0, n - 1) + "…" : s;
const plain = (s: unknown) => typeof s === "string" ? redact(s).replace(/[\s\x00-\x1f]+/g, " ").trim() : "";
const FINDING = /^\s*FINDING[:：]\s*(.+)$/i;

/** Claude gives each todo a status. Codex exec gives only a completed bit, so show the first open item as current. */
export function planOf(input: any): PlanItem[] | null {
  const todos = input?.todos ?? input?.items ?? input?.plan;
  if (!Array.isArray(todos) || !todos.length) return null;
  const plan: PlanItem[] = [];
  for (const t of todos.slice(0, 20)) {
    const active = t?.status === "in_progress";
    const text = plain(active && t.activeForm ? t.activeForm : t?.content ?? t?.text ?? t?.step);
    if (!text) continue;
    plan.push({ text: short(text), state: t.status === "completed" || t.completed === true ? "done" : active ? "active" : "todo" });
  }
  const current = plan.find((t) => t.state === "todo");
  if (current && todos.every((t: any) => typeof t?.completed === "boolean" && !t.status)) current.state = "active";
  return plan.length ? plan : null;
}

type Step = { at: string; text: string; command?: string; item?: string };
const MAX_STEPS = 120;

/** One task run can span an account switch or a checkpoint. Only its latest activity goes into the heartbeat. */
export class RunProgress {
  plan?: PlanItem[];
  findings: { at: string; text: string }[] = [];
  log: Step[] = [];
  more = false;
  steps = 0;
  private activeTodo?: string;

  /** Match the zero-based indices in tasks/get. Only a new result bumps an old run out of its five summaries. */
  withLog(previous: RunLog, run: number, finished = false): RunLog {
    const shift = finished && run === RUNS_KEPT ? 1 : 0;
    const lines = [...(previous.log ?? []), ...this.log.map((s) => ({ ...s, run }))];
    let bytes = 0, keep = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l.run < shift || (l.run === run && keep >= MAX_STEPS)) break;
      bytes += Buffer.byteLength(JSON.stringify(l)) + 1;
      if (bytes > 32_000) break;
      keep++;
    }
    return { log: lines.slice(lines.length - keep).map((l) => ({ ...l, run: l.run - shift })),
      log_more: this.more || keep < lines.length || previous.log_more || undefined };
  }

  updatePlan(input: any) {
    const next = planOf(input);
    if (!next) return;
    const at = new Date().toISOString();
    for (const t of next) if (t.state === "done") t.at = this.plan?.find((p) => p.text === t.text && p.state === "done")?.at ?? at;
    // Claude changes "Reading the tests" back to "Read the tests" on completion. Keep its steps under that item.
    const was = this.plan?.find((t) => t.state === "active");
    if (was && this.activeTodo && next.some((t) => t.text === this.activeTodo))
      for (const l of this.log) if (l.item === was.text) l.item = this.activeTodo;
    this.activeTodo = Array.isArray(input.todos) ? short(plain(input.todos.find((t: any) => t?.status === "in_progress")?.content)) : undefined;
    this.plan = next;
  }

  report(message: string) {
    for (const line of message.split("\n")) {
      if (this.findings.length >= 6) break;
      const m = FINDING.exec(line.trimEnd());
      if (!m) continue;
      const text = short(plain(m[1]), 180);
      if (text && !this.findings.some((f) => f.text === text)) this.findings.push({ at: new Date().toISOString(), text });
    }
  }

  tool(name: string, input: any, prior?: Step) {
    const i = input ?? {};
    const raw = i.command ?? i.CommandLine;
    const command = typeof raw === "string" ? redact(raw).trim() : "";
    // Codex reports the launching shell too. Keep it on the command, skip it in the caption.
    const summary = command.replace(/\s+/g, " ").replace(/^(?:\S*[\\/])?(?:bash|zsh|sh) -l?c (['"])(.*)\1$/, "$2");
    const detail = plain(i.file_path || i.path || i.Path || i.TargetFile || i.pattern || i.Pattern || i.url || i.Url || i.query || i.Query);
    const description = plain(i.description || i.Description || i.Explanation);
    if (prior && !command && !detail && !description) return prior;
    const text = description || summary || [plain(name), detail].filter(Boolean).join(" · ");
    const step = prior ?? { at: new Date().toISOString(), text: "", item: this.plan?.find((t) => t.state === "active")?.text };
    step.text = short(text);
    if (command) step.command = short(command, 400);
    if (text.length > 120 || command.length > 400) this.more = true;
    if (!prior) {
      this.steps++;
      this.log.push(step);
      if (this.log.length > MAX_STEPS) { this.log.shift(); this.more = true; }
    }
    return step;
  }

  codex(item: any, prior?: Step) {
    switch (item?.type) {
      case "todo_list": case "plan": this.updatePlan(item); return;
      case "command_execution": return this.tool("Shell", item, prior);
      case "file_change": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const kind = changes.length === 1 ? changes[0]?.kind : "";
        const name = kind === "add" ? L("Add", "新增") : kind === "delete" ? L("Delete", "删除") : L("Edit", "编辑");
        return this.tool(name, { path: changes.map((c: any) => c?.path).filter(Boolean).join(", ") }, prior);
      }
      case "web_search": return this.tool(L("Search", "搜索"), { query: item.query }, prior);
      case "mcp_tool_call": case "tool_call": case "collab_tool_call":
        return this.tool([item.server, item.tool].filter(Boolean).join(" · "), item.arguments, prior);
    }
  }
}
export const liveRuns = new Map<string, RunProgress>();

/** One stream-json line as it goes into the run log: base64 images (a Read of a screenshot carries each one twice,
 * in `source.data` and `tool_use_result.file.base64`) become a short placeholder. Any other line is returned as is. */
export function stripImages(line: string): string {
  if (!line.includes('"base64"')) return line;
  let e: any;
  try { e = JSON.parse(line); } catch { return line; }
  let hit = false;
  const note = (b64: string, type: unknown) => { hit = true; return `[${type ?? "image"}, ${Math.floor(b64.length * 3 / 4)} bytes omitted]`; };
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    if (o.type === "base64" && typeof o.data === "string") o.data = note(o.data, o.media_type);
    if (typeof o.base64 === "string") o.base64 = note(o.base64, o.type);
    for (const v of Object.values(o)) walk(v);
  };
  walk(e);
  return hit ? JSON.stringify(e) : line;
}

const CLAUDE_PROMPT_BLOCKED = "Claude’s prompt hook blocked the request before it reached the model";

/** A run that died before reaching the provider — no tokens spent, no tool ran, so it is safe to spawn again. */
const UNREACHABLE = /Can't reach the API server|workspace routing discovery (?:failed|timed out)|connection_failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo/i;

/** Marker for a quiet process that should use the bounded stall-retry path. */
export const STALLED = "\n[stalled]";
/** Marker for a process stopped at its work deadline so the caller can run checkpoint recovery. */
export const RUN_LIMIT = "\n[run-limit]";
/** Marks a run ended by SIGKILL, which never comes from us: the machine ran out of memory (src/scope.ts). */
export const KILLED = "\n[killed]";

/** The MCP flags and environment of one run. Keys (shared ones from the team, or this machine's own variables) never
 *  go on the command line: Claude reads a private 0600 file that is removed when the run ends, Codex gets them in its
 *  environment through its env indirections. */
type McpLaunch = { args: string[]; env: Record<string, string>; file?: string; close?: () => Promise<void> };
export async function mcpLaunch(cli: string, cfg: Cfg, secrets?: Record<string, string>): Promise<McpLaunch> {
  // agy loads MCP from ~/.gemini/config/mcp_config.json (no --mcp-config flag).
  if (cli === "agy" || Array.isArray(cfg.clis?.[cli]?.command) || !Array.isArray(cfg.mcp_servers) || !cfg.mcp_servers.length) return { args: [], env: {} };
  const oauth = cfg.mcp_servers.some((s) => s && s.enabled !== false && canSignIn(s));
  const load = (force: boolean) => secrets ?? sharedSecrets(cfg, fetch, force ? 0 : undefined);
  const initial = await load(oauth);
  const env = { ...process.env, ...initial };
  const proxies: ReturnType<typeof startMcpProxy>[] = [];
  let file: string | undefined;
  const close = async () => {
    if (file) try { rmSync(file, { force: true }); } catch {}
    await Promise.all(proxies.map((p) => p.close()));
  };
  try {
    const list = sharedMcp(cfg, env, (url, key) => {
      // A Worker sign-out must not silently switch the run to a different local identity.
      const proxy = startMcpProxy(url, initial[key] ? async (force) => (await load(force))[key] : async () => process.env[key]);
      proxies.push(proxy);
      const localKey = `NOOB_MCP_PROXY_${proxies.length}`;
      env[localKey] = proxy.bearer;
      return { url: proxy.url, key: localKey };
    });
    if (!list.length) return { args: [], env: {} };
    if (cli === "codex") return { ...codexMcpLaunch(list, env), close };
    const dir = join(HOME_DIR, "run");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // a file left by a daemon that died mid-run: older than any run can last
    for (const f of readdirSync(dir)) try { const p = join(dir, f); if (Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true }); } catch {}
    file = join(dir, `mcp-${crypto.randomUUID()}.json`);
    writeFileSync(file, claudeMcpConfig(list, env), { mode: 0o600 });
    return { args: ["--mcp-config", file], env: {}, file, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** `retryEmpty` is internal: an empty completion gets exactly one rerun (see the end of the function). */
export async function runAgent(cli: string, prompt: string, cwd: string, cfg: Cfg, logFile: string, gateOverride = false,
  extraEnv: Record<string, string> = {}, retryEmpty = true, skills?: SkillSet, steering?: Steering, usedFiles?: Set<string>): Promise<string> {
  const timeoutMs = (cfg.clis?.timeout_minutes ?? 60) * 60_000;
  const stallMs = (cfg.clis?.stall_minutes ?? 20) * 60_000;
  const dir = cwd.replace(/^~/, homedir());
  // before the spawn: a throw after it would leave the agent running with no timeout, stall watch or drained pipes
  mkdirSync(P("logs", "runs"), { recursive: true });
  // a measurement holds this host (src/bench.ts): a new agent would run unpaused through it, so start after it
  while (leaseHeld()) await Bun.sleep(2000);
  const mcp: McpLaunch = await mcpLaunch(cli, cfg).catch(() => ({ args: [], env: {} }));
  const scope = `${logFile.split("/").pop()!.replace(/\.log$/, "")}-${Date.now()}`;
  let cmd, agyJson, streamed, proc, input;
  try {
    cmd = cliCommand(cli, cfg, gateOverride, [...mcp.args, ...skillArgs(skills, cli, cfg)], extraEnv);
    agyJson = cli === "agy" && cmd.includes("stream-json");
    streamed = cli === "claude" && cmd.includes("--input-format") && cmd[cmd.indexOf("--input-format") + 1] === "stream-json";
    input = streamed ? undefined : promptStdin(agyJson ? agyUserMessage(prompt) : prompt);
    proc = Bun.spawn(scoped(unshim(cmd), scope), {
      cwd: existsSync(dir) ? dir : ROOT, stdin: input?.stdin ?? "pipe", stdout: "pipe", stderr: "pipe",
      // Claude -p stops background subagents 10 min after the last turn; our own run limit bounds the run instead
      // NOOB_MODEL: the run's model, for signatures the agent's commands add (`noob slack reply`)
      env: { ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0", NOOB_MODEL: startModel(cli, cmd, extraEnv.CODEX_HOME) ?? "", ...mcp.env, ...extraEnv, HUB_DATA: ROOT },
    });
  } catch (err) {
    await mcp.close?.();
    throw err;
  } finally { input?.done(); }
  const stream = streamed ? claudeInput(proc.stdin as import("bun").FileSink, prompt, steering) : undefined;
  const exited = proc.exited.finally(mcp.close);
  const tid = extraEnv.NOOB_TASK || basename(logFile).match(/^([A-Z]-[\w-]*?\d{4})-\d{10,}/)?.[1];
  if (tid) { agentProcs.set(tid, proc); try { registerAgent(tid, proc.pid); } catch {} }
  // from here on, not after the streams end: a command the killed agent left behind may hold them open
  const swept = proc.exited.then((code) => (code === 137 ? stopScope(scope) : undefined));
  void proc.exited.then(() => {
    stream?.close();
    if (tid && agentProcs.get(tid) === proc) agentProcs.delete(tid);
    if (tid) try { unregisterAgent(tid, proc.pid); } catch {}
  });

  // Every chunk of output is a sign of life. Only assistant messages can report findings.
  const codexJson = cli === "codex" && cmd.includes("--json");
  const json = cmd.includes("stream-json") || codexJson;
  const act = { at: Date.now(), model: startModel(cli, cmd, extraEnv.CODEX_HOME) };
  const progress = (tid && liveRuns.get(tid)) || new RunProgress(), before = progress.steps, reported = progress.findings.length;
  const inFlight = new Map<string, { name: string; step: Step }>();
  let partial = ""; // agy sends its response a few characters at a time
  let resultText: string | undefined, assistantText = "", turnErrors = "", seenTurnError = "";
  let promptBlocked = false, eligibilityEOF = false;
  const touch = () => {
    act.at = Date.now();
    const last = progress.log.at(-1);
    if (tid) agentActivity.set(tid, { heard: stream?.heard, at: new Date(act.at).toISOString(), step: last?.text, command: last?.command, steps: progress.steps, model: act.model,
      plan: progress.plan, findings: progress.findings.length ? progress.findings : undefined });
  };
  touch();
  const onLine = (line: string) => {
    let e: any;
    try { e = JSON.parse(line); } catch { return line; }
    const inputEvent = stream?.event(e);
    if (inputEvent === "replay") return "";
    if (inputEvent === "failed") resultText = undefined; // an earlier result mustn't hide a quota wall on the owner's next turn
    if (cli === "claude") {
      const field = e.type === "result" && e.num_turns === 0 ? "result"
        : e.type === "system" && e.subtype === "informational" && e.level === "warning" ? "content" : undefined;
      if (field && typeof e[field] === "string" && e[field].startsWith("UserPromptSubmit operation blocked by hook:")) {
        // Claude can include the submitted prompt in both events. Keep it out of result parsing and the log.
        e[field] = CLAUDE_PROMPT_BLOCKED;
        line = JSON.stringify(e);
        if (field === "result") {
          promptBlocked = true;
          return line;
        }
      }
    }
    if (codexJson) {
      if (e.item && ["item.started", "item.updated", "item.completed"].includes(e.type)) {
        const id = e.item.id, step = progress.codex(e.item, inFlight.get(id)?.step);
        if (e.type === "item.completed") inFlight.delete(id);
        else if (step && id) inFlight.set(id, { name: e.item.type, step });
      }
      if (e.type === "item.completed" && e.item?.type === "command_execution" && e.item.exit_code === 0) { const text = String(e.item.command ?? ""); noteSkillUse(skills, { text }); noteFileUse(usedFiles, text); }
      const text = codexMessage(e);
      if (text !== undefined) { progress.report(text); assistantText += text + "\n\n"; }
      // quota/auth walls arrive here, not as assistant text. Keep them out of assistantText so an
      // empty run can still be retried, but put them in the text classify reads.
      const failure = codexTurnError(e);
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      return line;
    }
    if (agyJson) {
      const m = agyInitModel(e);
      if (m) act.model = m;
      const step = agyToolStep(e);
      if (step) {
        if (partial) { progress.report(partial); partial = ""; }
        const prev = inFlight.get(step.id);
        if (step.state === "ACTIVE") {
          inFlight.set(step.id, { name: step.isSubagent ? "Agent" : step.name, step: progress.tool(step.name, step.input, prev?.step) });
        } else {
          if (step.state === "DONE") { const text = JSON.stringify(step.input); noteSkillUse(skills, { text }); noteFileUse(usedFiles, text); }
          if (step.state === "DONE" || step.state === "ERROR") progress.tool(step.name, step.input, prev?.step);
          inFlight.delete(step.id);
        }
        return line;
      }
      const delta = agyTextDelta(e);
      if (delta !== undefined || e.step_update?.step_type === "agent_response") {
        assistantText += delta ?? "";
        partial += delta ?? "";
        const end = e.step_update.state === "DONE" ? partial.length : delta?.includes("\n") ? partial.lastIndexOf("\n") + 1 : 0;
        if (end) { progress.report(partial.slice(0, end)); partial = partial.slice(end); }
        return line;
      }
      const text = agyResult(e);
      if (text) { progress.report(text); resultText = resultText === undefined ? text : `${resultText}\n\n${text}`; }
      const failure = agyError(e);
      if (failure && agyEligibilityEOF(failure)) eligibilityEOF = true;
      if (failure && failure !== seenTurnError) { seenTurnError = failure; turnErrors += `ERROR: ${failure}\n`; }
      return line;
    }
    if (e.type === "system" && e.subtype === "init" && e.model) act.model = String(e.model);
    if (e.type === "assistant") {
      if (e.message?.model && !e.parent_tool_use_id) act.model = String(e.message.model);
      for (const c of e.message?.content ?? []) {
        if (c.type === "tool_use") {
          let label = c.name;
          if (c.name === "TodoWrite" && !e.parent_tool_use_id) {
            progress.updatePlan(c.input);
            label = progress.plan?.find((t) => t.state === "active")?.text ?? L("Update plan", "更新计划");
          }
          inFlight.set(c.id, { name: c.name, step: progress.tool(label, c.input) });
          const text = JSON.stringify(c.input ?? {});
          noteSkillUse(skills, { skill: c.name === "Skill" ? c.input?.skill : undefined, text });
          noteFileUse(usedFiles, text);
        }
        else if (c.type === "text" && !e.parent_tool_use_id && typeof c.text === "string") { progress.report(c.text); assistantText += c.text; }
      }
    } else if (e.type === "user") {
      for (const c of e.message?.content ?? []) if (c.type === "tool_result") inFlight.delete(c.tool_use_id);
    } else if (e.type === "result") {
      // a background task finishing starts another turn with its own result, so keep every turn's text: the real report
      // may be followed by "that notification changes nothing"
      const text = typeof e.result === "string" ? e.result : "";
      progress.report(text);
      resultText = resultText === undefined ? text : `${resultText}\n\n${text}`;
    }
    return line;
  };
  // the log exists from the start and grows with stdout, so a long or killed run still leaves its transcript;
  // a failed write only loses that early copy, the full log is written again at exit
  const logPart = (s: string, append = true) => {
    try { (append ? appendFileSync : writeFileSync)(logFile, s); } catch {}
  };
  logPart(`$ ${cmd.join(" ")}\n\n`, false);
  const read = async (stream: ReadableStream<Uint8Array>, lines: boolean, log = false) => {
    const dec = new TextDecoder();
    let all = "", buf = "";
    for await (const chunk of stream) {
      const t = dec.decode(chunk, { stream: true });
      if (lines) {
        buf += t;
        const parts = buf.split("\n");
        buf = parts.pop()!;
        if (parts.length) {
          const records = parts.map((line) => stripImages(onLine(line))).join("\n") + "\n";
          all += records;
          if (log) logPart(records);
        }
      } else {
        all += t;
        if (log) logPart(t);
      }
      touch();
    }
    if (lines && buf) all += stripImages(onLine(buf));
    return all;
  };

  let stalled = false, timedOut = false;
  // A work deadline is a checkpoint signal, not a quiet-process stall: the caller gets the reserved recovery window.
  // time spent paused by a measurement is not the agent's: the deadline moves out by it
  let pausedMs = 0, timer: ReturnType<typeof setTimeout>;
  const expire = () => {
    if (pausedMs > 0 || leaseHeld()?.paused.includes(proc.pid)) { const extra = Math.max(pausedMs, 30_000); pausedMs = 0; timer = setTimeout(expire, extra); return; }
    timedOut = true; proc.kill();
  };
  timer = setTimeout(expire, timeoutMs);
  // a run that has gone quiet: no output at all, and nothing slow in flight (a sub-agent may work quietly for long)
  const sleepState = { lastActivity: act.at, lastTick: Date.now() };
  const watch = setInterval(() => {
    const slow = [...inFlight.values()].some(({ name }) => /^(Task|Agent)$/.test(name));
    if (act.at > sleepState.lastActivity) sleepState.lastActivity = act.at;
    const lease = leaseHeld();
    if (lease) sleepState.lastActivity = Date.now(); // a measurement holds the host (src/bench.ts): quiet is expected
    if (lease?.paused.includes(proc.pid)) pausedMs += 30_000; // only time this agent was actually stopped moves its deadline
    const quiet = stallCheck(sleepState, Date.now(), 30_000, stallMs);
    act.at = sleepState.lastActivity;
    if (!slow && quiet) { stalled = true; proc.kill(); }
  }, 30_000);
  const [raw, err] = await Promise.all([read(proc.stdout, json, true), read(proc.stderr, false)]);
  const code = await exited;
  await swept;
  clearTimeout(timer);
  clearInterval(watch);
  if (partial) progress.report(partial);
  if (tid) agentActivity.delete(tid);
  writeFileSync(logFile, `$ ${cmd.join(" ")}\n(exit ${code})\n\n${raw}\n\n[stderr]\n${err}`);
  // A claim can quote JSON. Never let it become the result (or a wait_check) through the bare-JSON fallback.
  const response = (resultText ?? assistantText).split("\n").filter((line) => !FINDING.test(line.trimEnd())).join("\n");
  const blockedResult: Result = { status: "failed", summary: CLAUDE_PROMPT_BLOCKED };
  const text = promptBlocked && !response.trim()
    ? `\`\`\`json\n${JSON.stringify(blockedResult)}\n\`\`\``
    : response;
  const out = json ? text + turnErrors : raw;
  const last = progress.log.at(-1)?.text;
  if (timedOut) return `${out}${RUN_LIMIT} hit the ${Math.round(timeoutMs / 60_000)}-minute work limit${last ? `; last step: ${last}` : ""}`;
  if (stalled) return `${out}${STALLED} no output for ${Math.round(stallMs / 60_000)} minutes${last ? `; last step: ${last}` : ""}`;
  // A provider occasionally answers with an empty completion (no text, no tool call, exit 0) and Claude Code's own
  // "no visible output" retry gets nothing either. That is a flake of the tool chain, not the task failing: rerun the
  // same prompt once, and never hand the empty run back to the caller as the task's result.
  // Do not retry when the run already used a tool or printed visible assistant text: an empty final result can still
  // sit on top of side effects (a posted comment, a commit), and replaying the prompt would repeat them. `out` is only
  // the final/assistant text, so also require no new steps and no accumulated assistantText.
  // The same holds for a run that never reached the provider: a DNS or connection failure kills every task running at
  // that moment, and the CLI exits non-zero having burnt no tokens and touched nothing, so replaying is free of side
  // effects. The second spawn re-resolves DNS and walks the CLI's own connect retries again.
  const nothingRan = progress.steps === before && progress.findings.length === reported && !assistantText.trim();
  // A separate transport warning must not override evidence that an agy session already ran.
  const unreachable = nothingRan && !!code && (eligibilityEOF ? agyStartupDisconnect(raw) : UNREACHABLE.test(`${out}\n${err}`));
  if (retryEmpty && nothingRan && (unreachable || (!out.trim() && !code))) {
    const first = readFileSync(logFile, "utf8");
    const again = await runAgent(cli, prompt, cwd, cfg, logFile, gateOverride, extraEnv, false, skills, steering, usedFiles);
    const why = unreachable ? "an unreachable API" : "an empty response";
    writeFileSync(logFile, `${first}\n\n[retried after ${why}]\n${readFileSync(logFile, "utf8")}`); // keep both attempts
    return again;
  }
  return out + (code === 137 ? KILLED : "") + (code ? `\n[exit ${code}] ${err.slice(-2000)}` : "");
}

const BLOCKS = /```blocks[^\S\n]*\n([\s\S]*?)\s*```/g;
/** The fence right before a result, closed or not. One further up belongs to an earlier turn, whose figures are out of date. */
const BLOCKS_LAST = /```blocks[^\S\n]*\n((?:(?!```)[\s\S])*?)\s*(?:```\s*)?$/;

/** The agent's result. Its blocks are read apart: a broken one costs that block, never the result. */
export function parseResult(out: string): Result {
  const [{ blocks: inside, blocks_dropped: _, ...r }, fence] = resultOf(out);
  let given: unknown = inside;
  if (fence !== undefined) try { given = JSON.parse(fence); } catch { try { given = JSON.parse(repairJson(fence)); } catch { given = [fence]; } }
  const { blocks, dropped } = readBlocks(given, r.status === "needs_decision");
  // null stands for what was left out: the app counts it as something it cannot show, and says so
  return { ...r, ...(blocks.length || dropped ? { blocks: dropped ? [...blocks, null] : blocks } : {}), ...(dropped ? { blocks_dropped: dropped } : {}) };
}

/** The last usable result of a reply, and the blocks fence that stands right before it. */
function resultOf(out: string): [Result, string?] {
  for (const m of [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].reverse()) {
    for (const text of [m[1], repairJson(m[1])]) {
      const r = parsed(text);
      if (r) return [r, out.slice(0, m.index).match(BLOCKS_LAST)?.[1]];
    }
  }
  // codex (and others) sometimes end the reply with a bare JSON object instead of a fenced block
  const bare = out.replace(BLOCKS, "").match(/\{[\s\S]*\}/);
  if (bare) {
    const r = parsed(bare[0]) ?? parsed(repairJson(bare[0]));
    if (r) return [r, [...out.matchAll(BLOCKS)].at(-1)?.[1]];
  }
  return [{ status: "failed", summary: `agent returned no result block. tail: ${out.slice(-300)}` }];
}

const RESULT_STATUSES = new Set<string>(["done", "needs_decision", "failed", "delegated", "waiting"]);

function parsed(text: string): Result | null {
  try {
    const r = JSON.parse(text);
    // Reject non-result JSON payloads (e.g. stderr `AGY_ERROR: {"status":"RESOURCE_EXHAUSTED",...}`) so
    // callers see status="failed" and run classify() for quota cooldown and account failover.
    if (typeof r?.status !== "string" || !RESULT_STATUSES.has(r.status)) return null;
    // a model may omit the summary (e.g. a menu run that only dispatches followups); never show "undefined" to the owner
    if (typeof r.summary !== "string" || !r.summary.trim()) {
      const titles = Array.isArray(r.followups) ? r.followups.map((f: { title?: string }) => f?.title).filter(Boolean) : [];
      r.summary = titles.length ? `Dispatched ${titles.length}: ${titles.join("; ")}` : `(${r.status}, no summary)`;
    }
    return r;
  } catch { return null; }
}

/** Models occasionally put a literal line break, a bare `"` or a lone backslash inside a JSON string, or a stray word between members. Keep the text, make the block parseable.
 * A `"` inside a string is a stray quote unless the next non-space character can follow a value (`:`, `,`, `}`, `]`, end). */
function repairJson(json: string): string {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (escaped) { out += c; escaped = false; continue; }
    if (c === "\\") {
      // a lone backslash, e.g. a Windows path like `D:\`, is not a JSON escape: keep it as a literal backslash
      if (inString && !/["\\/bfnrtu]/.test(json[i + 1] ?? "")) { out += "\\\\"; continue; }
      out += c; escaped = true; continue;
    }
    if (c === '"') {
      if (!inString) { inString = true; out += c; continue; }
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j++;
      const next = json[j] ?? "";
      if (next === "" || next === "," || next === ":" || next === "}" || next === "]") { inString = false; out += c; }
      else out += '\\"';
      continue;
    }
    if (!inString && /[A-Za-z_]/.test(c)) {
      // a stray bare word between members (codex wrote `"…",\n tml "channels"` in T-2208) is noise: drop it,
      // keeping the JSON literals and a number's exponent
      const word = /^[A-Za-z_]+/.exec(json.slice(i))![0];
      if (/^(true|false|null)$/.test(word) || /[\d.]$/.test(out)) out += word;
      i += word.length - 1;
      continue;
    }
    if (inString && c === "\n") out += "\\n";
    else if (inString && c === "\r") out += "\\r";
    else if (inString && c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

/** The models that route each owner message, fastest first: a choice made within seconds, not a judgement.
 * `[router] cli/model` in config.toml puts one first; the others are fallbacks when its CLI is missing or fails. */
const ROUTERS = [
  { cli: "claude", model: "claude-haiku-5-5" },
  { cli: "codex", model: "gpt-6-luna" },
  { cli: "agy", model: AGY_FAST_MODEL },
];

/** One quick structured call for routing (the fastest model available); null when none answered.
 * Uses `onAccounts` so shared keys (Settings → Claude) and account failover apply here just as in chat and judge. */
export async function quickAsk(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  const own = isAgentCli(cfg.router?.cli) ? [{ cli: cfg.router.cli, model: String(cfg.router.model ?? "") }] : [];
  let log = "";
  let result: any = null;
  for (const r of [...own, ...ROUTERS.filter((x) => x.cli !== own[0]?.cli)]) {
    if (!Bun.which(r.cli)) continue;
    const isAgy = r.cli === "agy";
    const model = r.model || (r.cli === "claude" ? "claude-haiku-5-5" : isAgy ? AGY_FAST_MODEL : "gpt-6-luna");
    result = await onAccounts(cfg, r.cli, async (a) => {
      const env = accountEnv(a);
      const cmd = r.cli === "claude"
        ? ["claude", "-p", "--output-format", "text", "--tools", "", "--strict-mcp-config", ...(model ? ["--model", model] : []), ...claudeAuthArgs(env)]
        : isAgy
          ? ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", model, "--settings", agySettingsJson([], { readOnly: true, apiKey: env.NOOB_AGY_AUTH === "api" })]
          : [...codexExec(cfg, "low"), "--sandbox", "read-only", ...(model ? ["-m", model] : []), "-"];
      const input = promptStdin(isAgy ? agyUserMessage(prompt) : prompt);
      const proc = Bun.spawn(unshim(cmd), { cwd: ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
      input.done();
      const timer = setTimeout(() => proc.kill("SIGKILL"), (cfg.router?.timeout_seconds ?? 45) * 1000);
      const [raw, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      clearTimeout(timer);
      const out = isAgy ? agyMessages(raw) : raw;
      log += `${r.cli}/${a.name} ${model}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
    });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}

/** One-shot structured call (used by the judge). It runs on the CLI's usable accounts in order, like a task: the bare
 * default login stayed on a cooldown that tasks failed over from (claude/default → claude/api), so every judge call
 * returned nothing and each card reached the owner as a judge "error" (D-J0079 onward, 2026-11-27). When every account
 * of the configured CLI fails or hits quota, it falls back to another installed CLI rather than dropping the ruling. */
export async function ask(prompt: string, cfg: Cfg, logFile: string): Promise<any> {
  const primary = cfg.judge?.cli ?? "claude";
  const fallbacks = ["claude", "agy", "codex"].filter((c) => c !== primary && Bun.which(c));
  const clis = Bun.which(primary) || !fallbacks.length ? [primary, ...fallbacks] : fallbacks;
  let log = "";
  let result: any = null;
  for (const cli of clis) {
    result = await onAccounts(cfg, cli, async (a) => {
      const env = accountEnv(a);
      const isAgy = cli === "agy";
      const model = cli === primary ? cfg.judge?.model : undefined;
      const effort = cli === primary ? claudeEffort(cfg.judge?.effort) : undefined;
      const cmd = cli === "claude"
        ? ["claude", "-p", "--output-format", "text", "--model", model || "claude-opus-5-6", ...(effort ? ["--effort", effort] : []), "--tools", "", ...claudeAuthArgs(env)]
        : isAgy
          ? ["agy", "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", model || AGY_DEFAULT_MODEL, "--settings", agySettingsJson([], { readOnly: true, apiKey: env.NOOB_AGY_AUTH === "api" })]
          : [...codexExec(cfg), ...(model ? ["-m", model] : []), "-"];
      const input = promptStdin(isAgy ? agyUserMessage(prompt) : prompt);
      const proc = Bun.spawn(unshim(cmd), { cwd: ROOT, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
      input.done();
      const timer = setTimeout(() => proc.kill("SIGKILL"), (cfg.judge?.timeout_minutes ?? 10) * 60_000); // runs inside locked()
      const [raw, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      await proc.exited;
      clearTimeout(timer);
      const out = isAgy ? agyMessages(raw) : raw;
      log += `${cli}/${a.name}\n${out}${err ? `\n[stderr] ${err.slice(-1000)}` : ""}\n`;
      const m = [...out.matchAll(/```json\s*(\{[\s\S]*?\})\s*```/g)].pop() ?? out.match(/(\{[\s\S]*\})/);
      try { return { result: JSON.parse(m![1]), output: out }; } catch { return { result: null, output: `${out}\n${err}` }; }
    });
    if (result) break;
  }
  mkdirSync(P("logs", "runs"), { recursive: true });
  writeFileSync(logFile, log);
  return result;
}
