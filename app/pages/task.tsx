// One task. Phones separate live progress, talk and log. In a window they share the last column.
import { cleanup, Clipboard, computed, effect, type JSX, keyboardFrame, lifecycle, List, type ListRef, reduceMotion, Scroll, signal, untracked, View } from "nsh";
import { Menu } from "nsh/base";
import { Composer, composerNow } from "../composer";
import type { Desk } from "../desk";
import { activityLine, automationOf, cliName, dayLabel, isQueued, needsWords, type Row as TalkRow, rows, type TaskInfo } from "../hub";
import { L } from "../i18n";
import { Message, OwnerBubble, under } from "../message";
import { ago, clock, since, stateText } from "../parts";
import { releaseKeyboard } from "../reader";
import {
  BarButton, Big, Button, Card, Code, colors, dense, Frame, Group, GroupHead, H, Icon, Live, menuBox, menuEnter, MenuPanel, MenuRow,
  MenuSep, Panel, Ring, Row, Screen, Segmented, showAlert, size, T, tints, V,
} from "../ui";
import type { Machine } from "./machines";
import { Plan, TaskLog, Track } from "./task-log";
import { type TaskModel, taskModel } from "./task-model";
import { Details, host, Next, Products, Proof, Questions, runner, SkillsUsed, Updates } from "./task-result";

type Tab = "progress" | "talk" | "log";
const label = (state?: string) => state === "failed" ? L("Went wrong", "出了问题") : state === "done" ? L("Done", "已完成") : stateText(state) || L("Task", "任务");
const joined = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");
const cancelLabel = () => L("Cancel task", "取消任务");
const retryLabel = () => L("Try again", "再试一次");
const otherLabel = () => L("Try another runner", "换个运行器再试");
const awayLabel = () => L("Put away", "收起来");
const talkLabel = () => L("Conversation", "对话");
const logLabel = () => L("Activity log", "运行记录");

export async function confirmEndTask(id: string, done: boolean, running: boolean): Promise<boolean> {
  const r = await showAlert({
    title: done ? L(`Mark ${id} as done?`, `把 ${id} 标记为完成？`) : L(`Cancel ${id}?`, `取消 ${id}？`),
    description: done ? running ? L("Noob will stop and mark the task done.", "Noob 会马上停下，任务记为完成。") : L("The task will be marked done and won’t run again.", "任务记为完成，不再执行。")
      : running ? L("Noob will stop. Findings and changes already made will stay.", "Noob 会马上停下。已经查到的和做过的改动都会保留。") : L("This task won’t run again.", "这个任务不会再执行。"),
    actions: [
      { id: "keep", label: done ? L("Back", "返回") : L("Keep", "不取消"), role: "cancel" },
      { id: "end", label: done ? L("Mark as done", "标记完成") : cancelLabel() },
    ],
  });
  return r.action === "end";
}

