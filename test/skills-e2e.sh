#!/usr/bin/env bash
# End to end with the whole Worker on a local port and two machines: they run the same skill version, a lesson learned on
# one changes the next run on the other, a run out of quota goes on with another CLI, and a task and a card written
# before skills existed go on. The agent CLIs are fakes that do what the skill they were handed says.
set -euo pipefail
trap 'echo "FAIL: skills-e2e.sh line $LINENO: $BASH_COMMAND" >&2' ERR
SRC=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d); trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$W"' EXIT
export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-$HOME/.gitconfig}" HOME="$W/home"; mkdir -p "$HOME/.claude" "$HOME/.codex" "$W/bin"
echo '{"claudeAiOauth":{"accessToken":"x","refreshToken":"y","expiresAt":9999999999999}}' > "$HOME/.claude/.credentials.json"
echo '{"tokens":{"access_token":"x"}}' > "$HOME/.codex/auth.json"
unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL OPENAI_API_KEY CODEX_HOME CLAUDE_CONFIG_DIR NOOB_TASK NOOP_TASK
cat > "$W/bin/agent.ts" <<'F'
// claude: --plugin-dir names the skills, a Skill call opens one. codex: the prompt lists them with their paths.
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const cli = process.argv[2], args = process.argv.slice(3);
// Streamed task input stays open until our result. Judge and planner prompts still end at EOF.
const p = args.includes("--input-format") ? JSON.parse((await createInterface({ input: process.stdin })[Symbol.asyncIterator]().next()).value).message.content : await Bun.stdin.text();
const say = (o: unknown) => console.log(JSON.stringify(o));
const end = (text: string) => { cli === "claude" ? say({ type: "result", num_turns: 2, result: text }) : say({ type: "item.completed", item: { type: "agent_message", text } }); process.exit(0); };
const result = (o: object) => end("```json\n" + JSON.stringify(o) + "\n```");
if (args.includes("--version")) { console.log("0.0.0"); process.exit(0); }
if (p.includes("You place tasks for")) end("```json\n{}\n```");
if (p.includes("the owner's JUDGE")) end('```json\n{"verdict":"hold","reason":"the owner decides"}\n```');
if (p.includes("OUTOFQUOTA") && cli === "claude") end("You've hit your session limit · resets 11:59pm");
if (p.includes("Decision D-")) result({ status: "done", summary: "followed the owner's answer" });
const plugin = args[args.indexOf("--plugin-dir") + 1];
const file = cli === "claude" ? `${plugin}/skills/greeting/SKILL.md` : p.match(/- greeting \(([^)]+)\)/)?.[1] ?? "";
if (!p.includes("GREET") || !existsSync(file)) result({ status: "done", summary: "no skill fits" });
if (cli === "claude") say({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "Skill", input: { skill: "noob:greeting" } }] } });
else say({ type: "item.completed", item: { type: "command_execution", command: `cat ${file}`, exit_code: 0 } });
result({ status: "done", summary: `${cli} wrote: ${readFileSync(file, "utf8").match(/Write: (.*)/)![1]}` });
F
for c in claude codex; do printf '#!/bin/sh\nexec bun "%s" %s "$@"\n' "$W/bin/agent.ts" "$c" > "$W/bin/$c"; chmod +x "$W/bin/$c"; done
export PATH="$W/bin:$PATH"
cd "$SRC"
bun test/hub-local.ts "$W/worker.sqlite" 0 > "$W/hub.json" 2> "$W/hub.err" &
HUB_PID=$!
for _ in $(seq 200); do
  grep -q '"session"' "$W/hub.json" 2>/dev/null && break
  if ! kill -0 "$HUB_PID" 2>/dev/null; then
    echo "FAIL: hub-local.ts exited early:" >&2; cat "$W/hub.err" >&2; exit 1
  fi
  sleep 0.05
