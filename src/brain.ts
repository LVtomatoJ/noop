// Chat brain: the owner's main channel, ChatGPT-style. Every owner message that isn't a bare decision answer ("D-0012 A")
// goes to a fast model (via a local CLI on the primary daemon) that runs a short agent loop over
// noob's own tools (cloud/src/tools.ts — the same tools the MCP server offers): it can answer directly, look things up,
// create/amend/cancel/reprioritise tasks, answer decisions and write memory. No canned replies: when it has
// nothing useful to say it posts nothing.
//
// Credential locality: the model runs here, under the owner's own CLI login. The Cloudflare Worker never sees it:
// owner messages reach this daemon over the existing owner→fleet inbox, and the
// reply goes back as a normal feed event.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { type Account, accountEnv, accounts, claudeAuthArgs, classify, reportFailure, sharedKeyId, usable } from "./accounts";
import { AGY_FAST_FALLBACK_MODEL, AGY_FAST_MODEL, agyError, agyResult, agySettingsJson, agyUserMessage } from "./agy-output";
import { codexExec, codexMessage, codexTurnError } from "./codex-output";
import { messageMark } from "./steer";
import { sharedSecrets } from "./secrets";
import { channelPrompt } from "./channels";
import { skillStore } from "./skills";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { type AgentCli, type Cfg, DATA, HOME_DIR, L, P, cliName, isAgentCli, loadConfig, _commitPush, _pull, journal, localTimeZone, locked, now, promptStdin, readDoc, today, unshim, writeDoc } from "./core";
import { type CardLine, type Ev, type FileRow, type TaskLine, type ToolStore, type WriteOp, cardLine, taskLine, isWrite, listDecisions, parseDoc, listRoutines, listTasks, similarOpenTasks, editMemoryEntry, runTool, toolsFor, writeOp } from "../cloud/src/tools";

// ---------------------------------------------------------------- the local tool store (the data repo on this machine)

/** What the daemon does for each write; injected so tests (and the cloud) can stand in. */
export type Acts = { [K in WriteOp["tool"]]?: (op: Extract<WriteOp, { tool: K }>) => Promise<Record<string, unknown>> };

/** What `lines` read last, per file: a list needs the text of the few files that changed since, not of thousands. */
const lineCache = new Map<string, { mtime: number; size: number; line: TaskLine | CardLine | null }>();
export function localStore(o: { acts: Acts; status: () => any; feed: () => { ts: string; [k: string]: any }[]; root?: string; github?: ToolStore["github"] }): ToolStore {
  const root = o.root ?? DATA;
  const row = (abs: string): FileRow => ({ path: relative(root, abs).replaceAll("\\", "/"), text: readFileSync(abs, "utf8"), updated: statSync(abs).mtime.toISOString() });
  const walk = (dir: string): string[] => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".md") || e.name.endsWith(".toml") ? [join(dir, e.name)] : []);
  };
  const safe = (p: string) => !p.includes("..") && !p.startsWith("/");
  return {
    read: (p) => (safe(p) && existsSync(join(root, p)) && statSync(join(root, p)).isFile() ? row(join(root, p)) : null),
    exists: (p) => safe(p) && existsSync(join(root, p)) && statSync(join(root, p)).isFile(),
    list: (d) => (safe(d) ? walk(join(root, d)).sort().reverse().slice(0, 2000).map(row) : []),
    lines: ((dir: "tasks/" | "decisions/") => {
      const parse = dir === "tasks/" ? taskLine : cardLine;
      return walk(join(root, dir)).flatMap((abs) => {
        const st = statSync(abs, { throwIfNoEntry: false });
        if (!st) return []; // moved to its next folder since the listing
        let hit = lineCache.get(abs);
        if (!hit || hit.mtime !== st.mtimeMs || hit.size !== st.size) try { lineCache.set(abs, hit = { mtime: st.mtimeMs, size: st.size, line: parse(row(abs)) }); } catch { return []; }
        return hit.line ? [hit.line] : [];
      });
    }) as ToolStore["lines"],
    status: o.status,
    events: (after, limit) => o.feed().map((ev, i) => ({ seq: i + 1, ev: ev as Ev })).filter((r) => r.seq > after).slice(0, limit),
    lastSeq: () => o.feed().length,
    github: o.github,
    skills: async (p) => (await skillStore(p))?.json ?? null,
    act: async (op) => {
      const fn = o.acts[op.tool] as ((op: WriteOp) => Promise<Record<string, unknown>>) | undefined;
      if (!fn) throw new Error(`${op.tool} is not available here`);
      return fn(op);
    },
  };
}

/** Live state of a PR (or, failing that, an issue) through `gh`, trimmed to what a status answer needs. */
export async function githubItem(repo: string, number: number, run = ghJson): Promise<Record<string, unknown>> {
  const pr = await run(["pr", "view", String(number), "-R", repo, "--json",
    "title,state,isDraft,mergedAt,closedAt,author,reviewDecision,mergeable,headRefOid,updatedAt,statusCheckRollup,latestReviews,comments,commits"]);
  if (pr) {
    const checks = (pr.statusCheckRollup ?? []) as any[];
    const count = (f: (c: any) => boolean) => checks.filter(f).length;
    return {
      kind: "pr", repo, number, title: pr.title, state: pr.state, draft: pr.isDraft, merged_at: pr.mergedAt, closed_at: pr.closedAt,
      author: pr.author?.login, review_decision: pr.reviewDecision, mergeable: pr.mergeable, head: String(pr.headRefOid ?? "").slice(0, 7), updated_at: pr.updatedAt,
      checks: { total: checks.length, failed: count((c) => /FAILURE|ERROR|TIMED_OUT/.test(c.conclusion ?? c.state ?? "")), pending: count((c) => !c.conclusion && c.status && c.status !== "COMPLETED") },
      reviews: (pr.latestReviews ?? []).map((r: any) => ({ by: r.author?.login, state: r.state, at: r.submittedAt })),
      last_commit_at: (pr.commits ?? []).at(-1)?.committedDate,
      last_comments: (pr.comments ?? []).slice(-2).map((c: any) => ({ by: c.author?.login, at: c.createdAt, text: String(c.body ?? "").slice(0, 400) })),
    };
  }
  const is = await run(["issue", "view", String(number), "-R", repo, "--json", "title,state,closedAt,author,updatedAt,comments"]);
  if (!is) throw new Error(`${repo}#${number} not found or gh unavailable`);
  return {
    kind: "issue", repo, number, title: is.title, state: is.state, closed_at: is.closedAt, author: is.author?.login, updated_at: is.updatedAt,
    last_comments: (is.comments ?? []).slice(-2).map((c: any) => ({ by: c.author?.login, at: c.createdAt, text: String(c.body ?? "").slice(0, 400) })),
  };
}