function controls(m: TaskModel) {
  const frame = Frame();
  const tab = signal<Tab>("progress"), writing = signal(false), choose = signal(false), details = signal(false);
  const log = signal(false), sent = signal("");
  const failed = () => m.state() === "failed";
  const canEnd = () => m.active() || failed() || isQueued(m.state()) || m.state() === "blocked" || m.state() === "proposed";
  const hasLog = () => !!(m.steps() || m.task()?.log_more);
  const phoneRun = () => !m.d.wide() && m.active();
  // One no machine has would leave the task in the queue for good. A server that does not name them gets the choice of all.
  const alternatives = () => {
    const all = ["claude", "codex", "agy"], there = new Set(((m.d.hub.status()?.hosts ?? []) as Machine[]).flatMap((h) => h.worker_disabled ? [] : h.clis ?? []));
    return all.filter((c) => c !== runner(m) && (there.has(c) || !all.some((x) => there.has(x))));
  };
  const other = () => failed() && !m.noRetry() && !!alternatives().length;
  effect(() => {
    if (!frame.top()) details.set(false);
    if (!frame.top() || !failed()) choose.set(false);
    if (!failed()) writing.set(false);
    if (!m.active() || tab() === "log" && !hasLog()) tab.set("progress");
  });
  const write = (line = "") => {
    if (line) m.d.boxes.of(m.box).text.update((s) => under(s, line));
    if (phoneRun()) tab.set("talk");
    writing.set(true);
    composerNow()?.focus();
  };
  const onSent = (id: string) => {
    if (phoneRun()) tab.set("talk");
    sent.set(id);
  };
  async function end(done = false) {
    if (m.busy() || !canEnd()) return;
    // A machine may have started it while the question was open: the owner's word still holds.
    if (await confirmEndTask(m.id, done, m.active()) && canEnd()) await m.act("cancel", done ? { done: true } : {});
  }
  async function retry(cli?: string) {
    choose.set(false);
    if (failed() && !m.noRetry()) await m.act("retry", cli ? { cli } : {});
  }
  const restore = () => void m.act("restore");
  return { m, tab, writing, choose, details, log, sent, failed, canEnd, hasLog, phoneRun, alternatives, other, write, onSent, end, retry, restore };
}
type Controls = ReturnType<typeof controls>;

export function TaskPage(props: { desk: Desk; id: string }) {
  const m = taskModel(props.desk, props.id), c = controls(m), d = m.d;
  const title = () => m.task()?.title || m.id;
  const sub = () => d.wide() ? joined(m.id, m.active() && m.task()?.started ? L(`Running for ${since(m.task()?.started)}`, `已运行 ${since(m.task()?.started)}`) : ago(m.task()?.updated)) : joined(m.id, host(m), cliName(runner(m)));
  return (
    <View style={{ flex: 1 }}>
      <Screen head="small" testID="task-page" title={d.wide() ? label(m.state()) : title()} sub={sub()} actions={<If when={m.task()}><Actions c={c} /></If>}
        foot={<If when={m.task()}><Foot c={c} /></If>}
        fill={(u) => (
          <View style={{ flex: 1, minHeight: 0, paddingTop: u.top }} onTouchStartCapture={releaseKeyboard}>
            <If when={m.error()}><H gap={10} style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
              <T t="subh" c={colors.warn} style={{ flex: 1 }}>{m.error()}</T>
              <Button label={L("Reload", "重新读取")} onPress={() => void m.read()} />
            </H></If>
            <If when={m.task()} else={<If when={!m.error()}><T c={colors.muted} style={{ padding: 24 }}>{L("Loading…", "读取中…")}</T></If>}>
              <Body c={c} bottom={u.bottom + (d.wide() ? 0 : keyboardFrame().height)} />
            </If>
          </View>
        )} />
      <Panel testID="task-runners" open={c.choose() && c.failed()} title={otherLabel()} onClose={() => c.choose.set(false)}>
        <Group><Each of={c.alternatives()}>{(cli) =>
          <Row testID={`retry-${cli()}`} icon="refresh" title={L(`Try with ${cliName(cli())}`, `换 ${cliName(cli())} 再试一次`)} disabled={m.busy()} onPress={() => void c.retry(cli())} />
        }</Each></Group>
      </Panel>
      <Panel testID="task-info" open={c.details()} title={m.id} onClose={() => c.details.set(false)}>
        <T t="title2" select>{title()}</T>
        <If when={m.task()}><Details m={m} /></If>
      </Panel>
    </View>
  );
}

