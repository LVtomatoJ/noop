// `noob migrate [<bundle>] [--apply]`: move a fleet that was set up around agent roles to skills. Without --apply it only
// shows the change. Everything is worked out on a scratch copy first; what it replaces is kept in ~/.noob/migrated/.
//   - what was set per role (CLI order, autonomy) becomes the same setting of the automations that role ran
//   - the method policies every run had to read move to memory/archive/policies/: skills replace them
//   - <bundle>, a folder the owner prepared: data.patch (a git diff of the data folder: their prompts, notes and rules in
//     the new words) and skills/[<project>/]<name>/, offered as proposals that wait for the owner
// Tasks, decisions, the journal, agents/ and every automation's name and last run stay as they are, so nothing is lost and
// nothing runs twice. Running it again changes only what is still old.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { type Cfg, HOME_DIR, P, commitPush, hostName, isPrimary, journal, list, loadConfig, locked, now, pull, readDoc } from "./core";
import { acceptRule, holdUnapproved } from "./guard";
import { offerShipped, proposeFolder } from "./skills";
import { routineOf } from "./work";

const METHOD_POLICIES = ["experiments", "orchestration", "review", "verification"];
const OPEN = ["proposed", "inbox", "active", "waiting", "blocked"];
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const put = (p: string, s: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

/** config.toml without the role an automation named and without the tables keyed by role. Comments and prompts stay. */
export function withoutRoles(toml: string): string {
  const out: string[] = [];
  let quote = "", table = "", held: string[] = []; // held: what follows a blank line in a dropped table may head the next one
  for (const line of toml.split("\n")) {
    const inside = quote;
    for (const [q] of line.matchAll(/"""|'''/g)) quote = quote ? (quote === q ? "" : quote) : q;
    if (!inside) {
      const head = line.match(/^\s*\[+\s*([^\]]+?)\s*\]+/)?.[1];
      if (head) { table = head; out.push(...held); held = []; }
      if (/^(clis|autonomy)\.agents$/.test(table)) { if (!line.trim() || (held.length && line.startsWith("#"))) held.push(line); else held = []; continue; }
      if ((table === "routine" && /^\s*agent\s*=/.test(line)) || (table === "clis" && /^\s*routine_agents\s*=/.test(line))) continue;
    }
    out.push(line);
  }
  return [...out, ...held].join("\n");
}

/** The per-role tables as settings of the automations those roles ran. `open`: roles unfinished tasks still name, which
 *  keep their entry until those tasks are done. */
export function areaSettings(ui: Cfg, cfg: Cfg, roles: Record<string, string>, open: Set<string>, notes: string[] = []): Cfg {
  const next = structuredClone(ui);
  const clis = cfg.clis?.agents ?? {}, levels = cfg.autonomy?.agents ?? {};
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const general = cfg.clis?.areas?.general ?? clis.lead;
  const put = (key: "clis" | "autonomy", area: string, v: unknown) => { ((next[key] ??= {}).areas ??= {})[area] ??= v; };
  if (general && !cfg.clis?.areas?.general) put("clis", "general", general);
  for (const [routine, role] of Object.entries(roles)) {
    if (clis[role] && !same(clis[role], general)) put("clis", routine, clis[role]);
    // A role's level only said whether the judge may answer its cards; an automation's also lets it start. So a freer one is
    // left for the owner to give, and moving to skills loosens nothing.
    const all = cfg.autonomy?.level ?? "onboarding", rank = ["onboarding", "assisted", "autonomous"];
    if (!levels[role] || levels[role] === all) continue;
    if (rank.indexOf(levels[role]) < rank.indexOf(all)) { put("autonomy", routine, levels[role]); notes.push(`automation ${routine}: "${levels[role]}" came from its role and now also means its runs wait for your approval`); }
    else notes.push(`automation ${routine}: its role was "${levels[role]}", it now follows the level of all work (${all}); set its own in the app if it may start by itself`);
  }
  for (const [key, table, base] of [["clis", clis, general], ["autonomy", levels, cfg.autonomy?.level]] as const) {
    const left = Object.fromEntries(Object.entries(table).filter(([role, v]) => open.has(role) && !same(v, base)));
    if (Object.keys(left).length) (next[key] ??= {}).agents = left;
    else if (next[key]) { delete next[key].agents; if (!Object.keys(next[key]).length) delete next[key]; }
  }
  for (const r of Object.values<any>(next.routines ?? {})) if (r) delete r.agent;
  return next;
}

/** `git` on files outside any repository, whatever folder the data lies in. */
function git(args: string[], cwd: string) {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: r.stdout.toString() + r.stderr.toString() };
}

export type Plan = { changed: string[]; notes: string[]; diff: string; skills: { dir: string; scope: string }[] };
/** Works the whole migration out in `scratch`/new, beside the files as they are now in `scratch`/old. */
export function plan(cfg: Cfg, scratch: string, bundle?: string): Plan {
  const old = join(scratch, "old"), next = join(scratch, "new"), notes: string[] = [];
  const patch = bundle ? join(bundle, "data.patch") : "", patched = existsSync(patch)
    ? [...new Set([...readFileSync(patch, "utf8").matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]))] : [];
  const files = [...new Set(["config.toml", "settings.json", ...list(P("policies")).map((p) => `policies/${p.split(/[\\/]/).pop()}`), ...patched])];
  for (const dir of [old, next]) { mkdirSync(dir, { recursive: true }); for (const f of files) if (existsSync(P(f))) { mkdirSync(dirname(join(dir, f)), { recursive: true }); cpSync(P(f), join(dir, f)); } }

  for (const f of patched) {
    if (/(^|\/)\.\.(\/|$)|^\//.test(f)) { notes.push(`${f}: outside the data folder, left out`); continue; }
    const one = ["apply", "-C1", `--include=${f}`, patch];
    if (git(one, next).ok) continue;
    notes.push(git([...one.slice(0, 1), "-R", "--check", ...one.slice(1)], next).ok ? `${f}: already has the prepared text` : `${f}: changed since the bundle was made, its prepared text was NOT applied`);
  }

  // who ran what, from the files before the patch: config.toml names the role, a change made in the app wins
  const ui = JSON.parse(read(join(next, "settings.json")) ?? "{}");
  const roles: Record<string, string> = Object.fromEntries((cfg.routine ?? []).filter((r: any) => r.agent).map((r: any) => [r.name, r.agent]));
  const open = new Set<string>();
  for (const s of OPEN) for (const p of list(P("tasks", s), /^T-.*\.md$/)) { const m = readDoc(p).meta; if (m.agent) open.add(m.agent); if (roles[routineOf(m.source)]) open.add(roles[routineOf(m.source)]); }
  const settings = areaSettings(ui, cfg, roles, open, notes);
  if (JSON.stringify(settings) !== JSON.stringify(ui)) put(join(next, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  const toml = read(join(next, "config.toml"));
  if (toml !== null) { const t = withoutRoles(toml); Bun.TOML.parse(t); if (t !== toml) put(join(next, "config.toml"), t); }

  for (const n of METHOD_POLICIES) {
    const from = join(next, "policies", `${n}.md`), text = read(from);
    if (text === null) continue;
    put(join(next, "memory", "archive", "policies", `${n}.md`), text);
    rmSync(from);
  }

  const parsed = Bun.TOML.parse(read(join(next, "config.toml")) ?? "") as Cfg;
  const former = new Set([...list(P("agents"), /.*/).map((p) => p.split(/[\\/]/).pop()!), ...Object.values(roles)].filter((r) => r !== "lead" && r.length > 4));
  for (const r of [...(parsed.routine ?? []), ...Object.entries<any>(settings.routines ?? {}).map(([name, r]) => ({ ...r, name }))]) {
    const said = [...former].filter((x) => String(r.prompt ?? "").includes(x)), rules = METHOD_POLICIES.filter((x) => String(r.prompt ?? "").includes(`policies/${x}.md`));
    if (said.length || rules.length) notes.push(`automation ${r.name}: its prompt still names ${[...said, ...rules.map((x) => `policies/${x}.md`)].join(", ")}`);
  }

  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
  const all = new Set([old, next].flatMap((d) => walk(d).map((f) => relative(d, f).split(sep).join("/"))));
  const skills: Plan["skills"] = [], root = bundle ? join(bundle, "skills") : "";
  if (existsSync(root)) for (const a of readdirSync(root).sort()) {
    if (existsSync(join(root, a, "SKILL.md"))) skills.push({ dir: join(root, a), scope: "" });
    else if (statSync(join(root, a)).isDirectory()) for (const b of readdirSync(join(root, a)).sort()) if (existsSync(join(root, a, b, "SKILL.md"))) skills.push({ dir: join(root, a, b), scope: a });
  }
  return { changed: [...all].filter((f) => read(join(old, f)) !== read(join(next, f))).sort(), notes, skills, diff: git(["diff", "--no-index", "--no-color", "old", "new"], scratch).out };
}

export async function migrate(argv: string[]): Promise<number> {
  const apply = argv.includes("--apply"), bundle = argv.find((a) => !a.startsWith("-"));
  if (bundle && !existsSync(bundle)) { console.error(`${bundle} not found`); return 1; }
  const cfg = loadConfig(), host = hostName(cfg);
  if (apply && !isPrimary(cfg, host)) { console.error("run this on the primary machine: it owns the fleet's settings"); return 1; }
  if (apply) await pull();
  const scratch = mkdtempSync(join(tmpdir(), "noob-migrate-"));
  try {
    const skills = await locked(() => {
      for (const h of holdUnapproved(host)) console.log(`! ${h.file}: a change nobody approved was undone first; it is kept in ${h.kept}`);
      const p = plan(loadConfig(), scratch, bundle);
      console.log(p.diff || "Settings and policies need no change.");
      if (p.changed.length) console.log(`\n${p.changed.length} files: ${p.changed.join(", ")}`);
      for (const n of p.notes) console.log(`! ${n}`);
      for (const s of p.skills) console.log(`skill ${s.scope ? `${s.scope}/` : ""}${s.dir.split(/[\\/]/).pop()}`);
      if (!apply) { console.log("\nNothing was changed. Run it again with --apply on the primary to make these changes."); return; }
      if (p.changed.length) {
        const kept = join(HOME_DIR, "migrated", now().replace(/[:]/g, "-"));
        for (const f of p.changed) {
          const before = read(P(f)), after = read(join(scratch, "new", f));
          if (before !== null) put(join(kept, f), before);
          if (after === null) rmSync(P(f)); else put(P(f), after);
          if (/^(config\.toml|settings\.json|policies\/)/.test(f)) acceptRule(f);
        }
        journal(host, `🔁 migrated to skills: ${p.changed.length} files (the former ones are in ${kept})`);
        console.log(`\nDone. The former files are in ${kept}`);
      }
      return p.skills;
    });
    if (!skills) return 0;
    await commitPush(`[${host}] migrate to skills`);
    let failed = 0;
    const first = await offerShipped(); // before the fleet's own: a store that holds anything takes no first fill
    if (first) console.log(first);
    for (const s of skills) {
      const said = await proposeFolder(s.dir, { scope: s.scope, note: "Brought over from the fleet's former roles, policies and notes.", evidence: ["noob migrate"] }).catch((e) => { failed++; return String(e.message ?? e); });
      console.log(said);
    }
    return failed ? 1 : 0;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