async function ghJson(args: string[]): Promise<any | null> {
  try {
    const p = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), 20_000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    return (await p.exited) === 0 ? JSON.parse(out) : null;
  } catch { return null; }
}

/** A task is one conversation: the owner's message on a finished task puts it back in the queue, same id, its runs as context. */
export function reopenTask(file: string, text: string) {
  const { meta, body } = readDoc(file);
  const pin = meta.cli_restore !== undefined
    ? { cli: meta.cli_restore === "auto" ? undefined : meta.cli_restore, cli_restore: undefined }
    : {};
  writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, ...pin, claimed_by: undefined, status: undefined, finished: undefined, wake_at: undefined, decision: undefined, attempt: undefined, killed_runs: undefined, resumed: "yes" },
    `${body}\n\n## Owner follow-up ${now()}\n> ${text.replace(/\n/g, "\n> ")}\n\nReopened by the owner's message above: the earlier runs are your context, act on it now.\n`);
  unlinkSync(file);
}

const quoted = (text: string) => `> ${text.replace(/\n/g, "\n> ")}\n`;
/** These words of the message are on the task already. One message can bring a task several additions. */
export const hasFollowUp = (body: string, text: string, message: string) =>
  body.split(/\n## Owner follow-up \S+\n/).some((part) => part.startsWith(`${quoted(text)}${messageMark(message)}\n`));

/** The owner added to an open task: a queued or running one gets it on top of its request (a running one reruns if it missed it),
 * a waiting one is woken to act on it now. Their words never open a gate: only an answered card does (decisions.ts), and an
 * approval a card already gave stays (gates.ts). */
export function addFollowUp(file: string, text: string, waiting: boolean, message?: string) {
  const { meta, body } = readDoc(file);
  const mark = message && /^[\w:-]{1,100}$/.test(message) ? messageMark(message) : "";
  if (mark && hasFollowUp(body, text, message!)) return;
  const added = `${body}\n\n## Owner follow-up ${now()}\n${quoted(text)}${mark}`;
  if (!waiting || meta.after_run) return writeDoc(file, meta, added);
  const kids = meta.children ? ` Its sub-tasks (${meta.children}) may still be open: check them, don't start them again.` : "";
  writeDoc(P("tasks", "inbox", `${meta.id}.md`), { ...meta, claimed_by: undefined, status: undefined, wake_at: undefined, resumed: "yes" },
    `${added}\nWoken from waiting by the owner's message above: act on it now.${kids}\n`);
  unlinkSync(file);
}

/** Writes that only touch task metadata or memory files: done right here (git-synced data repo). */
export function dataActs(host: string, io = { pull: _pull, push: _commitPush }): Acts {
  const pull = () => io.pull(), push = (m: string) => io.push(m);
  const findTask = (id: string, dirs: string[]) => dirs.map((d) => P("tasks", d, `${id}.md`)).find(existsSync);
  return {
    set_priority: (op) => locked(async () => {
      await pull();
      const f = findTask(op.id, ["inbox", "active", "waiting", "blocked"]);
      if (!f) return { ok: false, error: `${op.id} is not open` };
      const { meta, body } = readDoc(f);
      writeDoc(f, { ...meta, priority: op.priority }, body);
      journal(host, `↕️ ${op.id} priority → ${op.priority} (owner chat)`);
      await push(`[${host}] priority ${op.id} ${op.priority}`);
      return { ok: true, id: op.id, priority: op.priority };
    }),
    remember: (op) => locked(async () => {
      await pull();
      const f = P(...op.file.split("/"));
      mkdirSync(join(f, ".."), { recursive: true });
      const line = `- ${op.text.replace(/\s*\n\s*/g, " ")} _(owner, ${today()}, via chat)_\n`;
      const prev = existsSync(f) ? readFileSync(f, "utf8") : "";
      if (prev.includes(op.text.trim())) return { ok: true, file: op.file, note: "already there" };
      writeFileSync(f, prev && !prev.endsWith("\n") ? `${prev}\n${line}` : prev + line);
      journal(host, `🧠 remembered in ${op.file}: ${op.text.slice(0, 80)}`);
      await push(`[${host}] memory ${op.file}`);
      return { ok: true, file: op.file };
    }),
    edit_memory: (op) => locked(async () => {
      await pull();
      const f = P(...op.file.split("/"));
      if (!existsSync(f)) return { ok: false, error: `${op.file} not found` };
      const edit = editMemoryEntry(readFileSync(f, "utf8"), op.match, op.text);
      if (typeof edit === "string") return { ok: false, error: edit };
      writeFileSync(f, edit.text);
      journal(host, `🧠 ${op.text ? "edited" : "deleted"} in ${op.file}: ${edit.entry.replace(/\s*\n\s*/g, " ").slice(0, 300)}`);
      await push(`[${host}] memory ${op.file}`);
      return { ok: true, file: op.file, [op.text ? "replaced" : "deleted"]: edit.entry };
    }),
  };
}

// ---------------------------------------------------------------- chat models

export interface Model {
  /** One conversation: send a user turn, get the assistant's text. close() when done. */
  open(system: string): Promise<{ send(text: string): Promise<string>; close(): void }>;
}

const BRAIN_DIR = join(HOME_DIR, "brain"); // empty cwd for the chat CLIs

function openChatAccounts(cfg: Cfg, cli: AgentCli, system: string, open: (account: Account, system: string) => ReturnType<Model["open"]>) {
  const models: Model[] = accounts(cfg, cli).filter(usable).map((account) => ({
    open: async (prompt) => {
      const session = await open(account, prompt);
      return {
        close: () => session.close(),
        send: async (text) => {
          try { return await session.send(text); }
          catch (error) {
            const kind = classify(String(error));
            if (kind) await reportFailure(account, kind, String(error), cfg);
            throw error;
          }
        },
      };
    },
  }));
  if (!models.length) throw new Error(`No ${cli === "agy" ? "Agy" : cliName(cli)} account available`);
  return new FallbackModel(models, undefined, (err) => classify(String(err)) !== null).open(system);
}

/** `claude -p` in stream-json mode, spawned ahead of time so a message only pays for the model call (~1.5 s), not the
 * CLI start (~2 s). One process per conversation (no history carries over); the next one is spawned as this one is used. */
class ClaudeProcessModel implements Model {
  private next: { proc: ReturnType<typeof Bun.spawn>; system: string } | null = null;
  constructor(private model = "claude-haiku-5-5", private cli = "claude", private timeoutMs = 45_000, private account?: Account) {}
  private spawn(system: string) {
    mkdirSync(BRAIN_DIR, { recursive: true });
    const authEnv = this.account ? accountEnv(this.account) : {};
    const proc = Bun.spawn([this.cli, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model", this.model, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
      "--no-session-persistence", "--system-prompt", system, ...claudeAuthArgs(authEnv)], { cwd: BRAIN_DIR, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...userSettingsEnv(), ...authEnv } });
    return { proc, system };
  }
  /** Spawn the next process now (the daemon calls this at start), so the first message is fast too. */
  warm(system: string) { if (!this.next || this.next.system !== system || this.next.proc.exitCode !== null) { this.next?.proc.kill(); this.next = this.spawn(system); } }
  async open(system: string) {
    this.warm(system);
    const { proc } = this.next!;
    this.next = null;
    setTimeout(() => this.warm(system), 0); // the one after
    const stdin = proc.stdin as import("bun").FileSink;
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    const nextResult = async (): Promise<string> => {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          let m: any; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === "result") { if (m.is_error) throw new Error(String(m.result ?? m.subtype)); return String(m.result ?? ""); }
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("model process ended");
        buf += dec.decode(value, { stream: true });
      }
    };
    return {
      send: async (text: string) => {
        stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");
        stdin.flush();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([nextResult(), new Promise<string>((_, rej) => { timer = setTimeout(() => rej(new Error("model timeout")), this.timeoutMs); })]);
        } finally { clearTimeout(timer); }
      },
      close: () => { try { stdin.end(); } catch {} proc.kill(); },
    };
  }
}