function Actions(props: { c: Controls }) {
  const c = props.c, m = c.m;
  const menu = signal(false);
  const stop = () => m.d.wide() && c.canEnd() && !c.failed();
  const copy = () => void Clipboard.writeText(m.id).then(() => m.d.settings.toast.show(L("Task ID copied", "已复制任务编号")), () => m.d.settings.toast.show(L("Couldn’t copy", "复制失败")));
  return <>
    <If when={stop()}><BarButton testID="cancel-task" text={cancelLabel()} label={cancelLabel()} icon="stop" disabled={m.busy()} onPress={() => void c.end()} /></If>
    <Menu open={menu()} onOpenChange={(e) => menu.set(e.open)} align="end" margin={8} popupStyle={menuBox()} popupStartingStyle={menuEnter()} trigger={<View><BarButton testID="task-more" icon="more" label={L("More", "更多")} selected={menu()} onPress={() => menu.set(true)} /></View>}>
      <MenuPanel>
        <MenuRow icon="copy" testID="copy-task" label={L("Copy task ID", "复制任务编号")} onSelect={copy} />
        <MenuRow icon="layers" label={L("Task details", "任务详情")} onSelect={() => c.details.set(true)} />
        <If when={c.other()}><MenuRow icon="refresh" label={otherLabel()} disabled={m.busy()} onSelect={() => c.choose.set(true)} /></If>
        <If when={c.canEnd()}>
          <MenuSep />
          <MenuRow testID="finish-task" icon="check" label={L("Mark as done", "标记完成")} disabled={m.busy()} onSelect={() => void c.end(true)} />
          <If when={!stop()}><MenuRow testID="cancel-task" icon="stop" label={cancelLabel()} disabled={m.busy()} onSelect={() => void c.end()} /></If>
        </If>
      </MenuPanel>
    </Menu>
    <If when={m.d.wide()}><BarButton icon="compose" label={L("Hand over a job", "交代一件事")} onPress={() => m.d.ask()} /></If>
  </>;
}

function Foot(props: { c: Controls }) {
  const c = props.c, m = c.m;
  const actions = () => c.failed() && !m.d.wide() && !c.writing() && !m.noRetry();
  const hint = () => c.failed() ? L("Tell Noob what to try…", "说说接下来怎么做…") : m.state() === "done" ? L("Keep talking to reopen this task…", "继续说，这件事会重新开始…")
    : c.phoneRun() ? L("Add a note…", "补充一句…") : L(`Continue in ${m.id}…`, `在 ${m.id} 里继续说…`);
  return (
    <V gap={8}>
      <If when={m.note() || m.busy()}><T t="subh" c={m.note() ? colors.warn : colors.muted}>{m.note() || (m.away() ? L("The primary is offline. This happens when it is back.", "主控机离线，等它回来就会执行。") : L("Waiting for the machine…", "等机器回应…"))}</T></If>
      <If when={actions()} else={
        <If when={!(c.phoneRun() && c.tab() === "log")}>
          <If when={c.failed() && !m.d.wide() && !m.noRetry()}><Button label={L("Back to options", "先不说了")} onPress={() => c.writing.set(false)} /></If>
          <If when={m.state() === "cancelled" && !m.noRestore()}>
            <Button testID="restore-task" icon="refresh" label={L("Restore task", "恢复任务")} disabled={m.busy()} onPress={c.restore} />
          </If>
          <Composer desk={m.d} box={m.box} about={m.id} commands autoFocus={c.writing() && c.failed() && !m.d.wide()} placeholder={hint()} onSent={c.onSent} />
        </If>
      }>
        <Button size="lg" variant="primary" testID="retry-task" label={retryLabel()} onPress={() => void c.retry()} disabled={m.busy()} />
        <H gap={10}>
          <Button grow testID="write-task" label={L("Give instructions", "交代别的做法")} onPress={() => c.write()} />
          <Button grow testID="away-task" label={awayLabel()} onPress={() => void c.end()} disabled={m.busy()} />
        </H>
      </If>
    </V>
  );
}

