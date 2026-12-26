// 今天: what waits for the owner, what went wrong, what is under way and what came out of it, in that order. On a phone a
// page; in a window the list beside what is picked in it.
import { effect, platform, untracked, View } from "nsh";
import { BigCap } from "../big-cap";
import { amount, type Block, readBlocks } from "../blocks";
import { Composer, composerNow } from "../composer";
import type { Desk, Route, Waiting } from "../desk";
import { activityLine, automationTitle, cardText, choicesOf, cliName, dateTimeOf, dayKey, everyLabel, type HubEvent, isQueued, recommended, type TaskInfo, timeOf } from "../hub";
import { L, lang } from "../i18n";
import { askLine, optionWords, shortGitHubRefs } from "../message";
import { ago, since } from "../parts";
import { pendingCardBody } from "./skills-common";
import { headline, type Problem, problems, results } from "../today";
import { BarButton, Button, Card, colors, dense, focusRing, Group, GroupHead, H, Icon, type IconName, ListColumn, ListGroup, ListRow, Live, Ring, Row, Screen, T, V } from "../ui";

/** The first line of a card without its key and its id, which stand elsewhere. */
export const firstWords = (text: string) => askLine(text).replace(/^\u{1f511}\s*/u, "").replace(/^[DLP]-[A-Z]?\d{4,}\s*·\s*/, "");
const KIND: Record<string, IconName> = { decision: "today", menu: "noob", proposals: "noob", login: "lock" };
/** What a waiting card asks, in one line, and a second line where it says more. */
export function asks(w: Waiting): { title: string; sub: string; icon: IconName } {
  const e = w.event, items = e?.items ?? [];
  const icon = /\bPR\b|pull request/i.test(w.question ?? "") ? "merge" : KIND[e?.kind ?? w.kind ?? "decision"] ?? "today";
  if (items.length) return { icon: "noob", title: L(`Noob would like to do ${items.length === 1 ? "this" : `these ${items.length} things`}`, `Noob 想做这 ${items.length} 件事`), sub: items.map((i) => i.title).join(L(", ", "，")) };
  const text = cardText(e?.text ?? ""), lines = text.split("\n").map(askLine).filter(Boolean);
  if (e?.kind === "login") return { icon, title: firstWords(text) || w.id, sub: L("The link to sign in works for 30 minutes", "登录链接 30 分钟内有效") };
  const title = w.question || lines[0] || w.id;
  return { icon, title: shortGitHubRefs(title), sub: lines.find((l) => l !== title && !title.startsWith(l) && !/^\*?[DLP]-/.test(l)) ?? "" };
}
const model = (d: Desk) => {
  const s = d.hub.status;
  const wrong = () => problems(s());
  const queued = () => (s()?.recent ?? []).filter((t) => isQueued(t.state));
  const running = () => s()?.active ?? [];
  const done = () => results(s());
  const today = () => (s()?.recent ?? []).filter((t) => t.state === "done" && new Date(t.finished ?? t.updated ?? 0).toDateString() === new Date().toDateString()).length;
  const top = () => headline(d.waits(), wrong().length);
  const day = () => new Date().toLocaleDateString(lang() === "zh" ? "zh-CN" : "en-US", { weekday: "long" });
  const sub = () => [day(), running().length ? L(`${running().length} running`, `${running().length} 件在做`) : "", queued().length ? L(`${queued().length} in line`, `${queued().length} 件排队`) : ""].filter(Boolean).join(" · ");
  return { s, wrong, queued, running, done, today, title: () => (s() ? top() : L("Loading…", "读取中…")), sub };
};
export const skillLine = (n: number) => L(`${n} skill ${n === 1 ? "change waits" : "changes wait"} for your word`, `${n} 条 Skill 改动等你确认`);
/** The change to a skill that has waited longest, and what it says. */
export const change = (d: Desk) => {
  const s = d.skills.list()?.find((x) => x.pending);
  if (!s) return s;
  d.skills.peek(s.id, s.pending!);
  const brief = d.skills.pendingBriefs()[s.id];
  return { route: { name: "change", id: s.id, version: s.pending } as Route, sub: brief?.headline && !brief.removal ? `${s.name}${L(": ", "：")}${brief.headline}` : pendingCardBody(s, brief) };
};
export const step = (t: TaskInfo) => { const a = activityLine(t.activity); return t.activity?.command ? { text: t.activity.command, mono: true } : a ? { text: a.text, mono: false } : null; };
const warn = (p: Problem) => <Icon name="warning" size={dense() ? 18 : 23} weight={2} tint={p.tone === "danger" ? colors.danger : colors.warn} />;
const ring = () => <Ring size={dense() ? 17 : 20} />;
const mark = (name: IconName) => <Icon name={name} size={dense() ? 17 : 20} weight={2} tint={colors.muted} />;