/** Chat shares the task runner's account priority, cooldowns, and assisted login. */
export class ClaudeModel implements Model {
  private processes = new Map<string, ClaudeProcessModel>();
  constructor(private model = "claude-haiku-5-5", private cli = "claude", private timeoutMs = 45_000) {}
  private candidates() {
    return accounts(loadConfig(), "claude").filter(usable);
  }
  private process(a: Account) {
    // The shared token is part of the key: a process spawned with an old (or no) token keeps that env for good.
    const key = `${a.name}:${a.auth ?? "default"}:${sharedKeyId(a)}`;
    let model = this.processes.get(key);
    if (!model) {
      model = new ClaudeProcessModel(this.model, this.cli, this.timeoutMs, a);
      this.processes.set(key, model);
    }
    return model;
  }
  // Shared keys (Settings → Keys) come from the Worker: a process spawned before they arrive runs without the
  // setup-token, fails "Not logged in", and parks the subscription as if the shared token were rejected.
  warm(system: string) {
    void sharedSecrets(loadConfig()).catch(() => {}).then(() => { const a = this.candidates()[0]; if (a) this.process(a).warm(system); });
  }
  async open(system: string) {
    const cfg = loadConfig();
    await sharedSecrets(cfg).catch(() => {});
    return openChatAccounts(cfg, "claude", system, (a, prompt) => this.process(a).open(prompt));
  }
}

/** Warm `agy` process in stream-json mode for chat brain: embeds system prompt on turn 1 and keeps the session open
 *  across tool-lookup rounds so subsequent turns pay only the model call. */
class AgyProcessModel implements Model {
  private next: ReturnType<typeof Bun.spawn> | null = null;
  constructor(private model = AGY_FAST_MODEL, private cli = "agy", private timeoutMs = 45_000, private account?: Account) {}
  private spawn() {
    mkdirSync(BRAIN_DIR, { recursive: true });
    const authEnv = this.account ? accountEnv(this.account) : {};
    return Bun.spawn([this.cli, "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
      "--model", this.model, "--settings", agySettingsJson([], { readOnly: true, apiKey: authEnv.NOOB_AGY_AUTH === "api" })],
      { cwd: BRAIN_DIR, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...authEnv } });
  }
  warm() { if (!this.next || this.next.exitCode !== null) { this.next?.kill(); this.next = this.spawn(); } }
  async open(system: string) {
    this.warm();
    const proc = this.next!;
    this.next = null;
    setTimeout(() => this.warm(), 0);
    const stdin = proc.stdin as import("bun").FileSink;
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    let first = true;
    const nextResult = async (): Promise<string> => {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          let m: any; try { m = JSON.parse(line); } catch { continue; }
          const err = agyError(m);
          if (err) throw new Error(err);
          const text = agyResult(m);
          if (text !== undefined) return text;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("model process ended");
        buf += dec.decode(value, { stream: true });
      }
    };
    return {
      send: async (text: string) => {
        const content = first ? `${system}\n\n---\n\n${text}` : text;
        first = false;
        stdin.write(agyUserMessage(content));
        stdin.flush();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([nextResult(), new Promise<string>((_, rej) => { timer = setTimeout(() => rej(new Error("model timeout")), this.timeoutMs); })]);
        } finally { clearTimeout(timer); }
      },
      close: () => { try { stdin.end(); } catch {} proc.kill(); },
    };
  }
}