function Body(props: { c: Controls; bottom: number }) {
  const c = props.c, m = c.m;
  const page = () => c.phoneRun() ? c.tab() : "all";
  return <>
    <If when={c.phoneRun()}>
      <View style={{ paddingHorizontal: 16, paddingVertical: 4 }}><Segmented<Tab> fill value={c.tab()} label={L("Task view", "查看任务")} onChange={(v) => c.tab.set(v)} options={[
        { value: "progress", label: L("Progress", "进度"), testID: "task-progress" },
        { value: "talk", label: L("Talk", "对话"), testID: "task-talk" },
        ...c.hasLog() ? [{ value: "log" as const, label: L("Log", "记录"), testID: "task-activity-toggle" }] : [],
      ]} /></View>
    </If>
    <Each of={[page()]}>{(view) => view() === "all" || view() === "talk" ? <Transcript c={c} bottom={props.bottom} alone={view() === "talk"} /> :
      <Scroll style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
        <V gap={22} style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: props.bottom + 18 }}>
          <If when={view() === "log"} else={<Summary c={c} />}><TaskLog m={m} /></If>
        </V>
      </Scroll>
    }</Each>
  </>;
}

const duration = (t: TaskInfo) => {
  const end = t.finished || (t.state === "failed" ? t.runs?.at(-1)?.ts : undefined);
  return end && t.started && Date.parse(end) >= Date.parse(t.started) ? since(t.started, end) : "";
};
function Elapsed(props: { started: string }) {
  const frame = Frame(), now = signal(Date.now());
  effect(() => {
    if (!frame.top() || lifecycle() !== "active") return;
    const timer = setInterval(() => now.set(Date.now()), 1000);
    cleanup(() => clearInterval(timer));
  });
  const s = () => Math.max(0, Math.floor((now() - Date.parse(props.started)) / 1000));
  return <T t="title3" num>{`${Math.floor(s() / 60)}:${String(s() % 60).padStart(2, "0")}`}</T>;
}

function Running(props: { c: Controls }) {
  const c = props.c, m = c.m, t = () => m.task()!, a = () => t().activity;
  const pos = () => m.plan().findIndex((p) => p.state === "active") + 1;
  const meta = () => joined(ago(a()?.at), a()?.steps ? L(`Step ${a()!.steps}`, `第 ${a()!.steps} 步`) : "");
  const what = () => a()?.command || a()?.step || m.plan()[pos() - 1]?.text || label("active");
  const line = () => activityLine(a());
  const more = signal(false);
  const hero = () => (
    <V gap={14} style={m.d.wide() ? { padding: 20 } : undefined}>
      <H gap={8}>
        <If when={!m.d.wide()}><Ring size={17} /></If>
        <T t="subh" c={colors.muted} w={600} style={{ flex: 1 }}>{m.d.wide() ? L("Now", "现在") : pos() ? L(`Working on step ${pos()}`, `正在做第 ${pos()} 步`) : label("active")}</T>
        <If when={!m.d.wide() && t().started} else={<T t="subh" num c={colors.muted}>{meta()}</T>}><Elapsed started={t().started!} /></If>
      </H>
      <V gap={4}>
        <H gap={14}>
          <If when={m.d.wide()}><Ring size={24} /></If>
          <Live testID="task-activity" mono={!!a()?.command} t={what().length > 18 ? "title2" : "huge"} lines={2} c={colors.text}>{what()}</Live>
        </H>
        <If when={line()?.quiet} else={<If when={a()?.command && a()?.step && a()?.command !== a()?.step}><T select c={colors.muted} t={dense() ? "subh" : "body"}>{a()!.step}</T></If>}>
          <T t="subh" c={colors.warn}>{line()?.text}</T>
        </If>
        <If when={what().length > 24 || what().includes("\n")}>
          <View style={{ alignSelf: "flex-start" }}><Button size={dense() ? "sm" : "md"} variant="ghost" label={more() ? L("Show less", "收起") : L("Show in full", "查看全文")} onPress={() => more.set(!more())} /></View>
          <If when={more()}><Code>{what()}</Code></If>
        </If>
      </V>
      <If when={m.plan().length}><Track items={m.plan()} /></If>
    </V>
  );
  return (
    <If when={m.d.wide()} else={<>{hero()}<If when={m.plan().length}><Plan m={m} /></If></>}>
      <Card>{hero()}<If when={m.plan().length}><Plan m={m} /></If><If when={c.hasLog()}><Toggle c={c} /></If></Card>
    </If>
  );
}

