// The demo's skill store: what cloud/src/skills.ts answers the app, over a few made-up skills in memory. Keep the replies in
// step with that file; the store's rules (validation, risk) are its own and only hinted at here.
import { L } from "./i18n";
import type { Skill, SkillFile, SkillLog, SkillUse, SkillVersion } from "./skills";

type Version = SkillVersion & { files: SkillFile[] };
type Entry = Omit<Skill, "description" | "hash" | "origin" | "pending"> & { versions: Version[]; recent: SkillUse[]; log: SkillLog[] };
type Reply = { status: number; data: unknown };

const file = (path: string, text: string, exec = false): SkillFile => ({ path, text, size: text.length, ...(exec ? { exec } : {}) });
const md = (name: string, description: string, body: string) => file("SKILL.md", `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);

export function createDemoSkills(iso: (agoMin?: number) => string) {
  let rev = 7, mode: "review" | "auto" = "review";
  const DAY = 1440;
  const hashOf = (files: SkillFile[]) => { let h = 7; for (const c of files.map((f) => f.path + f.text).join("\n")) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h.toString(16).padStart(8, "0"); };
  const describe = (files: SkillFile[]) => files.find((f) => f.path === "SKILL.md")?.text?.match(/^description:\s*(.+)$/m)?.[1] ?? "";
  const version = (n: number, state: string, origin: Skill["origin"], ago: number, files: SkillFile[], over: Partial<Version> = {}): Version => ({
    version: n, state, origin, description: describe(files), hash: hashOf(files), note: "", evidence: [], risk: { owner: false, reasons: [] }, by: origin === "owner" ? "owner" : "studio", ts: iso(ago), outcomes: {}, files, ...over,
  });
  const skill = (scope: string, name: string, uses: number, versions: Version[], over: Partial<Entry> = {}): Entry => ({
    id: scope ? `${scope}/${name}` : name, scope, name, status: "active", version: versions.find((v) => v.state === "active")?.version ?? 0, locked: false, updated: versions[0].ts, by: versions[0].by,
    uses, last_used: uses ? iso(40) : undefined, versions, recent: [], log: versions.map((v) => ({ ts: v.ts, version: v.version, action: v.state === "proposed" ? "proposed" : v.origin === "builtin" ? "seeded" : "approved", by: v.by, note: v.note })), ...over,
  });

  const deliver = (extra = "") => md("deliver-change", L("Take a code change from request to a pull request that is ready to merge.", "把一个代码改动从需求做到可以合并的 PR。"),
    L(`# Deliver a change\n\n- Read the project's own instructions before touching code.\n- Reproduce a bug before fixing it.\n- One change per pull request.${extra}\n- Run the project's checks and say what they printed.`,
      `# 交付一个改动\n\n- 动代码前先读项目自己的说明。\n- 修 bug 前先复现。\n- 一个 PR 只做一件事。${extra}\n- 跑项目自带的检查，并写明输出。`));
  const flaky = L("\n- A flaky test: run it 50 times on the base branch first, so you know the failure is not yours.", "\n- 测试不稳定时，先在主分支上连跑 50 次，确认不是自己引入的。");

  const skills: Entry[] = [
    skill("", "deliver-change", 31, [
      version(3, "proposed", "learned", 35, [deliver(flaky), file("references/evidence.md", L("# Evidence\n\nWhat a reviewer needs to see.\n", "# 证据\n\n审查的人需要看到什么。\n"))], { headline: L("Check that the main branch is good first", "先确认主分支本来是好的"), note: L("Two flaky-test fixes were sent back because the failure already existed on main.", "有两次不稳定测试的修复被退回，因为主分支上本来就会失败。"), evidence: ["T-0116", "D-0038"], prev: 2 }),
      version(2, "active", "owner", 9 * DAY, [deliver(), file("references/evidence.md", L("# Evidence\n\nWhat a reviewer needs to see.\n", "# 证据\n\n审查的人需要看到什么。\n"))], { note: L("Say what the checks printed", "写明检查的输出"), outcomes: { done: 18, reopened: 2 }, prev: 1 }),
      version(1, "superseded", "builtin", 40 * DAY, [md("deliver-change", L("Take a code change to a pull request.", "把代码改动做成 PR。"), L("# Deliver a change\n\n- One change per pull request.", "# 交付一个改动\n\n- 一个 PR 只做一件事。"))], { risk: null, note: "shipped with Noob", outcomes: { done: 8, reopened: 3 } }),
    ], { recent: [
      { version: 2, task: "T-0116", host: "linux-box", cli: "codex", outcome: "done", ts: iso(40) }, { version: 2, task: "T-0112", host: "linux-box", cli: "claude", outcome: "failed", ts: iso(60 * 20) },
    ] }),
    skill("", "review-pr", 22, [version(1, "active", "builtin", 40 * DAY, [md("review-pr", L("Review someone's pull request at its exact head commit and comment on what matters.", "按 PR 的最新提交审查，并只评论重要的问题。"), L("# Review a pull request\n\n- Check out the head commit.\n- Report a problem only with a concrete failure.", "# 审查 PR\n\n- 检出最新提交。\n- 只有能说出具体后果的问题才写。"))], { risk: null, note: "shipped with Noob", outcomes: { done: 21, failed: 1 } })]),
    skill("", "reporting", 14, [version(1, "active", "builtin", 40 * DAY, [md("reporting", L("Write a report the owner reads in one minute.", "写一份一分钟能读完的报告。"), L("# Reports\n\nConclusion first, then the numbers behind it.", "# 报告\n\n先写结论，再写支撑它的数字。"))], { risk: null, note: "shipped with Noob", outcomes: { done: 14 } })], { locked: true }),
    skill("website", "image-budget", 5, [version(1, "active", "learned", 6 * DAY, [md("image-budget", L("Keep the website's images small: formats, widths and the script that checks them.", "控制网站图片体积：格式、宽度和检查脚本。"), L("# Image budget\n\nRun [the check](scripts/check.sh) before a pull request.", "# 图片预算\n\n提 PR 前跑[检查脚本](scripts/check.sh)。")), file("scripts/check.sh", "#!/bin/sh\nfind public -size +300k -name '*.png'\n", true)], { note: L("Three pages shipped images over 1 MB", "有三个页面上线了超过 1 MB 的图片"), evidence: ["T-0115"], outcomes: { done: 5 } })],
      { recent: [{ version: 1, task: "T-0115", host: "studio", cli: "claude", outcome: "done", ts: iso(180) }] }),
    skill("", "standup-notes", 0, [version(1, "superseded", "learned", 30 * DAY, [md("standup-notes", L("Write a daily standup note.", "写每日站会记录。"), L("# Standup\n\nThree lines a day.", "# 站会\n\n每天三行。"))], { note: L("Asked for twice", "被要求过两次") })], { status: "archived", version: 1 }),
  ];

  const pending = () => skills.filter((s) => s.versions.some((v) => v.state === "proposed")).length;
  const current = (s: Entry) => s.versions.find((v) => v.version === s.version);
  const row = (s: Entry): Skill => { const v = current(s), p = s.versions.find((x) => x.state === "proposed"); return {
    id: s.id, scope: s.scope, name: s.name, status: s.status, version: s.version, hash: v?.hash ?? "", locked: s.locked, origin: (v ?? p)?.origin ?? "", description: (v ?? p)?.description ?? "", updated: s.updated, by: s.by, uses: s.uses, last_used: s.last_used, pending: p?.version }; };
  const note = (s: Entry, v: number, action: string, by = "owner", text = "") => { s.log = [{ ts: iso(), version: v, action, by, note: text }, ...s.log]; s.updated = iso(); s.by = by; rev++; };
  const activate = (s: Entry, v: Version, action: string, text = "") => {
    for (const x of s.versions) if (x.state === "active") x.state = action === "rolled back" ? "rolled_back" : "superseded";
    v.state = "active"; v.prev ??= s.version || undefined; s.version = v.version; s.status = "active"; note(s, v.version, action, "owner", text);
  };
  const retire = (s: Entry) => { for (const v of s.versions) if (v.state === "proposed") v.state = "superseded"; };
  const ok = (data: object = {}): Reply => ({ status: 200, data: { ok: true, ...data } });
  const no = (status: number, error: string, more: object = {}): Reply => ({ status, data: { error, ...more } });

  function handle(method: string, act: string, q: (k: string) => string, b: Record<string, unknown>): Reply {
    if (method === "GET" && act === "") return { status: 200, data: { rev, mode, pending: pending(), skills: skills.map(row).sort((a, c) => a.id.localeCompare(c.id)) } };
    if (method === "GET" && act === "log") return { status: 200, data: { log: skills.flatMap((s) => s.log.map((l) => ({ ...l, skill: s.id }))).sort((a, c) => c.ts.localeCompare(a.ts)) } };
    const id = method === "GET" ? q("id") : String(b.id ?? (b.scope ? `${b.scope}/${b.name}` : b.name) ?? "");
    let s = skills.find((x) => x.id === id);
    if (method === "GET" && act === "get") {
      const v = s && (s.versions.find((x) => x.version === Number(q("version"))) ?? current(s) ?? s.versions[0]);
      return s && v ? { status: 200, data: { ...row(s), shown: v.version, files: v.files, versions: s.versions.map(({ files: _files, ...x }) => x), recent: s.recent, log: s.log } } : no(404, "no such skill");
    }
    if (method !== "POST") return no(404, "not found");
    if (act === "mode") { mode = b.mode === "auto" ? "auto" : "review"; rev++; return ok({ mode }); }
    if (act === "save") {
      const files = ((b.files ?? []) as { path: string; text: string; exec?: boolean }[]).map((f) => file(f.path, f.text, f.exec));
      if (!/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(String(b.name ?? ""))) return no(400, "name (a-z, 0-9, dashes) and an optional project scope required");
      if (!describe(files)) return no(400, "front matter description is missing: it is all an agent sees when choosing a skill");
      if (b.base !== undefined && Number(b.base) !== (s?.version ?? 0)) return no(409, "changed since you opened it", { version: s?.version ?? 0 });
      if (!s) { s = skill(String(b.scope ?? ""), String(b.name), 0, [version(0, "", "owner", 0, files)]); s.versions = []; s.log = []; skills.push(s); }
      retire(s);
      const v = version(Math.max(0, ...s.versions.map((x) => x.version)) + 1, "proposed", "owner", 0, files, { note: String(b.note ?? "") });
      s.versions = [v, ...s.versions];
      activate(s, v, "saved", v.note);
      return { status: 200, data: { id, version: v.version, state: "active", risk: v.risk } };
    }
    if (!s) return no(404, "no such skill");
    const v = s.versions.find((x) => x.version === Number(b.version));
    if ((act === "publish" || act === "reject") && v?.state !== "proposed") return v ? no(409, `version ${v.version} is ${v.state}`) : no(404, "no such version");
    if (act === "publish" && v) { activate(s, v, "approved"); return ok({ version: v.version }); }
    if (act === "reopen" && v) {
      if (v.state !== "rejected") return no(409, `version ${v.version} is ${v.state}`);
      if (s.versions.some((x) => x.state === "proposed")) return no(409, "another change waits already");
      v.state = "proposed"; if (!s.version) s.status = "proposed"; note(s, v.version, "proposed"); return ok();
    }
    if (act === "reject" && v) { v.state = "rejected"; if (!s.version) s.status = "archived"; note(s, v.version, "rejected", "owner", String(b.note ?? "")); return ok(); }
    if (act === "rollback") {
      const to = v ?? s.versions.find((x) => x.version === current(s!)?.prev);
      if (!to || to.version === s.version) return no(409, "no earlier version to go back to");
      activate(s, to, "rolled back", String(b.reason ?? ""));
      return ok({ version: to.version });
    }
    if (act === "restore" && !s.version) return no(409, "it was never published");
    if (act === "archive" || act === "restore") { retire(s); s.status = act === "archive" ? "archived" : "active"; note(s, s.version, act === "archive" ? "archived" : "restored"); return ok(); }
    if (act === "lock") { s.locked = b.locked !== false; note(s, s.version, s.locked ? "locked" : "unlocked"); return ok(); }
    return no(404, "not found");
  }
  return { handle, status: () => ({ rev, mode, pending: pending() }) };
}