/** Chat brain backed by Antigravity CLI (`agy`), sharing the task runner's account state and cooldowns. */
export class AgyModel implements Model {
  private processes = new Map<string, AgyProcessModel>();
  constructor(private model = AGY_FAST_MODEL, private cli = "agy", private timeoutMs = 45_000) {}
  private candidates() {
    return accounts(loadConfig(), "agy").filter(usable);
  }
  private process(a: Account) {
    const key = `${a.name}:${a.auth ?? "default"}:${sharedKeyId(a)}`;
    let model = this.processes.get(key);
    if (!model) {
      model = new AgyProcessModel(this.model, this.cli, this.timeoutMs, a);
      this.processes.set(key, model);
    }
    return model;
  }
  warm() {
    void sharedSecrets(loadConfig()).catch(() => {}).then(() => { const a = this.candidates()[0]; if (a) this.process(a).warm(); });
  }
  async open(system: string) {
    const cfg = loadConfig();
    await sharedSecrets(cfg).catch(() => {});
    return openChatAccounts(cfg, "agy", system, (a, prompt) => this.process(a).open(prompt));
  }
}

/** Codex exec is one-shot. Keep the short chat turn history in memory, including Noob's tool results. */
class CodexModel implements Model {
  constructor(private model: string, private timeoutMs: number) {}

  async open(system: string) {
    const cfg = loadConfig();
    return openChatAccounts(cfg, "codex", system, async (account, prompt) => {
      const history: string[] = [];
      const env = { ...process.env, ...accountEnv(account) };
      return {
        send: async (text) => {
          const input = `User:\n${text}`;
          const reply = await this.exec([prompt, ...history, input].join("\n\n"), env, cfg);
          history.push(input, `Assistant:\n${reply}`);
          return reply;
        },
        close() {},
      };
    });
  }

  private async exec(prompt: string, env: Record<string, string | undefined>, cfg: Cfg) {
    mkdirSync(BRAIN_DIR, { recursive: true });
    // The CLI uses the account's login. Noob supplies and runs the chat tools.
    const cmd = unshim([...codexExec(cfg, "low"), "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
      "--sandbox", "read-only", "--model", this.model,
      "--disable", "shell_tool", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
      "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "image_generation", "--disable", "view_image",
      "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
      "-c", "project_doc_max_bytes=0", "-"]);
    const input = promptStdin(prompt);
    let proc;
    try { proc = Bun.spawn(cmd, { cwd: BRAIN_DIR, stdin: input.stdin, stdout: "pipe", stderr: "pipe", env }); }
    finally { input.done(); }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, this.timeoutMs);
    try {
      const [stdout, stderr, status] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
      if (timedOut) throw new Error("model timeout");
      let reply: string | undefined;
      let failure: string | undefined;
      for (const line of stdout.split("\n")) {
        let event: unknown;
        try { event = JSON.parse(line); } catch { continue; }
        if (!event) continue;
        reply = codexMessage(event) ?? reply;
        failure = codexTurnError(event) ?? failure;
      }
      if (status !== 0 || !reply?.trim()) throw new Error(failure ?? (stderr.trim().slice(-4000) || "Codex returned no reply"));
      return reply;
    } finally { clearTimeout(timer); }
  }
}

export type RouterTarget = { cli: AgentCli; model: string };

const routerModels: Record<AgentCli, string> = { claude: "claude-haiku-5-5", agy: AGY_FAST_MODEL, codex: "gpt-6-luna" };

function parseRouterTarget(entry: unknown, defaultCli: AgentCli): RouterTarget | null {
  if (entry && typeof entry === "object") {
    const e = entry as { cli?: unknown; model?: unknown };
    const cli = isAgentCli(e.cli) ? e.cli : defaultCli;
    const model = typeof e.model === "string" && e.model.trim() ? e.model.trim() : routerModels[cli];
    return { cli, model };
  }
  if (typeof entry !== "string" || !entry.trim()) return null;
  const s = entry.trim();
  if (isAgentCli(s)) return { cli: s, model: routerModels[s] };
  const colon = s.indexOf(":");
  if (colon > 0) {
    const prefix = s.slice(0, colon);
    const rest = s.slice(colon + 1).trim();
    if (isAgentCli(prefix)) return { cli: prefix, model: rest || routerModels[prefix] };
  }
  return { cli: defaultCli, model: s };
}

/** Resolve `[router]` config into an ordered primary + fallback chain.
 *  - `router.cli`: `"claude"` (default), `"agy"`, or `"codex"`
 *  - `router.model`: primary model, defaulting to the CLI's fast model above
 *  - `router.fallback`: list of `"model"`, `"cli:model"`, `"cli"`, or `{ cli, model }`.
 *    When omitted, tries the primary CLI's alternate model where applicable, then the other installed CLIs. */