function Toggle(props: { c: Controls }) {
  const c = props.c;
  return <Row testID="task-activity-toggle" icon="terminal" title={logLabel()} trail={c.m.steps() ? String(c.m.steps()) : undefined} end={<Icon name={c.log() ? "chevron-up" : "chevron-down"} size={15} tint={colors.muted} />} onPress={() => c.log.set(!c.log())} />;
}

function Summary(props: { c: Controls }) {
  const c = props.c, m = c.m, t = () => m.task()!, wide = m.d.wide;
  const done = () => m.state() === "done", result = () => t().runs?.at(-1)?.summary || t().summary || "";
  const lead = () => /^([^:：\n]{1,18})(?:：|:\s+)\s*(.+)$/s.exec(result());
  const title = () => done() ? lead()?.[1] || label("done") : label(m.state());
  const stopped = () => m.plan().findIndex((x) => x.state === "active") + 1;
  const end = () => t().finished ?? t().runs?.at(-1)?.ts ?? t().updated;
  const machine = () => joined(host(m), cliName(runner(m)), m.active() && t().started ? L(`Started ${clock(t().started!)}`, `${clock(t().started!)} 开始`) : duration(t()), automationOf(t()));
  const reason = () => result() || L("No reason was recorded.", "没有留下原因。");
  const headline = () => c.failed() && result().length <= 120 && !result().includes("\n") ? result() : "";
  const why = () => wide() && headline() ? "" : reason();
  return (
    <V testID="task-head" gap={22}>
      <If when={wide()}>
        <H gap={16} style={{ alignItems: "flex-start" }}>
          <If when={c.failed()}><View style={{ padding: 10, backgroundColor: tints.warn, borderRadius: 14 }}><Icon name="warning" tint={colors.warn} size={24} /></View></If>
          <V gap={6} style={{ flex: 1 }}>
            <T t="title" header select testID="task-title">{headline() || t().title || m.id}</T>
            <T t="body" c={colors.muted} select>{joined(headline() ? t().title : undefined, machine())}</T>
          </V>
        </H>
      </If>
      <If when={m.active()}><Running c={c} /></If>
      <If when={!wide() && !m.active()}>
        <V gap={7}>
          <H gap={8}>
            <Icon name={c.failed() ? "warning" : done() ? "check" : m.state() === "cancelled" ? "close" : "clock"} tint={c.failed() ? colors.warn : colors.muted} size={19} />
            <T t="subh" w={600} c={colors.muted} style={{ flex: 1 }}>{c.failed() && stopped() ? L(`Stopped at step ${stopped()}`, `停在第 ${stopped()} 步`) : done() && end() ? L(`Finished ${clock(end()!)}`, `${clock(end()!)} 完成`) : m.id}</T>
            <T t="title3" num>{c.failed() && end() ? clock(end()!) : duration(t())}</T>
          </H>
          <T t={title().length > 16 ? "title" : "huge"} testID="task-state" header select>{title()}</T>
          <If when={c.failed() && m.plan().length}><V style={{ paddingTop: 11 }}><Track items={m.plan()} failed /></V></If>
        </V>
      </If>
      <If when={c.failed()}>
        <Card>
          <If when={why()}>
            <V gap={4} style={{ padding: 16 }}><T t="foot" w={600} c={colors.warn}>{L("Why", "为什么")}</T><T t="title3" select>{why().slice(0, 1800)}</T></V>
          </If>
          <If when={t().changes?.files === 0}>
            <If when={wide()} else={<Row icon="shield" title={L("No files changed", "没有改动文件")} />}>
              <H gap={36} style={{ padding: 18 }}>
                <Big label={L("Files changed", "改动的文件")} n="0" />
                <If when={t().pulls}><Big label={L("Pull requests", "开出的 PR")} n={String(t().pulls?.length)} /></If>
              </H>
            </If>
          </If>
          <If when={dense() && m.plan().length}><Plan m={m} /></If>
          <If when={wide() && t().skills}><SkillsUsed m={m} /></If>
          <If when={wide() && c.hasLog()}><Toggle c={c} /></If>
        </Card>
        <If when={!dense() && m.plan().length}><Plan m={m} /></If>
      </If>
      <If when={m.state() === "nohost"}>
        <Group testID="task-nohost"><Row icon="clock" title={t().needs ? L(`Waiting for ${needsWords(t().needs)}`, `等 ${needsWords(t().needs)}`) : label("nohost")} lines={0}
          sub={L("It starts automatically when a machine that can do this comes online.", "符合条件的机器上线后，任务会自动开始。")} subLines={0} /></Group>
      </If>
      <If when={m.state() === "blocked" && !m.waiting().length && !m.decisions().length}>
        <T c={colors.warn}>{L("Stopped, with no open question to answer", "停下了，但没有待回答的问题")}</T>
      </If>
      <If when={!m.active() && !c.failed() && result()}>
        <T testID="task-summary" select c={wide() ? colors.text : colors.muted}>{(!wide() && done() ? lead()?.[2] || result() : result()).slice(0, 1800)}</T>
      </If>
      <If when={done()}><Proof m={m} /></If>
      <Questions m={m} />
      <If when={t().findings?.length}>
        <Group testID="task-findings" title={m.active() ? L("Findings so far", "目前的结果") : L("Findings", "查到的结果")}>
          <Each of={t().findings ?? []}>{(x) => <Row icon="document" title={x().text.slice(0, 1000)} lines={0} trail={clock(x().at)} />}</Each>
        </Group>
      </If>
      <Products m={m} />
      <Next m={m} write={c.write} />
      <If when={c.failed() && (wide() || c.other())}>
        <Group title={L("What now?", "接下来怎么办")}>
          <If when={wide() && !m.noRetry()}><Row testID="retry-task" icon="refresh" title={retryLabel()} onPress={() => void c.retry()} disabled={m.busy()} /></If>
          <If when={c.other()}><Row testID="retry-other" icon="replace" title={otherLabel()} go disabled={m.busy()} onPress={() => c.choose.set(true)} /></If>
          <If when={wide()}><Row testID="away-task" icon="archive" title={awayLabel()} sub={L("Remove from Went wrong", "不再列在「出了问题」里")} disabled={m.busy()} onPress={() => void c.end()} /></If>
        </Group>
      </If>
      <Updates m={m} />
      <If when={(!m.active() && !c.failed() || !wide() && c.failed()) && c.hasLog()}><Group><Toggle c={c} /></Group></If>
      <If when={c.log() && c.hasLog()}><TaskLog m={m} /></If>
      <If when={!wide()}><Details m={m} /></If>
      <If when={wide() && !c.failed() && t().skills}><Group title={L("Skills used", "用到的 Skill")}><SkillsUsed m={m} /></Group></If>
    </V>
  );
}

