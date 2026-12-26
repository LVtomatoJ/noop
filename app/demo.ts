// noob: the demo server. Signing in as the test account (demo@example.com), or entering "demo" as the server address, talks to this
// in-memory hub instead of a Worker: a small simulated fleet with tasks, cards, projects, automations, skills and files. Nothing leaves
// the device, so it serves App Store review, screenshots and UI work without anyone's real server.
// `scripts/demo-server.ts` serves the same hub over HTTP and WebSocket for local development of the real network path.
import { EDITABLE, readable, validPath } from "./file-paths";
import { settles } from "./answers";
import type { Block } from "./blocks";
import { L } from "./i18n";
import { type Automation, type HubEvent, type Status, type TaskInfo, settingsShown, type SettingsView } from "./hub";
import { type Channel, channelDigest, slugify } from "./channels";
import { createDemoSkills } from "./demo-skills";

/** normalizeUrl("demo"): the address that selects the demo. */
export const DEMO_URL = "http://demo";
export const DEMO_TOKEN = "demo";
export const DEMO_EMAIL = "demo@example.com";
/** The demo accepts any codes; these are the ones the sign-in page and the review notes suggest. */
export const DEMO_CODE = "DEMO2026";
export const DEMO_TOTP = "000000";

export const isDemo = (url: string) => /^https?:\/\/demo(\/|$)/i.test(url.trim()) || url.trim().toLowerCase() === "demo";

type Reply = { status: number; data: unknown; text?: string };
type Listener = (frame: string) => void;
type Task = TaskInfo;
type Card = { id: string; kind: string; question: string; held: boolean; task?: string; options: string[]; open: boolean };

const MIN = 60_000;