export function resolveRouterChain(cfg: Cfg, installed: (cli: string) => boolean = (c) => !!Bun.which(c)): RouterTarget[] {
  const configuredCli: unknown = cfg.router?.cli;
  const cli = isAgentCli(configuredCli) ? configuredCli : "claude";
  const primary: RouterTarget = {
    cli,
    model: typeof cfg.router?.model === "string" && cfg.router.model.trim() ? cfg.router.model.trim() : routerModels[cli],
  };
  let fallbacks: RouterTarget[];
  if (Array.isArray(cfg.router?.fallback)) {
    fallbacks = (cfg.router.fallback as unknown[]).map((e) => parseRouterTarget(e, cli)).filter((x): x is RouterTarget => !!x);
  } else {
    const otherClis: AgentCli[] = ["claude", "agy", "codex"];
    fallbacks = otherClis.filter((other) => other !== cli && installed(other)).map((other) => ({ cli: other, model: routerModels[other] }));
    if (cli === "claude") fallbacks.unshift({ cli, model: "claude-sonnet-5-6" });
    if (cli === "agy") fallbacks.unshift({ cli, model: AGY_FAST_FALLBACK_MODEL });
  }
  const seen = new Set<string>();
  const all = [primary, ...fallbacks].filter((t) => {
    const k = `${t.cli}:${t.model}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const runnable = all.filter((t) => installed(t.cli));
  return runnable.length ? runnable : all;
}

/** Build the chat brain's FallbackModel from `[router]` config. */
export function createChatModel(cfg: Cfg, installed: (cli: string) => boolean = (c) => !!Bun.which(c)): { model: FallbackModel; warm: (system: string) => void; chain: RouterTarget[] } {
  const timeoutMs = (cfg.router?.timeout_seconds ?? 45) * 1000;
  const chain = resolveRouterChain(cfg, installed);
  const instances = chain.map((target) => {
    switch (target.cli) {
      case "agy": return new AgyModel(target.model, "agy", timeoutMs);
      case "claude": return new ClaudeModel(target.model, "claude", timeoutMs);
      case "codex": return new CodexModel(target.model, timeoutMs);
    }
  });
  const model = new FallbackModel(instances, (from, err) => {
    const t = chain[from];
    console.error(`chat brain: model ${t ? `${t.cli}:${t.model}` : from} failed (${err}); trying the next one`);
  });
  const warm = (system: string) => {
    const first = instances[0];
    if (!first || !chain[0] || !installed(chain[0].cli)) return;
    if (first instanceof ClaudeModel) first.warm(system);
    else if (first instanceof AgyModel) first.warm();
  };
  return { model, warm, chain };
}

/** Tries each model in turn: when one fails mid-conversation (timeout, quota, logged out, process died), the next one
 * gets a fresh process, the turns so far are replayed, and the failing turn is sent again. Only when every model fails
 * does the error reach the caller (which then routes the message to the lead without a model). */
export class FallbackModel implements Model {
  constructor(private models: Model[], private onFallback?: (from: number, err: unknown) => void, private canFallback: (err: unknown) => boolean = () => true) {}
  async open(system: string) {
    const sent: string[] = [];
    let i = 0;
    let conv: Awaited<ReturnType<Model["open"]>> | null = null;
    const attempt = async (text: string): Promise<string> => {
      for (;;) {
        try {
          if (!conv) { conv = await this.models[i].open(system); for (const t of sent) await conv.send(t); }
          return await conv.send(text);
        } catch (err) {
          try { conv?.close(); } catch {}
          conv = null;
          if (!this.canFallback(err) || ++i >= this.models.length) throw err;
          this.onFallback?.(i - 1, err);
        }
      }
    };
    return {
      send: async (text: string) => { const out = await attempt(text); sent.push(text); return out; },
      close: () => { try { conv?.close(); } catch {} },
    };
  }
}

// ---------------------------------------------------------------- the brain

const BRAIN_TOOLS = toolsFor("brain");
const MAX_ROUNDS = 4;

export const systemPrompt = () => `You are Noob, the owner's AI workbench, answering in its chat the way a sharp
colleague would in a chat app. The owner (${loadConfig().owner?.name ?? "the owner"}) writes tersely, usually in ${L("English", "Chinese")}.

You act through tools. Each turn, answer with exactly ONE JSON object and nothing else:
{"calls": [{"tool": "<name>", "args": {…}}], "reply": "<what you say in the channel, or empty>"}

How to decide:
- Chit-chat, thanks, a quick question you can answer from the context below: just reply (no calls).
- A status question (${L(`"how is X going", "what is running", "what state is PR #N in"`, `"X 怎么样了", "现在在跑什么", "#N 什么状态了"`)}): answer from the context if it is there; otherwise call read tools with
  reply "" — you get their results next turn and answer then. A PR or issue: always github_status (plus search_journal
  for the fleet's part) before answering; never create a task just to look up a state you can read yourself.
  Answer with the state itself (merged/open, waiting on whom, what blocks it). Never talk about your own lookup:
  no ${L(`"Noob has no record of …", "all I know is …", "I sent someone to check"`, `"Noob 里没有…的记录", "我只知道…", "已派人去查"`)}. If the tools really return nothing, say so in one sentence.
- Real work (code, PR review, release prep, investigation, anything that takes more than a minute): create_task with a
  clear title and the owner's request in details (quote it; add the context that the agent needs, e.g. which PR/repo,
  and "follows" when it continues or corrects a task from the channel). Agents do the work; you never claim to do it.
- About an existing task, open or finished (corrections, ${L(`"no", "again…"`, `"不行", "再…"`)}, more requirements): amend_task on it with the owner's
  words, not a new task. A task is one conversation: amending a finished one reopens it under the same id. When it is
  waiting on the owner's decision card, the text answers that card. Use create_task with follows=<that task> only for
  clearly separate new work. Check Open tasks first: "release X", "merge X", "do the next step" while a task (or a
  routine run) about X is open is that task's next step — amend it. create_task refuses a likely duplicate and names it.
- ${L(`"remember / always do this / note this"`, `"记住/以后都这样/记下来"`)} or a standing rule for how the fleet should work: remember it (pick the file that fits;
  memory/experience/<channel>.md when it only concerns one project). If it also asks for work, do both.
- A correction of how a kind of work is done ("reviews should always …"): remember it too; the weekly review of the
  skills turns it into a change of the skill concerned.
- A complaint or change request about a product (Noob, NSH, ...) is work, not a rule: create_task only, never remember it.
  Read it together with the owner's previous messages: one in a series of product changes belongs to that series. When
  you cannot tell, do not remember; say what you took it as, so the owner can correct you.
- A memory is wrong, outdated or should go (${L(`"delete that one", "that is wrong"`, `"删掉那条", "记错了"`)}): find it with read_memory (query), then edit_memory; only when the
  owner asks. Without text it deletes the entry.
- Answering or changing the answer to a decision card: answer_decision. Stop/drop a task only when clearly asked: cancel_task.
  Priority: set_priority.
- Merging, releases, deploys, settings, money, messages to people: you cannot; create_task and the agent asks the owner
  with a decision card.

The reply:
- In the owner's language; one or two short sentences (a list only when asked for one); specific, like a person. Say what you did or found ${L(`("Noted: …", "T-0184 is running on the macbook,
  writing tests")`, `("记下了：…", "T-0184 在 macbook 上跑，
  正在写测试")`)}. Never a template, never process promises ${L(`("will report back when done", "when you need to decide…")`, `("做完带结果回来", "需要你拍板时…")`)}, no filler.
- Empty when there is nothing useful to say (a bare "A", ${L(`"ok", "thanks",`, `"ok", "好的",`)} or when the action speaks for itself).
- Never invent facts: if you did not see it in the context or a tool result, look it up or say you don't know.

Tools (args as JSON; [w] = write):
${BRAIN_TOOLS.map((t) => `- ${t.name}${t.write ? " [w]" : ""}: ${t.description} Args: ${JSON.stringify(Object.fromEntries(Object.entries(t.inputSchema.properties ?? {}).map(([k, v]: [string, any]) => [k, `${(t.inputSchema.required ?? []).includes(k) ? "" : "optional "}${v.enum ? v.enum.join("|") : v.type}`])))}`).join("\n")}
After write calls only, you are done (they run after your reply is posted). After any read call or an error you get the
results and answer again.`;

export type BrainIn = {
  text: string;
  /** The task the owner replied to / wrote on (T-…). */
  replyTo?: string;
  /** The decision the owner answered minutes ago (the message may change that answer). */
  answered?: string;
  /** The channel just before this message, oldest first ("owner: …", "lead: …"). */
  chat?: string[];
  /** When the owner sent it (feed ts), for latency. */
  sentAt?: string;
  /** Said inside a channel: the discussion and the work it starts stay there. */
  channel?: { slug: string; name: string; goal: string; due?: string };
};
export type BrainOut = { reply: string; calls: { tool: string; args: any; ok: boolean; result?: any; error?: string }[]; rounds: number; ms: { first_reply?: number; model: number[]; total: number }; fallback?: boolean };

/** "2026-11-27 11:08, Asia/Shanghai (UTC+08:00)": the brain quotes the owner's own clock, never UTC. */
export function localStamp(at = new Date()) {
  const off = -at.getTimezoneOffset(), abs = Math.abs(off);
  const zone = `${off < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return `${at.toLocaleString("sv-SE")}, ${localTimeZone()} (UTC${zone}); the channel's timestamps are in this zone.`;
}

/** The context block: what the brain sees before deciding (open work, decisions, relevant memory, the channel). */
export function context(st: ToolStore, m: BrainIn): string {
  const open = listTasks(st, "open", "", 40);
  const done = listTasks(st, "done", "", 8);
  const dec = listDecisions(st, "open", 15);
  const ids = [...new Set([...(m.chat ?? []).join("\n").matchAll(/\bT-[A-Z]?\d{4,}\b/g)].map((x) => x[0]))];
  // relevant memory: lines of memory/*.md that share a word with the message (latin words ≥ 4 letters, CJK bigrams)
  const words = [...new Set([...(m.text.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? []),
    ...[...m.text.matchAll(/[一-鿿]{2,}/g)].flatMap((x) => [...x[0]].slice(0, -1).map((c, i) => c + x[0][i + 1]))])].slice(0, 30);
  const mem = words.length ? st.list("memory/").flatMap((f) => f.text.split("\n").filter((l) => l.startsWith("-") || l.startsWith("|")).filter((l) => words.some((w) => l.toLowerCase().includes(w))).map((l) => `${f.path}: ${l.slice(0, 300)}`)).slice(0, 12) : [];
  const s = st.status() ?? {};
  return [
    `Now: ${localStamp()}`,
    channelPrompt(),
    "When calling create_task, set channels by these goals. Existing slugs only; [] for none. The owner opens a new project on the Projects page.",
    `Routines: ${listRoutines(st).map((r) => `${r.name} (${r.every ?? r.at ?? "?"}${r.enabled ? "" : ", off"})`).join("; ") || "(none)"}`,
    `Machines online: ${(s.hosts ?? []).filter((h: any) => h.online !== false).map((h: any) => h.host).join(", ") || "unknown"}`,
    `Open tasks:\n${open.map((t) => `- ${t.id} [${t.state}${t.host ? ` on ${t.host}` : ""}${t.priority ? `, ${t.priority}` : ""}] ${t.title}${liveness(s, t.id)}`).join("\n") || "(none)"}`,
    `Recently finished:\n${done.map((t) => `- ${t.id} ${t.title}`).join("\n") || "(none)"}`,
    `Decision cards waiting for the owner:\n${dec.map((d) => `- ${d.id}: ${d.question} — ${d.options.join(" / ")}${d.recommendation ? ` (recommended ${d.recommendation})` : ""}`).join("\n") || "(none)"}`,
    m.answered ? `The owner answered ${m.answered} a few minutes ago; this message may change that answer.` : "",
    mem.length ? `Memory lines that may be relevant (read_memory for more):\n${mem.join("\n")}` : "",
    ids.length ? `Tasks mentioned in the channel: ${ids.join(", ")}` : "",
    `The channel just before (oldest first):\n${(m.chat ?? []).join("\n") || "(empty)"}`,
    m.channel ? `The owner wrote this inside the channel #${m.channel.name} (\`${m.channel.slug}\`), goal: ${m.channel.goal || "(none)"}${m.channel.due ? `, due: ${m.channel.due}` : ""}. Read it in that context; the conversation above is this channel's. Your reply and any task you create belong to this channel (it is added to the task's channels automatically).` : "",
    m.replyTo ? replyNote(st, m.replyTo) : "",
    `The owner's message:\n${m.text.slice(0, 4000)}`,
  ].filter(Boolean).join("\n\n");
}

/** A running task's latest sign of life from its machine's heartbeat. The task file only changes when a run ends, so
 *  without this an agent busy for an hour looked silent since it started and the chat told the owner it was stuck. */
function liveness(s: any, id: string): string {
  const a = (s.active ?? []).find((x: any) => x.id === id)?.activity;
  const at = Date.parse(a?.at ?? "");
  if (!Number.isFinite(at)) return "";
  const ago = Math.max(0, Math.round((Date.now() - at) / 60_000));
  return ` — last activity ${ago} min ago${a.steps ? ` (${a.steps} steps)` : ""}${a.step ? `: ${String(a.step).slice(0, 120)}` : ""}`;
}

/** What the owner replied to. A decision card that is already answered is not being answered again: the message is a
 *  new request or a correction about that card's work, and the brain must act on it (it used to vanish, T-12417). */
function replyNote(st: ToolStore, ref: string): string {
  const card = /^D-/.test(ref) ? (st.read(`decisions/closed/${ref}.md`) ?? st.read(`decisions/open/${ref}.md`)) : null;
  if (!card) return `The owner wrote this as a reply to the team's message about ${ref}.`;
  const meta = parseDoc(card.text).meta;
  if (!meta.answer) return `The owner wrote this as a reply to decision card ${ref} (task ${meta.task ?? "?"}: "${meta.question ?? ""}").`;
  return `The owner wrote this as a reply to decision card ${ref} (task ${meta.task ?? "?"}: "${meta.question ?? ""}"), which was ` +
    `already answered (${meta.answer}). It is not a new answer to that card. If it corrects or continues that task's work, ` +
    `amend_task ${meta.task ?? "it"}; if it is about something else (the owner may have replied on the wrong card), create_task. ` +
    `Never leave it without a task or a reply.`;
}

/** `{"calls": [...], "reply": "..."}` from the model's text (tolerates a code fence or prose around it). */
export function parseTurn(out: string): { calls: { tool: string; args: any }[]; reply: string } | null {
  const cands = [...out.matchAll(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/g)].map((m) => m[1]);
  const a = out.indexOf("{"), b = out.lastIndexOf("}");
  if (a >= 0 && b > a) cands.push(out.slice(a, b + 1));
  for (const c of cands.reverse()) {
    try {
      const j = JSON.parse(c);
      if (j && typeof j === "object" && ("calls" in j || "reply" in j)) {
        const calls = (Array.isArray(j.calls) ? j.calls : []).filter((x: any) => x && typeof x.tool === "string").map((x: any) => ({ tool: x.tool, args: x.args ?? {} }));
        return { calls, reply: typeof j.reply === "string" ? j.reply.trim() : "" };
      }
    } catch {}
  }
  return null;
}

/** One owner message → reply + tool calls. `post` puts the reply in the channel (as soon as it is final, before the
 * writes run, so the owner sees it within seconds even when a write syncs the data repo). */
export async function think(m: BrainIn, st: ToolStore, model: Model, post: (reply: string, ref?: string) => void): Promise<BrainOut> {
  const t0 = Date.now();
  const res: BrainOut = { reply: "", calls: [], rounds: 0, ms: { model: [], total: 0 } };
  const conv = await model.open(systemPrompt());
  try {
    let input = context(st, m);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      res.rounds++;
      const last = round === MAX_ROUNDS - 1;
      const tm = Date.now();
      const out = await conv.send(input);
      res.ms.model.push(Date.now() - tm);
      const turn = parseTurn(out);
      if (!turn) { input = `That was not one JSON object. Answer again with exactly {"calls": [...], "reply": "..."}.`; continue; }
      const reads = turn.calls.filter((c) => !isWrite(c.tool) && BRAIN_TOOLS.some((t) => t.name === c.tool));
      const writes = turn.calls.filter((c) => isWrite(c.tool) && BRAIN_TOOLS.some((t) => t.name === c.tool));
      const unknown = turn.calls.filter((c) => !BRAIN_TOOLS.some((t) => t.name === c.tool));
      const invalid = writes.map((c) => ({ c, op: writeOp(c.tool, c.args, st) as WriteOp | string })).map((x) => ({ ...x, op: typeof x.op === "string" ? x.op : duplicate(st, x.op) ?? x.op }))
        .filter((x) => typeof x.op === "string");
      // the last round answers with what it has: a lookup that never ends must not swallow the message
      if (!last && (reads.length || unknown.length || invalid.length)) {
        const results: string[] = [];
        for (const c of reads) {
          const r = await runTool(st, c.tool, c.args);
          res.calls.push({ ...c, ok: r.ok, ...(r.ok ? { result: r.data } : { error: r.error }) });
          results.push(`${c.tool}(${JSON.stringify(c.args)}) → ${r.ok ? JSON.stringify(r.data).slice(0, 6000) : `ERROR ${r.error}`}`);
        }
        for (const c of unknown) results.push(`${c.tool}: ERROR no such tool`);
        for (const x of invalid) { res.calls.push({ ...x.c, ok: false, error: x.op as string }); results.push(`${x.c.tool}(${JSON.stringify(x.c.args)}) → ERROR ${x.op}`); }
        const pending = writes.filter((c) => !invalid.some((x) => x.c === c));
        if (pending.length) results.push(`Not run yet (send them again if still wanted): ${pending.map((c) => c.tool).join(", ")}`);
        input = `Tool results:\n${results.join("\n")}\n\n${round === MAX_ROUNDS - 2 ? "Last turn: no more read calls, reply now with what you have" : "Now answer"}: one JSON object.`;
        continue;
      }
      // final turn: post the reply, then run the writes
      res.reply = turn.reply;
      const ref = m.replyTo ?? writes.map((c) => c.args?.id).find((x) => typeof x === "string" && /^T-/.test(x));
      if (turn.reply) { post(turn.reply, ref); res.ms.first_reply = Date.now() - t0; }
      for (const c of writes) {
        const r = await runTool(st, c.tool, c.args);
        res.calls.push({ ...c, ok: r.ok, ...(r.ok ? { result: r.data } : { error: r.error }) });
      }
      break;
    }
  } finally { conv.close(); }
  res.ms.total = Date.now() - t0;
  return res;
}

/** A create_task whose work is already an open task (same project or PR): the brain is told to amend that task instead.
 *  Only asked in rounds that can still answer (on the last one the task is created, the message is never lost). */
export function duplicate(st: ToolStore, op: WriteOp): string | undefined {
  if (op.tool !== "create_task" || (op as any).new_work) return;
  const same = similarOpenTasks(st, op.title, op.repo);
  if (!same.length) return;
  return `possible duplicate: open ${same.map((t) => `${t.id} [${t.state}] ${t.title}`).join("; ")}. If the owner's message is a step or ` +
    `follow-up of one of them (e.g. "release X now" while a release task for X is open), call amend_task on it instead. ` +
    `Only if it is clearly separate work, call create_task again with new_work: true.`;
}

/** A bare acknowledgement the brain may leave without a reply or a task. Anything else that ends with neither is a
 *  lost request (T-12417), so the daemon hands it to the lead instead. */
export const isAck = (text: string) =>
  /^(ok|okay|k|thx|thanks|thank you|got it|cool|nice|好|好的|好滴|嗯|嗯嗯|哦|行|可以|收到|知道了|谢谢|多谢|辛苦了?|👍|🙏)?[\s!！。.~～,，]*$/i.test(text.trim());

/** Latency log (one JSON line per message): ~/.noob/brain.jsonl, local to this machine. */
/** The chat model cannot answer (CLI missing or logged out, quota, timeout), so nothing can tell what a message is about.
 *  It is not guessed from recency ("the task the team spoke about last"): that silently reopened finished cards the message
 *  had nothing to do with. A reply to a task, or a message written on a task's page, goes to that task, as the owner chose
 *  it. Anything else becomes a new task for the lead, who sees the channel before it and decides. The owner gets a line
 *  saying where it went (`note`), and `why` is the one-line reason for the journal. */
export async function routeWithoutModel(st: ToolStore, o: { text: string; reply?: string; why: unknown }): Promise<{ ok: boolean; id?: string; amended: boolean; note: string; why: string }> {
  const why = String(o.why).split("\n")[0].slice(0, 160);
  if (o.reply) {
    const r = await st.act({ tool: "amend_task", id: o.reply, text: o.text });
    if (r.ok) return { ok: true, id: o.reply, amended: true, why, note: L(`The chat assistant is unavailable right now, so I added this to ${o.reply}.`, `聊天助手暂时不可用，已把这句话追加到 ${o.reply}。`) };
  }
  const silent = /no answer/.test(why); // the model answered, but with neither a reply nor any work
  const details = `${silent ? "The chat assistant ended without a reply or a task" : `The chat assistant was unavailable (${why})`}, so nothing triaged this message. Read the channel before it: if it continues an existing task, answer there; otherwise handle it as a new request.`;
  const r = await st.act({ tool: "create_task", title: o.text.split("\n")[0].slice(0, 80), details });
  const id = typeof r.id === "string" ? r.id : undefined;
  if (!r.ok) return { ok: false, amended: false, why, note: L("The chat assistant is unavailable and this message could not be saved as a task; please send it again.", "聊天助手暂时不可用，这句话没能保存成任务，请再发一次。") };
  if (silent) return { ok: true, id, amended: false, why, note: L(`The chat assistant did not act on this, so I made it task ${id}.`, `聊天助手没有处理这句话，已建成任务 ${id}。`) };
  return { ok: true, id, amended: false, why, note: L(`The chat assistant is unavailable right now, so I made this task ${id}.`, `聊天助手暂时不可用，已建成任务 ${id}。`) };
}

export function logBrain(m: BrainIn, out: BrainOut, receivedAt: number) {
  try {
    mkdirSync(HOME_DIR, { recursive: true });
    const sent = m.sentAt ? Date.parse(m.sentAt) : NaN;
    appendFileSync(join(HOME_DIR, "brain.jsonl"), JSON.stringify({
      at: new Date().toISOString(), text: m.text.slice(0, 120),
      // owner pressed send → daemon has it (the Worker→daemon hop), and → reply posted
      transport_ms: Number.isFinite(sent) ? receivedAt - sent : undefined,
      first_reply_ms: out.ms.first_reply, end_to_end_ms: Number.isFinite(sent) && out.ms.first_reply ? receivedAt - sent + out.ms.first_reply : undefined,
      model_ms: out.ms.model, total_ms: out.ms.total, rounds: out.rounds, fallback: out.fallback,
      calls: out.calls.map((c) => ({ tool: c.tool, ok: c.ok, ...(c.error ? { error: c.error } : {}) })),
    }) + "\n");
  } catch {}
}

export function claudeSettingsPath(env: Record<string, string | undefined> = process.env): string {
  // HOME does not exist on Windows unless a POSIX shell set it (a daemon started from PowerShell has none):
  // `${undefined}/.claude` is no file, the gateway env was silently dropped and the brain could not log in
  return join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "settings.json");
}
/** `--setting-sources ""` also drops the `env` block of ~/.claude/settings.json, where an API gateway
 *  (ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY) is configured; without it the brain falls back to the OAuth login
 *  and fails with "Not logged in" while every task run works. Pass that env through explicitly. */
export function userSettingsEnv(path = claudeSettingsPath()): Record<string, string> {
  try {
    const env = JSON.parse(readFileSync(path, "utf8"))?.env;
    if (!env || typeof env !== "object") return {};
    return Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch { return {}; }
}
