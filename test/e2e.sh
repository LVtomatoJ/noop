#!/usr/bin/env bash
# End-to-end: sandbox data mirror synced to an offline fake of the Worker files API
# (HUB_SYNC_FAKE = the real cloud/src/files.ts over a local SQLite file), fake agent CLIs, run ticks.
set -euo pipefail
trap 'echo "FAIL: e2e.sh line $LINENO: $BASH_COMMAND" >&2' ERR
SRC=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
# ticks scan and clean ~/.noob/work: never the real one. Git still reads the caller's ~/.gitconfig (CI sets its identity there)
export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-$HOME/.gitconfig}" HOME="$W/home"; mkdir "$HOME"
unset NOOB_TASK NOOP_TASK # set where a run starts this script: what is the owner's is refused there
export NOOB_HOME="$W" HUB_DATA="$W/data" HUB_HOST=pc HUB_SYNC_FAKE="$W/worker.sqlite"
cd "$SRC"; hub() { bun "$SRC/src/cli.ts" "$@"; }
hub init --primary >/dev/null
cd "$W/data"
cat > "$W/fake-agent" <<'F'
#!/usr/bin/env bash
p=$(cat)
if grep -q "You are the owner.s JUDGE" <<<"$p"; then echo '```json
{"verdict":"hold","reason":"new taste call"}
```'; exit; fi
if grep -q "You place tasks for an AI agent fleet" <<<"$p"; then
  test ! -e "$NOOB_HOME/noplan" || { echo '```json
{}
```'; exit; }
  echo '```json'; grep -oE '^- T-[0-9]+' <<<"$p" | sed 's/^- //' | awk 'BEGIN{printf "{"} {printf "%s\"%s\": {\"requires\": \"\", \"cli\": \"claude\", \"difficulty\": \"normal\", \"channels\": [\"website\"]}", (NR>1?",":""), $0} END{print "}"}'; echo '```'; exit