// ---------------------------------------------------------------- a phone

export type Compare = Extract<Block, { type: "compare" }>;
/** The first thing that waits, opened up: the question large, the proof as figures, the answer under the thumb. `settled`: it has stood there long enough for a press to be meant for it. */
function First(props: { desk: Desk; w: Waiting; settled: () => boolean }) {
  const d = props.desk, a = () => asks(props.w);
  const e = () => props.w.event;
  const best = () => { const x = e(); if (!x || x.kind !== "decision") return null; const c = choicesOf(x); return c.find((k) => k === recommended(x)) ?? null; };
  const figures = () => readBlocks(e()?.blocks).blocks.find((b): b is Compare => b.type === "compare");
  const route = (): Route => ({ name: "card", id: props.w.id });
  return (
    <View testID={`first-${props.w.id}`} style={{ gap: 14, paddingTop: 18, paddingHorizontal: 16, paddingBottom: 16 }}>
      <View role="button" onPress={() => d.pick(route())} activeStyle={{ opacity: 0.8 }} focusStyle={focusRing()} style={{ gap: 12 }}>
        <T t="title2" c={colors.onYou} lines={4}>{a().title}</T>
        <If when={figures()} else={<If when={a().sub}><T t="subh" c={colors.onYou} lines={3}>{a().sub}</T></If>}>{(f) => <Figures of={f()} />}</If>
      </View>
      <H gap={10}>
        <If when={best()} else={<Button testID="first-open" size="lg" variant="onYou" grow label={L("Take a look", "看看")} onPress={() => d.pick(route())} />}>
          {(c) => <>
            <Button testID="first-yes" size="lg" variant="onYou" grow label={optionWords(e()!, c())} onPress={() => { if (props.settled() && d.card(props.w.id)?.id === e()?.id && !d.answered().has(props.w.id)) d.answer(props.w.id, c()); }} />
            <Button testID="first-open" size="lg" variant="youLine" label={L("See why", "看依据")} onPress={() => d.pick(route())} />
          </>}
        </If>
      </H>
    </View>
  );
}
/** Said beside an agent's figures wherever an answer stands under them. */
export const claim = () => L("Supplied by the agent, not verified", "由 Noob 填写，未经核对");
/** "50 / 50" as the number to show large and what follows it. */
export const figure = (v: string | number, unit?: string) => { const text = typeof v === "number" ? amount(v) : v, [, n, rest] = text.match(/^([\d.,%+-]+)\s*(.*)$/) ?? ["", text, ""]; return { n, rest: [rest, unit].filter(Boolean).join(" ") }; };
/** The first row of a comparison, its numbers large. */
function Figures(props: { of: Compare }) {
  const r = props.of.rows[0], cut = (v: string | number) => figure(v, r.unit);
  const one = (v: string | number, label: string, dim?: boolean) => (
    <H gap={7} style={{ alignItems: "baseline", flexShrink: 1 }}>
      <T w={700} num lines={1} c={colors.onYou} style={{ fontSize: 40, lineHeight: 44, letterSpacing: -1, opacity: dim ? 0.86 : 1 }}>{cut(v).n}</T>
      <T t="subh" c={colors.onYou} lines={1} style={{ flexShrink: 1 }}>{[cut(v).rest, label].filter(Boolean).join(" ")}</T>
    </H>
  );
  return (
    <V gap={4}>
      <H style={{ alignItems: "baseline", flexWrap: "wrap", columnGap: 24, rowGap: 4 }}>{one(r.from, props.of.from, true)}{one(r.to, props.of.to)}</H>
      <T t="subh" c={colors.onYou}>{[props.of.title, r.label].filter(Boolean).join(" · ")}</T>
      <T t="foot" c={colors.onYou}>{claim()}</T>
    </V>
  );
}