type Item = TalkRow | { key: "head"; head: true } | { key: "talk"; talk: true } | { key: "now"; now: true };
function Transcript(props: { c: Controls; bottom: number; alone: boolean }) {
  const c = props.c, m = c.m, d = m.d;
  const items = computed(() => {
    const lines = rows(m.conversation());
    if (lines.filter((l) => "day" in l).length === 1) lines.shift();
    const out: Item[] = [];
    if (!props.alone) {
      out.push({ key: "head", head: true });
      if (lines.length) out.push({ key: "talk", talk: true });
    }
    out.push(...lines);
    if (props.alone && m.active()) out.push({ key: "now", now: true });
    return out;
  });
  let list: ListRef | undefined;
  // Short conversations sit on the box. Leave any spare room between the summary and the conversation.
  const viewport = signal(0), content = signal(0);
  const space = () => content() ? Math.max(0, Math.floor(viewport() - content())) : 0;
  const atEnd = signal(props.alone);
  const last = computed(() => m.conversation().at(-1)?.id);
  effect(() => {
    const sent = c.sent(), id = last();
    if (!id || !(untracked(atEnd) || sent === id)) return;
    const timer = setTimeout(() => list?.scrollToEnd({ animated: sent === id && !reduceMotion() }), 40);
    cleanup(() => clearTimeout(timer));
  });
  const row = (item: Item): JSX.Element => {
    if ("head" in item) return <Summary c={c} />;
    if ("talk" in item) return <View style={{ paddingTop: space() }}><GroupHead testID="task-talk-head" title={talkLabel()} /></View>;
    if ("day" in item) return <T t="foot" align="center" c={colors.muted}>{dayLabel(item.day)}</T>;
    if ("now" in item) {
      const a = () => m.task()?.activity;
      return <H gap={10}><Ring size={17} /><Live mono={!!a()?.command}>{a()?.command || a()?.step || label("active")}</Live></H>;
    }
    const e = item.event;
    const auto = e.id === `request:${m.id}` && !e.attachments?.length && automationOf(m.task()!);
    if (auto) return <Group>
      <Row testID="task-origin" icon="automation" title={auto} trail={m.task()?.created ? clock(e.ts) : undefined} go
        sub={L("Started automatically", "自动开始")} onPress={() => d.open({ name: "automation", id: auto })} />
      <T select style={{ paddingHorizontal: 16, paddingBottom: 14 }}>{e.text}</T>
    </Group>;
    if (e.from === "owner") {
      const out = () => d.sender.outbox().find((o) => o.id === e.id);
      return <V gap={4}>
        <OwnerBubble hub={d.hub} event={e} out={out()} onRetry={() => d.sender.resend(e.id)} onRecall={() => d.sender.undo(e.id)} />
        <If when={m.active() && m.task()?.activity?.heard === e.id}><T testID="task-heard" align="right" c={colors.muted} t="foot">{L("Seen by Noob", "Noob 已看到")}</T></If>
      </V>;
    }
    return <Message hub={d.hub} event={e} answered={m.settled} among={m.conversation}
      onAnswer={(ref, choice) => { if (!m.settled().has(ref)) c.onSent(d.sender.send({ text: `${ref} ${choice}`, ref, box: m.box })); }}
      onReply={(ref, note) => {
        const box = d.boxes.of(m.box);
        box.ref.set(ref === m.id ? null : ref);
        box.note.set(ref === m.id ? null : note ?? ref);
        c.write();
      }} />;
  };
  const pad = () => d.wide() ? 32 : 16;
  return (
    <List testID="task-conversation" each={items()} keyExtractor={(x) => x.key} estimatedItemSize={115} ref={(r) => { list = r; }}
      onLayout={({ bounds }) => viewport.set(bounds.size.height)}
      onContentSizeChange={({ size }) => content.set(size.height - (items()[1]?.key === "talk" ? space() : 0))}
      alignment={props.alone ? "bottom" : "top"} maintainVisibleContentPosition={props.alone ? { autoscrollToBottomThreshold: 24 } : undefined}
      onScroll={(e) => atEnd.set(e.contentSize.height - e.offset.y - e.size.height <= 24)} scrollEventThrottle={100}
      style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentStyle={{ paddingBottom: props.bottom + 18 }}>
      {(item) => <View selectable style={{ alignSelf: "center", width: "100%", maxWidth: size.column + pad() * 2, paddingHorizontal: pad(), paddingTop: "head" in item() || "talk" in item() ? d.wide() ? 24 : 16 : dense() ? 12 : 18 }}>
        <Each of={[item()]} key={(x) => x.key}>{(x) => row(x())}</Each>
      </View>}
    </List>
  );
}