done
grep -q '"session"' "$W/hub.json" || { echo "FAIL: hub-local.ts did not become ready in time:" >&2; cat "$W/hub.err" >&2; exit 1; }
URL=$(sed -n 's/.*"url":"\([^"]*\)".*/\1/p' "$W/hub.json")
OWNER=$(sed -n 's/.*"session":"\([^"]*\)".*/\1/p' "$W/hub.json")
owner() { curl -fsS -H "authorization: Bearer $OWNER" -H "content-type: application/json" "$URL/api/skills/$1" -d "$2"; }
at() { local h=$1; shift; NOOB_HOME="$W/$h" HUB_DATA="$W/$h/data" HUB_HOST=$h bun "$SRC/src/cli.ts" "$@"; }
at one init --primary --worker "$URL" --token machine-key >/dev/null
sed -i.bak 's/^\[\[routine\]\]/[[routine_disabled]]/' "$W/one/data/config.toml"; rm "$W/one/data/config.toml.bak"
at two init --worker "$URL" --token machine-key >/dev/null
for h in one two; do cat >> "$W/$h/data/config.local.toml" <<F
[fleet]
primary = "one"
plan_wait_minutes = 0
[server]
url = ""
[idle]
enabled = false
[resources]
disk_min_gb = 0
disk_min_pct = 0
disk_hard_min_gb = 0
mem_min_pct = 1
load_mid = 99
load_high = 99
F
done
# a task runs on the machine its name says; ticks until it has ended (a busy machine takes more than one)
run() { local h=$1 id; shift; id=$(at one add "$@" --host "$h" | tail -1); for _ in 1 2 3 4 5 6 7 8; do at "$h" tick >/dev/null; test -f "$W/$h/data/tasks/done/$id.md" && break; done; cat "$W/$h/data/tasks/done/$id.md"; }

# the empty store was filled with the shipped skills; the owner adds one, both machines run that version
at one tick >/dev/null
test "$(at two skill list | grep -c '@1 ')" -ge 10
owner save "$(bun -e 'console.log(JSON.stringify({name:"greeting",note:"first",files:[{path:"SKILL.md",content:btoa("---\nname: greeting\ndescription: Greetings. Use when a task asks for one.\n---\n\nWrite: hello\n")}]}))')" >/dev/null
owner mode '{"mode":"auto"}' >/dev/null
run one "GREET one" > "$W/r1"; run two "GREET two" > "$W/r2"
for r in r1 r2; do grep -q "skills_used: greeting@1" "$W/$r"; grep -q "claude wrote: hello" "$W/$r"; done
set1=$(cd "$W/one/skills/sets" && cksum */skills/greeting/SKILL.md); test "$set1" = "$(cd "$W/two/skills/sets" && cksum */skills/greeting/SKILL.md)"

# what machine one learned is what machine two does next, with nothing restarted or synced by hand
at one skill get greeting "$W/draft" >/dev/null
echo "Write: hello, and thanks for waiting" > "$W/line"; sed -i.bak -e "/^Write:/r $W/line" -e '/^Write: hello$/d' "$W/draft/greeting/SKILL.md"; rm "$W/draft/greeting/SKILL.md.bak"
at one skill propose "$W/draft/greeting" --note "say thanks" --evidence T-0001 | grep -q "greeting@2 is live"
run two "GREET again" > "$W/r3"
grep -q "skills_used: greeting@2" "$W/r3"; grep -q "thanks for waiting" "$W/r3"

# out of quota in the middle: the same run goes on with the other CLI and the same skill version
run one "GREET OUTOFQUOTA" > "$W/r4"
grep -q "codex wrote: hello, and thanks" "$W/r4"; grep -q "skills_used: greeting@2" "$W/r4"
grep -q "claude/default" "$W"/one/data/journal/*.md

# a blocked task and its card from before skills, written by a former role: the owner answers, the work goes on once
cat > "$W/one/data/tasks/blocked/T-9001.md" <<F
---
id: T-9001
title: old work
created: 2026-11-01T08:00:00.000Z
status: blocked
agent: release-manager
source: owner
decision: D-9001
host: one
---
Prepare the release.
F
cat > "$W/one/data/decisions/open/D-9001.md" <<F
---
id: D-9001
task: T-9001
question: Release now?
options: "A: yes | B: no"
recommendation: A
created: 2026-11-01T09:00:00.000Z
from: release-manager@one
---
F
at one tick >/dev/null; at one decide D-9001 A >/dev/null
for _ in 1 2 3 4; do at one tick >/dev/null; test -f "$W/one/data/tasks/done/T-9001.md" && break; done
grep -q "followed the owner's answer" "$W/one/data/tasks/done/T-9001.md"
test -f "$W/one/data/decisions/closed/D-9001.md"; test "$(grep -h 'T-9001 ' "$W"/one/data/journal/*.md | grep -c '✅')" = 1
echo "SKILLS E2E OK"