export function WaitingGroup(props: { desk: Desk; more?: boolean }) {
  const d = props.desk;
  const skills = () => props.more && d.skills.list() ? d.skills.list()!.filter((x) => x.pending).length : d.skills.pending();
  const count = () => d.waiting().length + skills();
  const first = () => d.waiting()[0]?.event?.kind === "decision" ? d.waiting()[0] : null;
  const rest = () => d.waiting().slice(first() ? 1 : 0);
  // The next card takes the place of the one just answered: the second press of a double tap is not meant for it.
  let at = 0, shown: string | undefined;
  effect(() => { const id = first()?.id; if (shown !== undefined && id !== shown) at = Date.now(); shown = id; });
  return (
    <If when={count()}>
      <Group you testID={props.more ? "still-waiting" : "needs-you"} title={props.more ? L(`${count()} still waiting for you`, `还有 ${count()} 件等你`) : undefined}>
        <If when={first()}>{(w) => <Each of={[w()]} key={(x) => x.event!.id}>{(x) => <First desk={d} w={x()} settled={() => Date.now() - at > 500} />}</Each>}</If>
        <Each of={rest()} key={(w) => w.id}>
          {(w) => <Row you testID={`waits-${w().id}`} icon={asks(w()).icon} title={asks(w()).title} w={600} sub={asks(w()).sub} minHeight={64} onPress={() => d.pick({ name: "card", id: w().id })} />}
        </Each>
        <If when={skills()}><Row you testID="skill-changes" icon="skill" title={skillLine(skills())} w={600} sub={change(d)?.sub} minHeight={64} onPress={() => d.pick(change(d)?.route ?? { name: "skills" })} /></If>
      </Group>
    </If>
  );
}

export function TodayPage(props: { desk: Desk }) {
  const d = props.desk, m = model(d);
  effect(() => { if (d.skills.pending()) d.skills.open(); });
  const queued = () => <Each of={m.queued()} key={(t) => t.id}>{(t) => <Row testID={`queued-${t().id}`} lead={mark("clock")} title={t().title} trail={L("in line", "排队")} go onPress={() => d.pick({ name: "task", id: t().id })} />}</Each>;
  return (
    <Screen testID="today" root head="huge" title={L("Today", "今天")} heading={m.title()} sub={m.sub()} actions={<><BarButton testID="search" icon="search" label={L("Search", "搜索")} onPress={d.search} /><If when={platform.os === "web"}><BarButton testID="settings" icon="settings" label={L("Settings", "设置")} onPress={() => d.openSettings()} /></If></>}>
      <WaitingGroup desk={d} />
      <If when={m.wrong().length}>
        <Group title={L("Went wrong", "出了问题")} testID="problems">
          <Each of={m.wrong()} key={(p) => p.id}>{(p) => <Row testID={`problem-${p().id}`} lead={warn(p())} title={p().title} sub={p().detail} go={!!p().route} onPress={p().route && (() => d.pick(p().route!))} />}</Each>
        </Group>
      </If>
      <If when={!d.waits() && m.running().length} else={<If when={m.running().length || m.queued().length}>
        <Group title={L("Under way", "进行中")} testID="under-way">
          <Each of={m.running()} key={(t) => t.id}>
            {(t) => <Row testID={`running-${t().id}`} lead={ring()} title={t().title} sub={step(t()) ? <Live mono={step(t())!.mono}>{step(t())!.text}</Live> : t().host} trail={since(t().started)} go onPress={() => d.pick({ name: "task", id: t().id })} />}
          </Each>
          {queued()}
        </Group>
      </If>}>
        <V gap={10} testID="under-way">
          <GroupHead title={L("Under way", "进行中")} />
          <If when={!m.wrong().length}><View style={{ position: "absolute", right: 20, top: -34 }}><BigCap size={78} paper /></View></If>
          <Running d={d} tasks={m.running()} />
          <If when={m.queued().length}><Group>
            {queued()}
          </Group></If>
        </V>
      </If>
      <If when={m.s()}>
        <Group title={L("Done", "已完成")} trailing={m.today() ? L(`${m.today()} today`, `今天 ${m.today()}`) : undefined} testID="results">
          <Each of={m.done().slice(0, 3)} key={(t) => t.id}>{(t) => <Row testID={`done-${t().id}`} lead={mark("check")} title={t().title} sub={!d.waits() ? t().summary || t().runs?.at(-1)?.summary : undefined} trail={ago(t().updated)} go onPress={() => d.pick({ name: "task", id: t().id })} />}</Each>
          <Row testID="open-tasks" icon="layers" title={L("All tasks", "全部任务")} go onPress={() => d.open({ name: "tasks" })} />
          <Row testID="open-reports" icon="document" title={L("Reports", "报告")} go onPress={() => d.open({ name: "reports" })} />
        </Group>
      </If>
    </Screen>
  );
}