fi
if grep -q "Decision D-" <<<"$p"; then echo '```json
{"status":"done","summary":"followed owner decision"}
```'
elif grep -q "^# Task T-[0-9]*: SPLIT" <<<"$p" && ! grep -q "Results from delegated subtasks" <<<"$p"; then
  printf '\n\n## Owner follow-up\n> and a third part\n' >> "$HUB_DATA/tasks/active/$(grep -oE '^# Task T-[0-9]+' <<<"$p" | grep -oE 'T-[0-9]+' | head -1).md" # written while this runs
  echo '```json
{"status":"delegated","summary":"split in two","followups":[{"title":"part one"},{"title":"part two"}]}
```'
elif grep -q "^# Task T-[0-9]*: part" <<<"$p"; then echo '```json
{"status":"done","summary":"part finished"}
```'
elif grep -q "^# Task T-[0-9]*: sweep" <<<"$p"; then echo '```json
{"status":"done","summary":"no changes","channels":["docs"]}
```'
elif grep -q "^# Task T-[0-9]*: ASKSITE" <<<"$p"; then echo '```json
{"status":"needs_decision","summary":"prepared","question":"Change the site?","options":["A: yes","B: no"],"channels":["website"]}
```'
elif grep -q "^# Task T-[0-9]*: FINDS" <<<"$p"; then echo '```json
{"status":"done","summary":"found one","followups":[{"title":"part of the site"}]}
```'
elif grep -q "^# Task T-[0-9]*: BREAKS" <<<"$p"; then echo '```json
{"status":"failed","summary":"the source is gone"}
```'
elif grep -q "^# Task T-[0-9]*: LATER" <<<"$p"; then echo '```json
{"status":"waiting","summary":"not out yet","waiting_on":"the release","wait_kind":"human"}
```'
elif grep -q "^# Task T-[0-9]*: ASKME" <<<"$p"; then echo '```json
{"status":"needs_decision","summary":"prepared","question":"Ship it?","options":["A: yes","B: no"],"recommendation":"A","lessons":["owner likes options"]}
```'
else echo '```json
{"status":"done","summary":"did it","followups":[{"title":"child task"}]}
```'; fi
F
chmod +x "$W/fake-agent"
cat > config.local.toml <<F
[fleet]
primary = "pc"
# The fake Worker only syncs files. Keep CLI answers in the local feed
# instead of waiting for a server on the runner's hostname at port 8787.
[server]
url = ""
[clis.claude]
command = ["$W/fake-agent"]
[judge]
cli = "claude"
[autonomy]
batch_minutes = 0
[idle]
enabled = false
# HOME is on the temp filesystem, often a small one: no low-disk cleanup (it deletes old files in the shared temp directory)
[resources]
disk_min_gb = 0
disk_min_pct = 0
disk_hard_min_gb = 0
F
# judge uses 'claude' binary directly → shim PATH
mkdir -p "$W/bin"; ln -s "$W/fake-agent" "$W/bin/claude"; export PATH="$W/bin:$PATH"
sed -i.bak 's/^\[\[routine\]\]/[[routine_disabled]]/' config.toml && rm config.toml.bak
hub add "plain task" >/dev/null
hub add "ASKME task" -a release-manager >/dev/null  # a role from before skills: accepted, ignored
hub add "windows only" -r os:windows >/dev/null
# how many tasks one tick runs depends on the host load (a busy macOS runner runs one), so tick until a condition holds
tick_until() { for _ in 1 2 3 4 5 6 7 8; do hub tick >/dev/null; eval "$1" && return; done; }
tick_until "test -f tasks/done/T-0001.md && grep -qs held: decisions/open/D-0001.md"
[ "$(uname)" != Linux ] || test -d "$W/tmp/T-0001" # its own temp folder, not /tmp
hub status
test -f tasks/done/T-0001.md || { echo "FAIL: T-0001 should be done"; exit 1; }
test -f tasks/blocked/T-0002.md && test -f decisions/open/D-0001.md
grep -q held: decisions/open/D-0001.md
ls tasks/*/T-0004.md >/dev/null  # follow-up created
grep -q parked tasks/inbox/T-0003.md
hub decide D-0001 "A"
grep -q '"text":"D-0001 A"' "$W"/feed/*.jsonl
tick_until "test -f tasks/done/T-0002.md"
test -f tasks/done/T-0002.md && test -f decisions/closed/D-0001.md
grep -q "owner likes options" memory/experience/general.md
test "$(bun -e "import {Database} from 'bun:sqlite'; console.log(new Database('$W/worker.sqlite').query('SELECT COUNT(DISTINCT ts) AS n FROM history').get().n)")" -gt 5
# onboarding: self-generated (routine) work waits for approval; owner-derived follow-ups do not
# Earlier tasks can leave a follow-up approval batch open. Close it before creating
# the routine: a newly proposed task cannot join a recently notified batch.
for proposal in decisions/open/P-*.md; do
  test -f "$proposal" || continue
  hub decide "$(basename "$proposal" .md)" none
done
ls tasks/done/T-0004.md >/dev/null   # follow-up of an owner task ran without approval
# the coach does not wait: it starts by itself, asks once, and comes with nothing new while that card is open
printf '\n[[routine]]\nname = "workflow-coach"\ndesc = "ASKME"\nevery = "1m"\nprompt = "x"\n' >> config.toml
coach() { grep -l '^source: routine:workflow-coach$' tasks/*/*.md; }
tick_until "coach | grep -q ^tasks/blocked/"
sed -i.bak '/"workflow-coach"/s/20[0-9][0-9]-/2000-/' logs/routine-state.json && rm logs/routine-state.json.bak
hub tick >/dev/null
grep -q '"workflow-coach": "2000-' logs/routine-state.json && exit 1 # it was due again
test "$(coach | wc -l)" -eq 1
sed -i.bak 's/^name = "workflow-coach"$/&\nenabled = false/' config.toml && rm config.toml.bak
RT=$(bun -e "import {newTask,setApprovalGate} from '$SRC/src/core.ts'; import {needsApproval} from '$SRC/src/autonomy.ts'; import {loadConfig} from '$SRC/src/core.ts'; setApprovalGate(s=>needsApproval(loadConfig(),s)); console.log(newTask('routine job','x',{source:'routine:pr-review'}))")
test -f tasks/proposed/$RT.md
hub tick >/dev/null
P=$(ls decisions/open | grep '^P-' | head -1 | sed 's/.md//'); test -n "$P"
hub decide "$P" all
grep -q "\"text\":\"$P all\"" "$W"/feed/*.jsonl
test -f tasks/inbox/$RT.md
tick_until "test -f tasks/done/$RT.md"
test -f tasks/done/$RT.md
# owner request → delegate → children run without approval → parent consolidates
SPL=$(hub add "SPLIT big job" | tail -1)
tick_until "grep -qs 'Results from delegated subtasks' tasks/done/$SPL.md"
grep -q "Results from delegated subtasks" tasks/done/$SPL.md
grep -q "and a third part" tasks/done/$SPL.md
! grep -l "parent: $SPL" tasks/proposed/*.md 2>/dev/null
# a result at the follow-up depth limit: its followup is not created, and the journal and the task file say so
DT=$(bun -e "import {newTask} from '$SRC/src/core.ts'; console.log(newTask('plain at the limit','x',{extra:{depth:'4'}}))")
tick_until "test -f tasks/done/$DT.md"
grep -q "⚠ $DT.*followups.*child task" journal/*.md
grep -q "Followups not created" tasks/done/$DT.md
grep -qs "source: followup:$DT" tasks/*/*.md && { echo "FAIL: a followup was created past the depth limit"; exit 1; }
# projects: the planner's guess (website) files what nobody filed, never an automation's run, which goes where its result says
bun -e "import {createChannel} from '$SRC/src/channels.ts'; createChannel('Website', 'the site'); createChannel('Docs', 'the docs')"
OT=$(hub add "plain work" | tail -1)
SW=$(bun -e "import {newTask} from '$SRC/src/core.ts'; console.log(newTask('sweep','x',{source:'approved:routine:sweep'}))")
sed -i.bak 's/^source: .*/source: routine:sweep/' tasks/inbox/$SW.md && rm tasks/inbox/$SW.md.bak
AT=$(hub add "ASKME in a project" | tail -1)
tick_until "test -f tasks/done/$OT.md && test -f tasks/done/$SW.md && test -f tasks/blocked/$AT.md"
grep -qx "channels: website" tasks/done/$OT.md
grep -qx "channels: docs" tasks/done/$SW.md
grep -q "\"ref\":\"$SW\"" "$W"/feed/*.jsonl && { echo "FAIL: a run that changed nothing was reported"; exit 1; }
# the owner asks about that run: the answer comes back, also when it is that nothing changed
bun -e "import {P,_commitPush,_pull,readDoc,writeDoc} from '$SRC/src/core.ts'; await _pull(); import {renameSync} from 'node:fs'; const t=P('tasks','done','$SW.md'), {meta,body}=readDoc(t); writeDoc(t,{...meta,finished:undefined},body+'\n\n## Owner follow-up\n> anything new?\n'); renameSync(t,P('tasks','inbox','$SW.md')); await _commitPush('asked')"
tick_until "test -f tasks/done/$SW.md"
grep "\"ref\":\"$SW\"" "$W"/feed/*.jsonl | grep -q '"kind":"notice"'
# a card answered inside a project: the receipt is said there
AD=$(sed -n 's/^decision: //p' tasks/blocked/$AT.md)
bun -e "import {handleOwnerMessage} from '$SRC/src/server.ts'; await handleOwnerMessage('$AD A', undefined, false, {channel:'website'})"
tick_until "test -f decisions/closed/$AD.md"
grep "$AD" "$W"/feed/*.jsonl | grep -q '"channel":"website"'
# the owner is stricter with the site: what the planner files there waits for them, and a card of a run that names it is theirs
sed -i.bak 's/^batch_minutes = 0$/&\nlevel = "assisted"/' config.local.toml && rm config.local.toml.bak
printf '[autonomy.areas]\nwebsite = "onboarding"\n' >> config.local.toml
add() { bun -e "import {newTask} from '$SRC/src/core.ts'; const [t,b,o]=process.argv.slice(1); console.log(newTask(t,b,JSON.parse(o)))" "$@"; }
FT=$(add FINDS x '{"source":"routine:finder"}')
AS=$(add ASKSITE x '{"source":"routine:asker"}')
tick_until "test -f tasks/blocked/$AS.md && grep -qs 'source: followup:$FT' tasks/proposed/*.md"
grep -qx "channels: website" $(grep -l "source: followup:$FT" tasks/proposed/*.md)
grep -qx "channels: website" decisions/open/$(sed -n 's/^decision: //p' tasks/blocked/$AS.md).md
# when the planner leaves it out, a follow-up still gets the project it came from
touch "$W/noplan"; sed -i.bak 's/^primary = "pc"$/&\nplan_wait_minutes = 0/' config.local.toml && rm config.local.toml.bak
UT=$(add "part three" x '{"source":"followup:T-0001","gate":"docs"}')
# the owner asked about an automation's work: they hear that it failed for good, and that it still waits, though nothing is new
ASKED=$'x\n\n## Owner follow-up\n> any news?\n'
BT=$(add BREAKS "$ASKED" '{"source":"routine:breaker","extra":{"attempt":"2"}}')
LT=$(add LATER "$ASKED" '{"source":"routine:later","extra":{"wait_note":"not out yet"}}')
told() { grep "\"ref\":\"$1\"" "$W"/feed/*.jsonl | grep -q '"kind":"notice"'; }
tick_until "test -f tasks/done/$UT.md && test -f tasks/failed/$BT.md && test -f tasks/waiting/$LT.md"
grep -qx "channels: docs" tasks/done/$UT.md
told $BT; told $LT
rm "$W/noplan"
# a second host joins and mirrors the same data
NOOB_HOME="$W/w2" HUB_DATA="$W/w2/data" HUB_HOST=w2 bun "$SRC/src/cli.ts" init --worker http://unused --token x >/dev/null
cmp tasks/done/T-0001.md "$W/w2/data/tasks/done/T-0001.md"
test ! -e "$W/w2/data/config.local.toml.pc" && ! grep -q fake-agent "$W/w2/data/config.local.toml"
echo "E2E OK"; cat journal/*.md