/** A simulated hub: the Worker's owner API over in-memory state, plus a team that answers and works. */
export function createDemoHub(opts: { now?: () => number; pace?: number } = {}) {
  const now = opts.now ?? (() => Date.now());
  const pace = opts.pace ?? 1; // 0 in tests: the team answers at once
  const iso = (agoMin = 0) => new Date(now() - agoMin * MIN).toISOString();
  const listeners = new Set<Listener>();
  let seq = 0, taskSeq = 120;

  const events: HubEvent[] = [];
  const tasks: Task[] = [];
  const cards: Card[] = [];
  const channels: { slug: string; name: string; goal: string; created: string; archived: boolean; repos: string[]; notes: string; due?: string }[] = [];
  /** The coming Friday, by this device's clock: the demo project's goal. */
  const friday = () => { const d = new Date(now()); d.setDate(d.getDate() + ((5 - d.getDay() + 7) % 7 || 7)); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const files = new Map<string, { content: string; updated: string; version?: number; by?: string; used?: string[] }>();
  const past = new Map<string, { seq: number; version: number; ts: string; by: string; msg: string; content: string; task?: string }[]>();
  /** What a page is called: a settled decision's question, else its first heading. */
  const titleIn = (text: string) => (text.match(/^question:\s*(.+)$/m) ?? text.match(/^#\s+(.+)$/m))?.[1];
  const skills = createDemoSkills(iso);
  const docs = new Map<string, string>();
  let demoSecrets: { name: string; updated: string }[] = [{ name: "DISCORD_BOT_TOKEN", updated: iso(60 * 24 * 3) }, { name: "SLACK_APP_TOKEN", updated: iso(60 * 24 * 3) }, { name: "SLACK_USER_TOKEN", updated: iso(60 * 24 * 3) }];
  const DEMO_IP = "203.0.113.7";
  let demoAllowList: string[] = [];
  const demoAllow = () => ({ entries: demoAllowList.map((value) => ({ value, mine: value === DEMO_IP || value === "203.0.113.0/24" })), on: demoAllowList.length > 0, ip: DEMO_IP, machines: [], pending: null });
  let settingsView: SettingsView;

  function emit(e: Omit<HubEvent, "id" | "ts"> & { ts?: string }): HubEvent {
    const ev = { id: `demo-${++seq}`, ts: e.ts ?? iso(), ...e } as HubEvent;
    events.push(ev);
    return ev;
  }
  const push = (frame: unknown) => { const s = JSON.stringify(frame); for (const l of listeners) l(s); };
  const say = (e: Omit<HubEvent, "id" | "ts">) => { const ev = emit(e); push(ev); return ev; };
  const pushStatus = () => push({ $status: status() });
  const later = (ms: number, fn: () => void) => (pace ? setTimeout(fn, ms * pace) : fn());

  /** When an automation last ran and runs next, by the clock on this device: every day at `hour`, or on one weekday (1 is Monday). */
  const clock = (hour: number, day?: number) => {
    const next = new Date(); next.setHours(hour, 0, 0, 0);
    while (+next <= Date.now() || (day !== undefined && next.getDay() !== day)) next.setDate(next.getDate() + 1);
    const last = new Date(next); last.setDate(last.getDate() - (day === undefined ? 1 : 7));
    return { next: next.toISOString(), last: last.toISOString() };
  };

  // ---------------------------------------------------------------- the seeded team
  function seed() {
    const t = (id: string, title: string, on: string, state: string, ago: number, extra: Partial<Task> = {}): Task => ({
      id, title, agent: "noob", state, host: on, created: iso(ago + 30), started: iso(ago + 25),
      updated: iso(ago), ...(state === "done" ? { finished: iso(ago) } : {}), cli: "claude", ...extra,
    });
    tasks.push(
      t("T-0118", L("Weekly dependency audit", "每周依赖检查"), "linux-box", "active", 2, {
        source: "routine:deps", request: L("Check every repo for outdated or vulnerable dependencies and open PRs for safe upgrades.", "检查所有仓库里过期或有漏洞的依赖，安全的升级直接开 PR。"),
        activity: { at: iso(1), step: L("Listing outdated packages", "列出过期的包"), command: "npm outdated", steps: 14, plan: [
          { text: L("Read each repo's lock file", "读每个仓库的锁文件"), state: "done", at: iso(24) }, { text: L("Look up known vulnerabilities", "查已知漏洞"), state: "done", at: iso(17) },
          { text: L("List outdated packages", "列出过期的包"), state: "active" }, { text: L("Open a PR for each safe upgrade", "每个安全的升级开一个 PR"), state: "todo" }, { text: L("Write the summary", "写总结"), state: "todo" }] },
        findings: [{ at: iso(17), text: L("No known vulnerabilities in the 3 repos", "3 个仓库都没有已知漏洞") }, { at: iso(6), text: L("9 packages are behind; 7 are safe to upgrade", "9 个包落后，其中 7 个可以放心升级") }],
        log: [
          { at: iso(26), text: L("Read the repos' lock files", "读各仓库的锁文件"), command: "git -C website show HEAD:package-lock.json", item: L("Read each repo's lock file", "读每个仓库的锁文件"), run: 0 },
          { at: iso(20), text: L("Asked the advisory database", "查漏洞库"), command: "npm audit --json", item: L("Look up known vulnerabilities", "查已知漏洞"), run: 0 },
          { at: iso(1), text: L("Listing outdated packages", "列出过期的包"), command: "npm outdated", item: L("List outdated packages", "列出过期的包"), run: 0 },
        ],
      }),
      t("T-0117", L("Draft the launch blog post", "起草发布博客"), "studio", "active", 5, {
        request: L("Write a launch post for the new website, friendly and short.", "给新网站写一篇发布博客，亲切简短。"),
        activity: { at: iso(0), step: L("Writing posts/launch.md", "写 posts/launch.md"), steps: 6 }, source: "owner", changes: { files: 1, added: 34, removed: 0 }, channels: ["website"],
      }),
      t("T-0116", L("Fix the flaky login test", "修复不稳定的登录测试"), "linux-box", "done", 40, {
        changes: { files: 2, added: 11, removed: 4 }, pulls: [{ url: "https://github.com/acme/website/pull/42", title: L("Wait for the session cookie before navigating", "跳转前先等 session cookie"), state: "open" }],
        plan: [{ text: L("Reproduce it: run the test 50 times", "先复现：连跑 50 次"), state: "done", at: iso(66) }, { text: L("Find the cause", "找原因"), state: "done", at: iso(57) }, { text: L("Fix it and run it 50 times again", "修好，再连跑 50 次"), state: "done", at: iso(44) }, { text: L("Open a pull request", "开 PR"), state: "done", at: iso(41) }],
        log: [
          { at: iso(70), text: L("Ran the login test 50 times", "把登录测试连跑 50 次"), command: "npx playwright test login --repeat-each 50", item: L("Reproduce it: run the test 50 times", "先复现：连跑 50 次"), run: 0 },
          { at: iso(62), text: L("Read the sign-in helper", "读登录辅助函数"), command: "sed -n 1,80p tests/helpers/login.ts", item: L("Find the cause", "找原因"), run: 0 },
          { at: iso(58), text: L("Compared the order of the requests", "对比请求的先后"), command: "npx playwright show-trace trace.zip", item: L("Find the cause", "找原因"), run: 0 },
          { at: iso(50), text: L("Made the test wait for the cookie", "让测试先等 cookie"), item: L("Fix it and run it 50 times again", "修好，再连跑 50 次"), run: 0 },
          { at: iso(45), text: L("Ran it 50 times again", "再连跑 50 次"), command: "npx playwright test login --repeat-each 50", item: L("Fix it and run it 50 times again", "修好，再连跑 50 次"), run: 0 },
          { at: iso(41), text: L("Opened PR #42", "开了 PR #42"), command: "gh pr create --fill", item: L("Open a pull request", "开 PR"), run: 0 },
        ],
        source: "owner", skills: "deliver-change@2", cli: "codex", request: L("The login test fails one run in ten on CI. Find out why and fix it.", "登录测试在 CI 上十次挂一次，查清原因并修好。"),
        runs: [{ ts: iso(40), host: "linux-box", cli: "claude", status: "done", summary: L("Fixed: the test raced the session cookie. PR #42 waits for it; 50 CI runs passed.", "修好了：测试和 session cookie 有竞争。PR #42 改为等待 cookie，CI 连跑 50 次全过。") }],
      }),
      t("T-0115", L("Compress the website images", "压缩网站图片"), "studio", "done", 180, { source: "owner", channels: ["website"], skills: "website/image-budget@1", changes: { files: 38 }, pulls: [{ url: "https://github.com/acme/website/pull/39", title: L("Compress 38 images", "压缩 38 张图片"), state: "merged" }], runs: [{ ts: iso(180), host: "studio", cli: "claude", status: "done", summary: L("Compressed 38 images (14.2 MB → 3.1 MB). The homepage now loads in 1.1 s on 4G.", "压缩了 38 张图片（14.2 MB → 3.1 MB），首页在 4G 下 1.1 秒打开。") }] }),
      t("T-0114", L("Summarise this week's issues", "汇总本周 issue"), "studio", "done", 60 * 26, { source: "owner", skills: "reporting@1", runs: [{ ts: iso(60 * 25), host: "studio", cli: "claude", status: "done", summary: L("23 new issues, 4 are bugs (2 urgent), the rest are feature ideas.", "本周新增 23 个 issue，4 个是 bug（2 个紧急），其余是功能建议。") }] }),
      t("T-0113", L("Translate the docs into Chinese", "把文档翻译成中文"), "studio", "inbox", 3, { source: "owner", channels: ["website"] }),
      t("T-0112", L("Dependency audit: update the image library", "依赖检查：升级图片处理库"), "linux-box", "failed", 60 * 20, { source: "followup:T-0101", parent: "T-0101", skills: "deliver-change@2", changes: { files: 0 }, request: L("Update the image library to its new major version.", "把图片处理库升到新的大版本。"),
        plan: [{ text: L("Read the release notes", "读更新说明"), state: "done", at: iso(60 * 20 + 9) }, { text: L("Try the upgrade in a branch", "在分支里试升级"), state: "active" }, { text: L("Open a pull request", "开 PR"), state: "todo" }],
        log: [
          { at: iso(60 * 20 + 12), text: L("Read the release notes", "读更新说明"), item: L("Read the release notes", "读更新说明"), run: 0 },
          { at: iso(60 * 20 + 4), text: L("Built the website with the new version", "用新版本构建网站"), command: "npm run build", item: L("Try the upgrade in a branch", "在分支里试升级"), run: 0 },
        ],
        runs: [{ ts: iso(60 * 20), host: "linux-box", cli: "claude", status: "failed", summary: L("The new major version drops a format the website still uses. Nothing was changed.", "新的大版本不再支持网站还在用的一种格式，没有改动任何东西。") }] }),
      t("T-0111", L("Triage new issues", "整理新 issue"), "studio", "done", 95, { source: "routine:triage", quiet: true, skills: "reporting@1", runs: [{ ts: iso(95), host: "studio", cli: "claude", status: "done", summary: L("Nothing new.", "没有新的 issue。") }] }),
    );
    channels.push({ slug: "website", name: L("Website", "网站改版"), goal: L("Launch the new website by Friday", "周五前上线新网站"), created: iso(60 * 50), archived: false, due: friday(), repos: ["acme/website"], notes: L("Static site. `npm test` runs the link and image checks.", "静态网站。`npm test` 会检查链接和图片。") });
    cards.push(
      { id: "D-0041", kind: "decision", question: L("Merge PR #42 (flaky login test fix)?", "合并 PR #42（登录测试修复）吗？"), held: true, task: "T-0116", open: true,
        options: [L("A: Merge it", "A: 合并"), L("B: Wait for another review", "B: 等再审一次"), L("C: Close the PR", "C: 关闭 PR")] },
      { id: "P-0007", kind: "proposals", question: L("Automation suggestions", "自动化提议"), held: false, open: true,
        options: [L("1 Check broken links on the website every day", "1 每天检查网站死链"), L("2 Post a Friday summary of finished work", "2 每周五总结完成的工作"), "all", "none"] },
    );

    docs.set("/media/flaky-login-test.md", L(
      "# Flaky login test\n\n**Cause:** the test clicked *Sign in* before the session cookie was written, so one run in ten saw no session.\n\n**Fix:** wait for the cookie before navigating (PR #42).\n\n| Runs | Before | After |\n|---|---|---|\n| CI | 45 / 50 | 50 / 50 |\n",
      "# 登录测试不稳定\n\n**原因：**测试在 session cookie 写入前就点了「登录」，所以十次里有一次拿不到 session。\n\n**修复：**跳转前先等 cookie（PR #42）。\n\n| 运行 | 修复前 | 修复后 |\n|---|---|---|\n| CI | 45 / 50 | 50 / 50 |\n"));
    files.set("memory/preferences.md", { updated: iso(60 * 30), content: L(
      "# Preferences\n\n- Small PRs, one change each.\n- Ask before merging anything that touches billing.\n- Reports in plain words, no raw logs.\n",
      "# 偏好\n\n- PR 要小，一个 PR 一件事。\n- 涉及计费的改动，合并前先问我。\n- 报告用大白话，不要贴原始日志。\n") });
    files.set("policies/gates.md", { updated: iso(60 * 72), content: L(
      "# Gates\n\nMerging, releasing and publishing always need the owner's decision.\n",
      "# 门禁\n\n合并、发布、上架永远需要我来决定。\n") });
    files.set("policies/autonomy.md", { updated: iso(60 * 72), content: L(
      "# What Noob may do\n\n## Without asking\n- Read code and issues, build and test.\n- Open draft pull requests.\n\n## The owner decides\n- Merges, releases, money, secrets, production.\n",
      "# Noob 可以做什么\n\n## 不用问\n- 读代码和 issue，构建和测试。\n- 开草稿 PR。\n\n## 由我决定\n- 合并、发布、付款、密钥、生产环境。\n") });
    files.set("memory/lessons.md", { updated: iso(60 * 20), content: L("# Lessons\n\n- The login test races the session cookie: wait for it (T-0116).\n", "# 经验\n\n- 登录测试和 session cookie 有竞争，要先等 cookie（T-0116）。\n") });
    files.set("memory/archive/lessons-2025.md", { updated: iso(60 * 24 * 90), content: L("# Lessons, 2025\n\n- Replaced by later entries.\n", "# 2025 年的经验\n\n- 已被后来的条目取代。\n") });
    files.set("knowledge/website.md", { updated: iso(60 * 6), content: L("# Website\n\n- Deploys go out from main within five minutes.\n- Images live in `public/`, at most 300 KB each.\n", "# 网站\n\n- main 上的改动五分钟内自动上线。\n- 图片放在 `public/`，每张不超过 300 KB。\n") });
    // who changed a page last, and which work had it to read; the lessons grew by one line with T-0116
    past.set("memory/lessons.md", [
      { seq: ++seq, version: 2, ts: iso(38), by: "linux-box", msg: "", task: "T-0116", content: files.get("memory/lessons.md")!.content },
      { seq: ++seq, version: 1, ts: iso(60 * 24 * 20), by: "studio", msg: "", content: L("# Lessons\n\n", "# 经验\n\n") },
    ]);
    Object.assign(files.get("memory/lessons.md")!, { version: 2, by: "linux-box", updated: iso(38) });
    Object.assign(files.get("knowledge/website.md")!, { used: ["T-0115", "T-0117"] });
    past.set("memory/preferences.md", [
      { seq: ++seq, version: 2, ts: iso(60 * 30), by: "studio", msg: "", task: "T-0112", content: files.get("memory/preferences.md")!.content },
      { seq: ++seq, version: 1, ts: iso(60 * 24 * 12), by: "owner", msg: "", content: files.get("memory/preferences.md")!.content.replace(/- [^\n]*\n$/, "") },
    ]);
    Object.assign(files.get("memory/preferences.md")!, { version: 2, by: "studio", used: ["T-0116", "T-0117", "T-0118"] });
    files.set("agents/dev/memory.md", { updated: iso(60 * 24 * 30), content: L("# Old notes on development\n\n- CI needs Node 22.\n", "# 以前的开发笔记\n\n- CI 需要 Node 22。\n") });
    files.set("decisions/closed/D-0038.md", { updated: iso(60 * 24 * 4), content: L( // as closeDecision in src/decisions.ts files it
      `---\nid: D-0038\nquestion: Merge the fix of the flaky checkout test?\noptions: A: Merge it | B: Close it and look for the cause\nrecommendation: A\nanswer: B\nanswered_by: owner(app)\nanswered: ${iso(60 * 24 * 4)}\n---\n## Context\nThe test passes with the fix, but it also fails on main without it.\n\n## Options\n- A: Merge it\n- B: Close it and look for the cause\n\n## Answer (owner(app))\nB\n`,
      `---\nid: D-0038\nquestion: 合并结账测试的修复吗？\noptions: A: 合并 | B: 关掉，先找原因\nrecommendation: A\nanswer: B\nanswered_by: owner(app)\nanswered: ${iso(60 * 24 * 4)}\n---\n## Context\n加上修复后测试能过，但 main 上不改也会失败。\n\n## Options\n- A: 合并\n- B: 关掉，先找原因\n\n## Answer (owner(app))\nB\n`) });
    files.set("reports/2026-weekly.md", { updated: iso(60 * 26), content: L(
      "# This week\n\n- 12 tasks finished, 1 waiting for a decision.\n- Login test fixed; dependency audit running.\n",
      "# 本周\n\n- 完成 12 个任务，1 个等你决定。\n- 登录测试已修好；依赖检查进行中。\n") });

    const automation = (a: Partial<Automation> & Pick<Automation, "name" | "every">): Automation => ({ enabled: true, task: true, clis: ["claude", "codex"], clis_own: null, autonomy: "assisted", autonomy_own: null, ...a });
    settingsView = {
      current: {},
      effective: {
        autonomy: "assisted",
        clis: ["claude", "codex"],
        routines: [
          automation({ name: "deps", desc: L("Dependency audit", "依赖检查"), every: "weekly MON 09:00", ...clock(9, 1), clis_own: ["codex", "claude"], clis: ["codex", "claude"], custom: true,
            prompt: L("Check every repo for outdated or vulnerable dependencies. Open a pull request for each safe upgrade and ask about the rest.", "检查所有仓库里过期或有漏洞的依赖。安全的升级直接开 PR，其余的问我。") }),
          automation({ name: "triage", desc: L("Triage new issues", "整理新 issue"), every: "2h", last: iso(95), next: iso(-25), readonly: true, on_change: true, builtin: true,
            prompt: L("Read issues opened since the last run. Label them and say which ones need me.", "读上次运行之后新开的 issue，打标签，并说明哪些需要我处理。") }),
          automation({ name: "links", desc: L("Check the website for broken links", "检查网站死链"), every: "daily 08:00", project: "website", autonomy_own: "autonomous", autonomy: "autonomous", enabled: false, custom: true,
            prompt: L("Check every page of the website for broken links and fix them in one pull request.", "检查网站每个页面的死链，并在一个 PR 里修好。") }),
          automation({ name: "learn", desc: L("Learn your preferences from your AI conversations", "从你和 AI 的对话里学习你的偏好"), every: "daily 03:00", ...clock(3), each: true }), // the primary writes its prompt
          automation({ name: "usage-report", desc: L("Last week in numbers", "上周的使用数据"), every: "weekly MON 09:00", ...clock(9, 1), builtin: true, task: false }),
        ],
        hosts: [
          { host: "studio", priority: 0, primary: true, tags: ["design"], caps: ["os:macos", "arch:arm64", "cli:claude", "cli:codex", "cli:agy", "ios", "xcode", "design"] },
          { host: "linux-box", priority: 5, tags: [], caps: ["os:linux", "arch:x64", "cli:claude", "cli:codex", "docker"] },
          { host: "win-pc", priority: 0, tags: [], caps: ["os:windows", "arch:x64", "cli:claude"] },
        ],
        max_parallel: 3,
        tz: new Intl.DateTimeFormat().resolvedOptions().timeZone, // clock() above uses this device’s local time
        media_days: 30,
        slack: {
          state: "connected", team: "Acme", user: L("you", "你"), received: 6, replied: 2, waiting: 0,
          rules: { enabled: true, channels: ["C0123ABCD"], daily_limit: 10, signature: "" },
          manifest: { display_information: { name: "Noob" } },
        },
        discord: {
          state: "connected", bot: "noob", app: "2100000000000000001", permissions: "274877975552", received: 4, replied: 1, waiting: 0,
          guilds: [{ id: "2100000000000000002", name: "Acme", channels: [{ id: "2100000000000000003", name: "help" }, { id: "2100000000000000004", name: "questions", forum: true }] }],
          rules: { enabled: true, guilds: [{ id: "2100000000000000002", name: "Acme", channels: ["2100000000000000003"] }], daily_limit: 20, signature: "" },
        },
      },
      options: { clis: [["claude"], ["codex", "claude"], ["claude", "codex"], ["codex"], ["agy", "claude"], ["claude", "agy"], ["agy"], ["claude", "codex", "agy"]], autonomy: ["onboarding", "assisted", "autonomous"] },
    };

    // yesterday and today in the main chat
    const at = (ago: number) => ({ ts: iso(ago) });
    emit({ ...at(60 * 26), from: "owner", kind: "owner", text: L("Summarise this week's issues for me", "帮我汇总一下本周的 issue") });
    emit({ ...at(60 * 26 - 1), from: "hub", kind: "notice", ref: "T-0114", text: L("On it: T-0114 Summarise this week's issues.", "收到，已建任务 T-0114：汇总本周 issue。") });
    emit({ ...at(60 * 25), from: "noob@studio", kind: "notice", ref: "T-0114", text: L("Done: 23 new issues, 4 are bugs (2 urgent), the rest are feature ideas. Full list in reports/2026-weekly.md.", "完成：本周新增 23 个 issue，4 个是 bug（2 个紧急），其余是功能建议。详见 reports/2026-weekly.md。") });
    emit({ ...at(190), from: "owner", kind: "owner", channel: "website", text: L("The homepage feels slow on phones", "首页在手机上有点慢") });
    emit({ ...at(180), from: "noob@studio", kind: "notice", ref: "T-0115", text: L("Compressed 38 images (14.2 MB → 3.1 MB). The homepage now loads in 1.1 s on 4G. It took 3.4 s before. The three largest pictures left are on the About page.", "压缩了 38 张图片（14.2 MB → 3.1 MB），首页在 4G 下 1.1 秒打开。之前要 3.4 秒。剩下最大的三张都在「关于」页。"), blocks: [
      { type: "compare", from: L("Before", "之前"), to: L("After", "之后"), rows: [
        { label: L("Images", "图片大小"), from: 14.2, to: 3.1, unit: "MB" },
        { label: L("Homepage on 4G", "首页（4G）"), from: 3.4, to: 1.1, unit: L("s", "秒") },
      ] },
      { type: "bars", title: L("Largest pictures left", "剩下最大的图片"), unit: "KB", items: [{ label: "about/team.jpg", value: 412 }, { label: "about/office.jpg", value: 286 }, { label: "about/map.png", value: 154 }] },
      { type: "next", items: [L("Compress the About page too", "把「关于」页的图也压一下"), L("Check every week and tell me above 300 KB", "每周查一次，超过 300 KB 的告诉我")] },
    ] satisfies Block[] });
    emit({ ...at(75), from: "owner", kind: "owner", text: L("The login test keeps failing on CI, please look into it", "CI 上登录测试老是挂，帮我看看") });
    emit({ ...at(74), from: "hub", kind: "notice", ref: "T-0116", text: L("On it: T-0116 Fix the flaky login test.", "收到，已建任务 T-0116：修复不稳定的登录测试。") });
    emit({ ...at(40), from: "noob@linux-box", kind: "notice", ref: "T-0116", attachments: ["/media/flaky-login-test.md"], text: L("Fixed: the test raced the session cookie. PR #42 waits for it; 50 CI runs passed.", "修好了：测试和 session cookie 有竞争。PR #42 改为等待 cookie，CI 连跑 50 次全过。") });
    const d = cards[0];
    emit({ ...at(39), from: "hub", kind: "decision", ref: d.id, text: L(`${d.question}\n\nThe fix is small and CI is green: 50 of 50 runs passed, 45 of 50 before.\n\nRecommended: *A*`, `${d.question}\n\n改动很小，CI 全绿：连跑 50 次都过，之前 50 次里过 45 次。\n\n建议：*A*`), options: d.options,
      similar: [{ id: "D-0038", question: L("Merge the fix of the flaky checkout test?", "合并结账测试的修复吗？"), answer: L("B: Close it and look for the cause", "B: 关掉，先找原因"), at: iso(60 * 24 * 4) }], blocks: [
      { type: "compare", from: L("Before", "修复前"), to: L("After", "修复后"), rows: [{ label: L("CI runs passed", "CI 通过次数"), from: "45 / 50", to: "50 / 50" }] },
      { type: "sources", items: [
        { title: "PR #42", url: "https://github.com/acme/website/pull/42", note: L("Waits for the session cookie before navigating", "跳转前先等 session cookie 写好") },
        { title: L("The task that found the cause", "查出原因的任务"), ref: "T-0116" },
      ] },
    ] satisfies Block[] });
    emit({ ...at(20), from: "hub", kind: "proposals", ref: "P-0007", text: L("Automations I could set up. Pick the ones to approve:\n1. Check broken links on the website every day\n2. Post a Friday summary of finished work", "这些事我可以自动做，选你要批准的：\n1. 每天检查网站死链\n2. 每周五总结完成的工作"), options: cards[1].options, items: [
      { n: 1, title: L("Check broken links on the website every day", "每天检查网站死链"), why: L("Two links broke this month and stayed broken for days", "这个月断过两个链接，都过了好几天才发现"), project: "website", every: "daily 08:00", automation: "links" },
      { n: 2, title: L("Post a Friday summary of finished work", "每周五总结完成的工作"), why: L("You asked for one by hand on the last two Fridays", "最近两个周五你都手动要过一次"), every: "weekly FRI 17:00" },
    ] });
    emit({ ...at(5), from: "hub", kind: "notice", ref: "T-0117", channel: "website", text: L("Started T-0117: drafting the launch blog post.", "开始 T-0117：起草发布博客。") });
  }
  let fleetWaits = false; // "update all machines": the busy ones wait a while
  let seeded = false;
  const ensure = () => { if (!seeded) { seeded = true; seed(); } };

  // ---------------------------------------------------------------- views
  const count = (s: string) => tasks.filter((t) => t.state === s).length;
  const modes = new Map<string, string>(), backupUntil = iso(-130);
  let update: { at: string; ts: string; state: string } | undefined;
  function status(): Status & { hub: { online: boolean; seen: string } } {
    const active = tasks.filter((t) => t.state === "active");
    const slots = (settingsView.current.host as { max_parallel?: number } | undefined)?.max_parallel ?? settingsView.effective.max_parallel ?? 3;
    const host = (name: string, os: string, arch: string, clis: string[], primary: boolean) => ({
      host: name, caps: [`os:${os}`, `arch:${arch}`, ...clis.map((c) => `cli:${c}`)], primary, seen: iso(0),
      busy: active.filter((t) => t.host === name).length, os, arch, clis, lan: primary ? "192.168.1.10" : "192.168.1.23",
      stats: { loadRatio: primary ? 0.31 : 0.58, cores: primary ? 12 : 16, memFreePct: 46, diskFreeGB: primary ? 412 : 180, diskFreePct: 58 },
      accounts: [
        ...clis.map((cli) => ({ cli, name: "default", state: "ok" as const, auth: "oauth" as const, mode: modes.get(`${name}/${cli}`), active: modes.get(`${name}/${cli}`) !== "backup" })),
        ...(primary ? [{ cli: "claude", name: "backup", label: L("Backup", "备用"), state: "cooldown" as const, auth: "oauth" as const, mode: modes.get(`${name}/claude`), until: backupUntil }] : []),
      ],
      running: active.filter((t) => t.host === name).map((t) => ({ id: t.id, title: t.title, agent: t.agent, started: t.started, activity: t.activity })),
      recent: tasks.filter((t) => t.host === name && t.state === "done").slice(0, 3).map((t) => ({ id: t.id, title: t.title, state: "done", finished: t.finished })),
      slots, free: Math.max(0, slots - active.filter((t) => t.host === name).length),
      update: update && fleetWaits && active.some((t) => t.host === name) ? { ...update, state: "waiting" } : update,
      rev: "e2ddc14b7f0c3d9a8e6f5b4c3d2e1f0a9b8c7d6e", rev_url: "https://github.com/LVtomatoJ/noob",
    });
    return {
      tasks: { proposed: 0, inbox: count("inbox"), active: count("active"), blocked: 0, failed: count("failed"), done: count("done") + 40 },
      active,
      recent: tasks.filter((t) => t.state !== "active" && t.state !== "cancelled" && !t.quiet).sort((a, b) => String(b.updated).localeCompare(String(a.updated))),
      decisions: cards.filter((c) => c.open).map(({ id, kind, question, held, task }) => ({ id, kind, question, held, ...(task ? { task } : {}) })),
      hosts: [host("studio", "macos", "arm64", ["claude", "codex", "agy"], true), host("linux-box", "linux", "x64", ["claude", "codex"], false)],
      update, skills: skills.status(),
      hub: { online: true, seen: iso(0) },
    };
  }

  function channelsView(): { channels: Channel[] } {
    return {
      channels: channels.map((c) => {
        const items = [
          ...tasks.filter((t) => t.channels?.includes(c.slug)).map((t) => ({ id: t.id, kind: "task" as const, title: t.title, state: t.state ?? "", updated: String(t.updated ?? "") })),
        ].sort((a, b) => b.updated.localeCompare(a.updated));
        const last = events.filter((e) => e.channel === c.slug).map((e) => e.ts).concat(items.map((i) => i.updated)).sort().pop() ?? c.created;
        return { slug: c.slug, name: c.name, goal: c.goal, status: c.archived ? "archived" : "active", created: c.created, last_activity: last, stale: false, count: items.length, refs: items.map((i) => i.id), items, repos: c.repos, notes: c.notes, ...(c.due ? { due: c.due } : {}) };
      }),
    };
  }

  // ---------------------------------------------------------------- the team at work
  function newTask(title: string, request: string, channel?: string): Task {
    const t: Task = { id: `T-${String(++taskSeq).padStart(4, "0")}`, title, agent: "noob", host: "studio", state: "active", request, source: "owner",
      created: iso(), started: iso(), updated: iso(), cli: "claude", activity: { at: iso(), step: "Read · README.md", steps: 1 }, ...(channel ? { channels: [channel] } : {}) };
    tasks.unshift(t);
    return t;
  }

  function answer(id: string, choice: string, ref: string | undefined) {
    const card = cards.find((c) => c.id === id);
    if (!card || !card.open) return say({ from: "hub", kind: "system", text: L(`${id} was already answered.`, `${id} 已经处理过了。`) });
    card.open = false;
    pushStatus();
    if (card.kind === "proposals") {
      const all = choice.toLowerCase() === "all", picked = choice.split(/[\s,，]+/), items = events.find((e) => e.ref === id)?.items ?? [];
      const yes = items.filter((x) => all || picked.includes(String(x.n))), n = yes.length;
      for (const x of yes) {
        const have = settingsView.effective.routines.find((r) => r.name === x.automation);
        if (have) have.enabled = true;
        else if (x.every) { x.automation = "friday-summary"; settingsView.effective.routines.push({ name: x.automation, desc: x.title, every: x.every, enabled: true, custom: true, task: true, prompt: x.title, ...clock(17, 5) }); }
      }
      return later(900, () => say({ from: "hub", kind: "notice", ref, text: n ? L(n === 1 ? "Approved 1 automation. It starts on its next schedule." : `Approved ${n} automations. They start on their next schedule.`, `已批准 ${n} 个自动化，到点就会开始。`) : L("Noted, none of them.", "好的，都不要。") }));
    }
    later(900, () => say({ from: "hub", kind: "notice", ref: card.task ?? ref, text: L(`Got ${id}: ${choice}.`, `收到 ${id}：${choice}。`) }));
    if (/^A/i.test(choice)) later(2500, () => say({ from: "noob@linux-box", kind: "notice", ref: card.task, text: L("Merged PR #42 (squash). CI on main is green.", "已合并 PR #42（squash），main 上 CI 全绿。") }));
  }

  /** What the demo team reports back: a plausible result for the usual kinds of request. */
  function resultOf(text: string, title: string): string {
    if (/link/i.test(text) || /链接|死链/.test(text)) return L("Done: checked 214 links on 36 pages. 3 were broken (two moved docs pages, one dead external link); fixed in PR #45.", "完成：检查了 36 个页面的 214 个链接，3 个失效（两个文档页挪了位置，一个外链已失效），已在 PR #45 修好。");
    if (/test|ci\b/i.test(text) || /测试/.test(text)) return L("Done: the suite passes again. One test depended on the clock; it now uses a fixed time. PR #46 is ready.", "完成：测试重新全部通过。有一个测试依赖当前时间，已改成固定时间。PR #46 已就绪。");
    if (/summar|report|review/i.test(text) || /总结|汇总|报告/.test(text)) return L("Done: the summary is ready. 12 tasks finished this week, 1 decision waits for you. Full report in reports/weekly.md.", "完成：总结写好了。本周完成 12 个任务，还有 1 个决定等你。完整报告在 reports/weekly.md。");
    return L(`Done: ${title}. The details are in the task.`, `完成：${title}。细节写在任务里。`);
  }

  function work(owner: HubEvent) {
    const text = owner.text.trim();
    const m = text.match(/^\s*([DLP]-[A-Z]?\d{4,})\s+(.+)$/s);
    const id = m?.[1] ?? (/^[DLP]-/.test(owner.ref ?? "") ? owner.ref! : ""), said = m ? m[2].trim() : text;
    if (id && !settles(id, !!events.find((e) => e.ref === id)?.items?.length, said)) // as the servers: a question about a list leaves it open
      return later(900, () => say({ from: "hub", kind: "notice", text: L("Each one takes a few minutes on a machine that is free. The list stays open until you pick.", "每一件只占空闲机器几分钟。清单还开着，等你选。") }));
    if (id) return answer(id, said, owner.ref);
    if (owner.thread && owner.ref) {
      const at = tasks.find((x) => x.id === owner.ref && x.state === "active");
      if (at?.activity) later(700, () => { if (at.activity) { at.activity = { ...at.activity, at: iso(), heard: owner.id }; pushStatus(); } });
      return later(1200, () => say({ from: "noob@studio", kind: "notice", ref: owner.ref, thread: true, text: L("Noted, I'll take that into account for this task.", "好的，这个任务里我会照这个来。") }));
    }
    if (/^(hi|hello|hey|你好|嗨|在吗)/i.test(text)) {
      return later(900, () => say({ from: "hub", kind: "notice", ...(owner.channel ? { channel: owner.channel } : {}), text: L("Hi! This is the Noob demo. Ask for anything, for example \"check the website for broken links\", and watch it work.", "你好！这是 Noob 演示。随便交代一件事，比如「检查一下网站有没有死链」，看看它怎么干活。") }));
    }
    const title = text.split("\n")[0].replace(/[。.!！?？]+$/, "").slice(0, 60);
    later(1000, () => {
      const t = newTask(title, text, owner.channel);
      t.message = owner.id;
      say({ from: "hub", kind: "notice", ref: t.id, ...(owner.channel ? { channel: owner.channel } : {}), text: L(`On it: ${t.id} ${title}.`, `收到，已建任务 ${t.id}：${title}。`) });
      pushStatus();
      later(3500, () => { t.activity = { at: iso(), step: "Bash · rg TODO", steps: 7 }; pushStatus(); });
      later(8000, () => {
        t.state = "done";
        t.finished = t.updated = iso();
        delete t.activity;
        const summary = resultOf(text, title);
        t.runs = [{ ts: iso(), host: "studio", cli: "claude", status: "done", summary }];
        say({ from: "noob@studio", kind: "notice", ref: t.id, text: summary }); // results show in the main chat too
        pushStatus();
      });
    });
  }

  // ---------------------------------------------------------------- the API
  const ok = (data: unknown = { ok: true }): Reply => ({ status: 200, data });
  const notFound: Reply = { status: 404, data: { error: "not found" } };

  async function handle(method: string, url: string, body?: unknown): Promise<Reply> {
    ensure();
    const [p, query = ""] = url.split("#")[0].split("?");
    const params = new Map(query.split("&").filter(Boolean).map((kv) => {
      const [k, v = ""] = kv.split("=");
      return [decodeURIComponent(k), decodeURIComponent(v.replace(/\+/g, " "))] as const;
    }));
    const q = (k: string) => params.get(k) ?? "";
    if ((method === "PUT" && p === "/api/settings" || method === "POST" && p === "/api/messages") &&
      (!body || typeof body !== "object" || Array.isArray(body))) return { status: 400, data: { error: "expected a JSON object" } };
    const b = (body ?? {}) as Record<string, unknown>;
    if (p.startsWith("/media/")) {
      const doc = docs.get(p);
      return doc ? { status: 200, data: null, text: doc } : notFound;
    }
    if (p === "/api/skills" || p.startsWith("/api/skills/")) {
      const r = skills.handle(method, p.slice("/api/skills".length + 1), q, b);
      if (method === "POST" && r.status === 200) pushStatus();
      return r;
    }
    switch (`${method} ${p}`) {
      case "POST /api/auth/start": return ok({ ok: true, delivery: "demo" });
      case "POST /api/auth/verify": return ok({ session: DEMO_TOKEN });
      case "POST /api/auth/logout": return ok();
      case "GET /api/feed": {
        const since = q("since");
        return ok({ events: events.filter((e) => !since || e.ts > since).slice(-300) });
      }
      case "GET /api/status": return ok(status());
      case "POST /api/messages": {
        const { text = "", reply_to } = b;
        if (typeof text !== "string" || (reply_to !== undefined && typeof reply_to !== "string")) return { status: 400, data: { error: "bad message" } };
        const prior = b.client_id ? events.find((e) => e.client_id === b.client_id) : undefined;
        if (prior) return ok(prior);
        const ev = say({ from: "owner", kind: "owner", text, ...(b.reply_to ? { ref: String(b.reply_to) } : {}), ...(b.client_id ? { client_id: String(b.client_id) } : {}),
          ...(Array.isArray(b.attachments) && b.attachments.length ? { attachments: b.attachments as string[] } : {}), ...(b.thread ? { thread: true } : {}), ...(b.channel ? { channel: String(b.channel) } : {}) });
        work(ev);
        return ok(ev);
      }
      case "POST /api/uploads": return ok({ url: `/media/upload-${++seq}.png` });
      case "GET /api/settings": return ok(settingsView);
      case "GET /api/secrets": return ok({ secrets: demoSecrets });
      case "PUT /api/secrets": {
        const name = String(b.name ?? "");
        demoSecrets = demoSecrets.filter((k) => k.name !== name);
        if (b.value) demoSecrets = [...demoSecrets, { name, updated: new Date().toISOString() }].sort((x, y) => x.name.localeCompare(y.name));
        return ok({ secrets: demoSecrets });
      }
      // demo: the list applies at once (no primary to wait for); this device is 203.0.113.7
      case "GET /api/allow-ips": return ok(demoAllow());
      case "PUT /api/allow-ips": {
        const list = [...new Set((Array.isArray(b.entries) ? b.entries : []).map((e) => String(e).trim()).filter(Boolean))];
        if (list.length && !list.some((e) => e === DEMO_IP || e === "203.0.113.0/24")) return { status: 400, data: { error: `这台设备的 IP ${DEMO_IP} 将不在名单里，保存后你会被挡在外面。`, code: "self", ips: [DEMO_IP] } };
        demoAllowList = list;
        return ok(demoAllow());
      }
      case "PUT /api/settings": {
        const deep = (a: Record<string, unknown>, c: Record<string, unknown>): Record<string, unknown> => {
          const o = { ...a };
          for (const [k, v] of Object.entries(c ?? {})) o[k] = v && typeof v === "object" && !Array.isArray(v) ? deep((o[k] ?? {}) as Record<string, unknown>, v as Record<string, unknown>) : v;
          return o;
        };
        settingsView = { ...settingsView, current: deep(settingsView.current, b) };
        if (b.host) pushStatus();
        return ok(settingsView);
      }
      case "GET /api/tasks": {
        const needle = q("q").toLowerCase(), offset = Number(q("offset")) || 0, limit = Number(q("limit")) || 30;
        const states = ({ active: ["active"], waiting: ["inbox", "waiting", "nohost", "parked", "proposed"], blocked: ["blocked"], done: ["done"], failed: ["failed", "cancelled"] } as Record<string, string[]>)[q("state")];
        const mine = (t: Task) => t.source === `routine:${q("routine")}` || t.source === `approved:routine:${q("routine")}`;
        const all = tasks.filter((t) => !needle || `${t.id} ${t.title} ${t.runs?.at(-1)?.summary ?? ""}`.toLowerCase().includes(needle))
          .filter((t) => (!q("routine") || mine(t) || (q("followups") === "1" && !!t.parent && (t.parent === "T-0101" ? q("routine") === "deps" : tasks.some((x) => x.id === t.parent && mine(x))))) && (!q("channel") || !!t.channels?.includes(q("channel"))))
          .filter((t) => !states || states.includes(String(t.state ?? "")))
          .sort((a, c) => { const k = q("sort") === "created" ? "created" : "updated"; return String(c[k] ?? c.updated ?? "").localeCompare(String(a[k] ?? a.updated ?? "")); });
        // as the server's rows (historyRow in cloud/src/tools.ts): the runs, the request and the last step come with the task's own page
        return ok({ tasks: all.slice(offset, offset + limit).map(({ runs, request: _request, activity: _activity, log: _log, plan: _plan, findings: _findings, ...t }) => ({ ...t, summary: runs?.at(-1)?.summary })), total: all.length });
      }
      case "GET /api/tasks/get": {
        const t = tasks.find((x) => x.id === q("id"));
        if (!t) return notFound;
        const decisions = cards.filter((c) => c.task === t.id).map((c) => c.id);
        return ok({ ...t, decisions, events: events.filter((e) => e.ref === t.id || decisions.includes(e.ref ?? "")) });
      }
      case "POST /api/tasks/cancel": {
        const t = tasks.find((x) => x.id === b.id);
        if (!t) return { status: 400, data: { error: "id required" } };
        t.state = b.done ? "done" : "cancelled";
        t.updated = t.finished = iso();
        delete t.activity;
        later(600, () => { say({ from: "hub", kind: "notice", ref: t.id, text: b.done ? L(`Marked ${t.id} as done.`, `已把 ${t.id} 标为完成。`) : L(`Cancelled ${t.id}.`, `已取消 ${t.id}。`) }); pushStatus(); });
        return ok();
      }
      case "POST /api/tasks/restore": {
        const t = tasks.find((x) => x.id === b.id);
        if (!t || t.state !== "cancelled") return { status: 409, data: { error: "not cancelled" } };
        t.state = t.runs?.at(-1)?.status === "failed" ? "failed" : "inbox";
        delete t.finished;
        later(200, pushStatus);
        return ok({ ok: true, state: t.state });
      }
      case "POST /api/tasks/retry": {
        const t = tasks.find((x) => x.id === b.id);
        if (!t || t.state !== "failed") return { status: 409, data: { error: "not failed" } };
        Object.assign(t, { state: "active", started: iso(), updated: iso(), cli: typeof b.cli === "string" ? b.cli : t.cli, activity: { at: iso(), step: L("Reading what went wrong", "看上次哪里出了错"), steps: 1 } });
        delete t.finished;
        later(200, pushStatus);
        return ok();
      }
      case "GET /api/search": {
        const words = q("q").toLowerCase().split(/\s+/).filter(Boolean), has = (s: string) => !!words.length && words.every((w) => s.toLowerCase().includes(w));
        const line = (s: string) => s.split("\n").find((l) => words.some((w) => l.toLowerCase().includes(w)))?.trim().slice(0, 200) ?? "";
        return ok({
          messages: events.filter((e) => e.kind !== "system" && has(e.text)).reverse().slice(0, 20).map((e) => ({ id: e.id, ts: e.ts, from: e.from, text: line(e.text), ...(e.ref ? { ref: e.ref } : {}), ...(e.channel ? { channel: e.channel } : {}) })),
          reports: [...docs].filter(([, text]) => has(text)).map(([path, text]) => ({ path, title: text.match(/^#\s+(.+)$/m)?.[1] ?? path, line: line(text), ts: iso(40) })),
        });
      }
      case "GET /api/channels": return ok(channelsView());
      case "GET /api/channels/feed": {
        const c = channelsView().channels.find((x) => x.slug === q("slug"));
        if (!c) return notFound;
        const all = channelDigest(events, c.refs ?? [], c.slug, Infinity), n = Number(q("limit")) || 200;
        return ok({ events: all.slice(-n), more: all.length > n });
      }
      case "POST /api/channels": {
        const name = String(b.name ?? "").trim();
        if (!b.slug && !name) return { status: 400, data: { error: "slug or name required" } };
        const slug = String(b.slug ?? slugify(name));
        let c = channels.find((x) => x.slug === slug);
        if (!c) { if (b.slug) return notFound; channels.push(c = { slug, name, goal: "", created: iso(), archived: false, repos: [], notes: "" }); }
        if (name) c.name = name;
        if (typeof b.goal === "string") c.goal = b.goal;
        if (typeof b.notes === "string") c.notes = b.notes;
        if (typeof b.due === "string") c.due = b.due || undefined;
        if (Array.isArray(b.repos)) c.repos = b.repos.map(String);
        if (typeof b.archived === "boolean") c.archived = b.archived;
        return ok({ ok: true, slug });
      }
      case "POST /api/routines/run": {
        const r = settingsView.effective.routines.find((x) => x.name === b.name) ?? (settingsView.current as { routines?: Record<string, Partial<Automation>> }).routines?.[String(b.name)];
        if (!r) return { status: 400, data: { error: "name required" } };
        const source = `approved:routine:${b.name}`, mine = tasks.filter((t) => t.source === source || t.source === `routine:${b.name}`);
        if (mine.some((t) => t.state === "inbox")) return { status: 409, data: { error: "already queued" } };
        const busy = mine.some((t) => t.state === "active"); // one copy may wait for the one that runs
        later(600, () => { const t = newTask(r.desc || String(b.name), r.prompt ?? "", r.project); t.source = source; if (busy) { t.state = "inbox"; delete t.activity; delete t.started; } pushStatus(); });
        return ok({ ok: true, queued: busy });
      }
      case "POST /api/slack/check": return ok({ ok: true, check: { at: iso(), items: [
        { id: "app_token", status: "ok" }, { id: "user_token", status: "ok", detail: `@${L("you", "你")} · Acme` },
        ...["channels:history", "groups:history", "im:history", "mpim:history", "chat:write", "channels:read", "groups:read", "users:read"].map((s) => ({ id: `scope:${s}`, status: "ok" })),
        ...settingsShown(settingsView).effective.slack!.rules.channels.map((c) => ({ id: `channel:${c}`, status: "ok" })),
      ] } });
      case "POST /api/fleet/auth":
        modes.set(`${b.host}/${b.cli}`, String(b.mode));
        later(400, pushStatus);
        return ok();
      case "POST /api/fleet/update":
        update = { at: iso(), ts: iso(), state: "updating" }; fleetWaits = false;
        pushStatus();
        later(800, () => { update = { at: update!.at, ts: iso(), state: "current" }; fleetWaits = true; pushStatus(); });
        later(4_000, () => { fleetWaits = false; pushStatus(); say({ from: "hub", kind: "system", text: L("Every machine is on the latest version.", "所有机器都已经是最新版本。") }); });
        return ok();
      case "GET /api/files/list": {
        const prefix = q("prefix");
        return ok({ files: [...files].filter(([path]) => path.startsWith(prefix)).map(([path, f]) => ({ path, title: titleIn(f.content), size: f.content.length, updated: f.updated, version: f.version ?? 1, by: f.by ?? "studio", ...(f.used ? { used: f.used } : {}) })) });
      }
      case "GET /api/files/read": {
        const f = files.get(q("path"));
        return f ? ok({ path: q("path"), content: f.content, size: f.content.length, updated: f.updated, version: f.version ?? 1 }) : notFound;
      }
      case "GET /api/files/history": {
        const path = q("path");
        if (!validPath(path)) return { status: 400, data: { error: "path required" } };
        if (!readable(path)) return { status: 403, data: { error: "path not readable" } };
        const f = files.get(path);
        const all = past.get(path) ?? (f ? [{ seq: 1, version: f.version ?? 1, ts: f.updated, by: f.by ?? "studio", msg: "", content: f.content }] : []);
        return ok({ history: all.slice(0, Number(q("limit")) || 50).map(({ content, ...h }) => ({ ...h, hash: String(h.seq), deleted: false, size: content.length, ...(q("content") === "1" ? { content: btoa(String.fromCharCode(...new TextEncoder().encode(content))) } : {}) })) });
      }
      case "POST /api/files/revert": {
        const path = b.path;
        if (!validPath(path) || !EDITABLE.test(path)) return { status: 400, data: { error: "this file cannot be edited here" } };
        const bySeq = Number.isInteger(b.seq) && Number(b.seq) > 0, byVer = Number.isInteger(b.version) && Number(b.version) >= 0;
        if (!bySeq && !byVer) return { status: 400, data: { error: "{path, seq|version} required" } };
        const h = past.get(path)?.find((x) => bySeq ? x.seq === b.seq : x.version === b.version), f = files.get(path);
        if (!h || !f) return notFound;
        files.set(path, { ...f, content: h.content, updated: iso(), version: (f.version ?? 1) + 1, by: "owner" });
        past.set(path, [{ ...h, seq: ++seq, version: (f.version ?? 1) + 1, ts: iso(), by: "owner", msg: "" }, ...past.get(path)!]);
        return ok({ path, version: (f.version ?? 1) + 1 });
      }
      case "GET /api/files/search": {
        const words = q("q").toLowerCase().split(/\s+/).filter(Boolean);
        return ok({ files: words.length ? [...files].filter(([path]) => !/^(?:reports|decisions)\//.test(path)).flatMap(([path, f]) => {
          const lines = f.content.split("\n").filter((l) => words.some((w) => l.toLowerCase().includes(w)));
          return words.every((w) => `${path}\n${f.content}`.toLowerCase().includes(w)) ? [{ path, title: titleIn(f.content), updated: f.updated, count: lines.length, lines: lines.slice(0, 4) }] : [];
        }) : [] });
      }
      case "POST /api/files/write": {
        const path = String(b.path ?? ""), old = files.get(path);
        if (!validPath(path) || !EDITABLE.test(path) || typeof b.content !== "string" || !b.content.trim()) return { status: 400, data: { error: "this file cannot be edited here" } };
        const live = old ? old.version ?? 1 : 0;
        if (Number(b.version ?? 0) !== live) return { status: 409, data: { error: "the file changed meanwhile", version: live } };
        if (old && !past.has(path)) past.set(path, [{ seq: ++seq, version: live, ts: old.updated, by: old.by ?? "studio", msg: "", content: old.content }]);
        files.set(path, { ...old, content: b.content, updated: iso(), version: live + 1, by: "owner" });
        past.set(path, [{ seq: ++seq, version: live + 1, ts: iso(), by: "owner", msg: "", content: b.content }, ...(past.get(path) ?? [])]);
        return ok({ path, version: live + 1, updated: iso() });
      }
      case "GET /api/push/vapid": return { status: 503, data: { error: L("Notifications are off in the demo", "演示里没有推送通知") } };
      case "POST /api/push/phone": return ok({ ok: true, ready: false });
      case "POST /api/push/subscribe": case "POST /api/push/unsubscribe": case "POST /api/push/test": return ok();
    }
    return notFound;
  }

  /** A connection like /api/stream?v=2: events and {"$status"} frames, "pong" to "ping". */
  function connect(onFrame: Listener): { send: (data: string) => void; close: () => void } {
    ensure();
    listeners.add(onFrame);
    return { send: (data) => { if (data === "ping") onFrame("pong"); }, close: () => listeners.delete(onFrame) };
  }

  return { handle, connect, status: () => { ensure(); return status(); } };
}

// ---------------------------------------------------------------- the app's transport

let shared: ReturnType<typeof createDemoHub> | null = null;
const demoHub = () => (shared ??= createDemoHub());

type Init = { method?: string; body?: unknown; headers?: unknown };
/** What the app reads of a fetch response. */
type Res = { ok: boolean; status: number; json(): Promise<any>; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> };

/** `fetch`, except that demo addresses are answered by the in-app demo hub. */
export async function hubFetch(url: string, init?: Init): Promise<Res> {
  if (!isDemo(url)) return fetch(url, init as RequestInit) as unknown as Promise<Res>;
  let body: unknown;
  if (typeof init?.body === "string") { try { body = JSON.parse(init.body); } catch { body = undefined; } }
  const r = await demoHub().handle((init?.method ?? "GET").toUpperCase(), url.replace(/^https?:\/\/demo/i, ""), body);
  const text = r.text ?? JSON.stringify(r.data);
  return {
    ok: r.status >= 200 && r.status < 300, status: r.status,
    json: async () => (r.text !== undefined ? JSON.parse(r.text) : r.data),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer,
  };
}

/** The slice of WebSocket the hub client uses. */
export type Socket = {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((m: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
};

/** `new WebSocket(url)`, except that demo addresses connect to the in-app demo hub. */
export function openSocket(url: string): Socket {
  if (!/^wss?:\/\/demo(\/|$)/i.test(url)) return new WebSocket(url) as unknown as Socket;
  const s: Socket = {
    readyState: 0, onopen: null, onmessage: null, onclose: null,
    send: (data) => conn?.send(data),
    close: () => { if (s.readyState === 3) return; s.readyState = 3; conn?.close(); setTimeout(() => s.onclose?.(), 0); },
  };
  let conn: ReturnType<ReturnType<typeof createDemoHub>["connect"]> | null = null;
  setTimeout(() => {
    if (s.readyState === 3) return;
    conn = demoHub().connect((data) => setTimeout(() => s.readyState === 1 && s.onmessage?.({ data }), 0));
    s.readyState = 1;
    s.onopen?.();
  }, 0);
  return s;
}