// ---------------------------------------------------------------- a window's middle column

export function TodayList(props: { desk: Desk }) {
  const d = props.desk, m = model(d);
  effect(() => { if (d.skills.pending()) d.skills.open(); });
  const row = (r: Route) => ({ selected: d.selected(r), onPress: () => d.pick(r) });
  return (
    <ListColumn testID="today-list" title={L("Today", "今天")} big={m.title()} sub={m.sub()} bar={<BarButton testID="search" icon="search" label={L("Search", "搜索")} shortcut="⌘K" onPress={d.search} />}>
      <If when={d.waits()}>
        <ListGroup you testID="needs-you">
          <Each of={d.waiting()} key={(w) => w.id}>{(w) => <ListRow you testID={`waits-${w().id}`} icon={asks(w()).icon} title={asks(w()).title} sub={asks(w()).sub} {...row({ name: "card", id: w().id })} />}</Each>
          <If when={d.skills.pending()}><ListRow you testID="skill-changes" icon="skill" title={skillLine(d.skills.pending())} sub={change(d)?.sub} {...row(change(d)?.route ?? { name: "skills" })} /></If>
        </ListGroup>
      </If>
      <If when={m.wrong().length}>
        <ListGroup title={L("Went wrong", "出了问题")} testID="problems">
          <Each of={m.wrong()} key={(p) => p.id}>{(p) => <ListRow testID={`problem-${p().id}`} lead={warn(p())} title={p().title} sub={p().detail} {...(p().route ? row(p().route!) : {})} />}</Each>
        </ListGroup>
      </If>
      <If when={m.running().length || m.queued().length}>
        <ListGroup title={L("Under way", "进行中")} testID="under-way">
          <Each of={m.running()} key={(t) => t.id}>{(t) => <ListRow testID={`running-${t().id}`} lead={ring()} title={t().title} sub={step(t()) ? <Live mono={step(t())!.mono}>{step(t())!.text}</Live> : t().host} trail={since(t().started)} {...row({ name: "task", id: t().id })} />}</Each>
          <Each of={m.queued()} key={(t) => t.id}>{(t) => <ListRow testID={`queued-${t().id}`} lead={mark("clock")} title={t().title} trail={L("in line", "排队")} {...row({ name: "task", id: t().id })} />}</Each>
        </ListGroup>
      </If>
      <If when={m.s()}>
        <ListGroup title={L("Done", "已完成")} trailing={m.today() ? L(`${m.today()} today`, `今天 ${m.today()}`) : undefined} testID="results">
          <Each of={m.done()} key={(t) => t.id}>{(t) => <ListRow testID={`done-${t().id}`} lead={mark("check")} title={t().title} trail={ago(t().updated)} {...row({ name: "task", id: t().id })} />}</Each>
          <ListRow testID="open-tasks" icon="layers" title={L("All tasks", "全部任务")} w={400} {...row({ name: "tasks" })} />
          <ListRow testID="open-reports" icon="document" title={L("Reports", "报告")} w={400} {...row({ name: "reports" })} />
        </ListGroup>
      </If>
    </ListColumn>
  );
}
/** An empty last column is a summary where the owner can hand over work. */
export const firstToday = (d: Desk): Route | null => {
  // The feed can arrive first and still contain questions the primary has withdrawn.
  if (!d.hub.status()) return null;
  const w = d.waiting()[0];
  if (w) return { name: "card", id: w.id };
  return d.skills.pending() ? change(d)?.route ?? null : null;
};

/** Later leaves the question open and goes on to the one after it, from the last to the first. After an answer a window takes the first waiting item. */
export function nextToday(d: Desk, except: string) {
  if (!d.wide() || !d.selected(d.top())) return d.back();
  const all = [...d.waiting().map((w) => ({ name: "card", id: w.id }) as const), ...(d.skills.list() ?? []).filter((s) => s.pending).map((s) => ({ name: "change", id: s.id, version: s.pending }) as const)];
  const next = all[(all.findIndex((x) => x.id === except) + 1) % all.length];
  if (next && next.id !== except) d.pick(next);
  else d.back();
}

function Running(props: { d: Desk; tasks: TaskInfo[] }) {
  const d = props.d;
  return (
    <H gap={10} style={{ flexWrap: "wrap", alignItems: "stretch" }}>
      <Each of={props.tasks} key={(x) => x.id}>{(t) => {
        const live = () => step(t());
        const time = () => since(t().started).split(" ");
        const host = () => [t().host, t().cli && cliName(t().cli!)].filter(Boolean).join(" · ");
        return (
          <View testID={`${d.wide() ? "tile" : "running"}-${t().id}`} role="button" accessibilityLabel={[t().title, host(), since(t().started), live()?.text].filter(Boolean).join(" · ")}
            onPress={() => d.pick({ name: "task", id: t().id })} hoverStyle={{ opacity: 0.86 }} activeStyle={{ opacity: 0.7 }} focusStyle={focusRing()}
            style={{ flexGrow: 1, flexBasis: "46%", minWidth: 0 }}>
            <Card>
              <V gap={dense() ? 12 : 8} style={{ padding: 16 }}>
                <H gap={8}>{ring()}
                  <If when={d.wide()} else={<T t="foot" c={colors.muted} align="right" lines={1} style={{ flex: 1 }}>{t().host}</T>}>
                    <T t="row" w={600} lines={1} style={{ flex: 1 }}>{t().title}</T>
                    <T t="subh" c={colors.muted} num>{since(t().started)}</T>
                  </If>
                </H>
                <If when={!d.wide()}>
                  <If when={t().started}><H gap={5} style={{ alignItems: "baseline" }}>
                    <T t={/^\d+$/.test(time()[0]) ? "huge" : "title2"} num>{time()[0]}</T>
                    <T t="subh" c={colors.muted}>{time().slice(1).join(" ")}</T>
                  </H></If>
                  <T t="head" lines={1}>{t().title}</T>
                </If>
                <If when={live()}>{(a) => <Live mono={a().mono} t={dense() ? "title3" : "subh"}>{a().text}</Live>}</If>
                <If when={d.wide()}><T t="subh" c={colors.muted} lines={1}>{host()}</T></If>
              </V>
            </Card>
          </View>
        );
      }}</Each>
    </H>
  );
}

export function TodaySummary(props: { desk: Desk }) {
  const d = props.desk;
  return <If when={d.top().name === "today" && d.hub.status()}><Summary d={d} /></If>;
}

function Summary(props: { d: Desk }) {
  const d = props.d, m = model(d), box = "today";
  effect(() => { if (!untracked(d.settings.view)) d.settings.load(); });
  const running = () => m.running().length;
  const online = () => (m.s()?.hosts ?? []).filter((h) => !h.primary || m.s()?.hub?.online !== false).length;
  const next = () => m.s()?.hub?.online === false ? [] : (d.settings.view()?.effective.routines ?? []).filter((x) => x.enabled && x.task !== false && x.next && Date.parse(x.next) > Date.now())
    .sort((a, b) => Date.parse(a.next!) - Date.parse(b.next!)).slice(0, 3);
  const when = (iso: string) => {
    const minutes = Math.ceil((Date.parse(iso) - Date.now()) / 60_000);
    if (minutes < 60) return L(`In ${minutes} min`, `${minutes} 分钟后`);
    if (dayKey(iso) === dayKey(new Date().toISOString())) return L(`Today ${timeOf(iso)}`, `今天 ${timeOf(iso)}`);
    if (dayKey(iso) === dayKey(new Date(Date.now() + 86400000).toISOString())) return L(`Tomorrow ${timeOf(iso)}`, `明天 ${timeOf(iso)}`);
    return dateTimeOf(iso);
  };
  const jobs = () => [L("Review open pull requests", "审查一遍待处理的 PR"), L("Summarize this week’s issues", "汇总本周 issue"), L("Can we speed up the homepage?", "首页还能再快一点吗")];
  const fill = (line: string) => { d.boxes.of(box).text.update((s) => s ? `${s}\n${line}` : line); composerNow()?.focus(); };
  return (
    <Screen testID="today-summary" head="small" title={running() ? L("Work under way", "工作正在进行") : L("Today", "今天")} sub={L(`${online()} ${online() === 1 ? "machine" : "machines"} online`, `${online()} 台机器在线`)}>
      <V gap={14} style={{ paddingTop: 10 }}>
        <V gap={6}>
          <T t="large" header>{L(`${m.today()} finished today`, `今天做完了 ${m.today()} 件`)}</T>
          <T c={colors.muted}>{[running() && L(`${running()} running`, `${running()} 件在做`), next()[0] && L(`Next automation · ${when(next()[0].next!)}`, `下一次自动运行：${when(next()[0].next!)}`)].filter(Boolean).join(" · ")}</T>
        </V>
        <Composer desk={d} box={box} commands placeholder={L("Hand over a job, like reviewing open pull requests", "交代一件事，例如：审查一遍待处理的 PR")}
          send={(text, files) => d.sender.send({ text, files, box })} />
        <H gap={8} style={{ flexWrap: "wrap" }}>
          <Each of={jobs()}>{(line) => <Button testID="suggest-job" label={line()} size={dense() ? "sm" : "md"} onPress={() => fill(line())} />}</Each>
        </H>
      </V>
      <If when={running()}><V gap={8}><GroupHead title={L("Under way", "正在做")} /><Running d={d} tasks={m.running()} /></V></If>
      <If when={next().length}>
        <Group title={L("Up next", "接下来自己开始")} testID="up-next">
          <Each of={next()} key={(x) => x.name}>{(x) =>
            <Row testID={`next-${x().name}`} title={<H gap={12} style={{ flexWrap: "wrap" }}><T t="row" num w={600} style={{ minWidth: 110 }}>{when(x().next!)}</T><T t="row" lines={2} style={{ flexGrow: 1, flexShrink: 1 }}>{automationTitle(x())}</T></H>}
              label={`${when(x().next!)} · ${automationTitle(x())} · ${everyLabel(x().every)}`} end={<T t="subh" c={colors.muted} style={{ maxWidth: "36%" }}>{everyLabel(x().every)}</T>} onPress={() => d.open({ name: "automation", id: x().name })} />}</Each>
        </Group>
      </If>
    </Screen>
  );
}
