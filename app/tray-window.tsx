// The small window at the tray icon: what waits, the first of it answered right there, what runs with its step, and a
// field to hand over a job. It shows the running app's own data; tray.ts opens and places it.
import { effect, keymap, platform, Scroll, signal, untracked, View } from "nsh";
import { readBlocks } from "./blocks";
import type { Desk, Route, Waiting } from "./desk";
import { choicesOf, isQueued, recommended } from "./hub";
import { L } from "./i18n";
import { optionWords, type Outgoing } from "./message";
import { isStopped, until } from "./offline";
import { asks, change, claim, type Compare, figure, skillLine, step } from "./pages/today";
import { since } from "./parts";
import { headline, problems } from "./today";
import type { TrayFrame } from "./tray";
import { alpha, colors, focusRing, H, hovered, Icon, type IconName, Input, isDark, Live, Ring, RowLine, sheet, slab, Small, soft, T, V } from "./ui";

/** The box its field writes in: its words stay when the window closes, and one taken back returns to it. */
export const TRAY_BOX = "tray";
/** Rows it lists of each kind; the rest is a press away. */
const ROWS = 4;
/** The field's row. */
const FOOT = 54;

/** The answers one press may give to a waiting card, as the card itself offers them: a decision's options. What needs a choice of several, a sign-in, or a card whose words have not arrived is opened instead. */
export const answersOf = (w: Waiting) => { const e = w.event; return e?.kind === "decision" ? choicesOf(e).slice(0, 9).map((id) => ({ id, label: optionWords(e, id), best: id === recommended(e) })) : []; };

export function TrayPanel(props: { desk: Desk; frame: TrayFrame; says: (o: Outgoing) => string }) {
  const d = props.desk, f = props.frame, s = d.hub.status;
  effect(() => { if (d.skills.pending()) d.skills.open(); }); // a waiting change is named by its skill
  const lead = () => { const w = d.waiting()[0]; return w && answersOf(w).length ? w : null; };
  const rest = () => d.waiting().slice(lead() ? 1 : 0);
  const running = () => s()?.active ?? [], queued = () => (s()?.recent ?? []).filter((t) => isQueued(t.state));
  const under = () => [...running().map((t) => ({ t, runs: true })), ...queued().map((t) => ({ t, runs: false }))];
  const go = (r: Route) => { f.show(); d.show(r); f.close(); };

  // The next card takes the place of the one just answered: the second press of a double click is not meant for it.
  let at = 0, shown: string | undefined;
  effect(() => { const id = lead()?.id; if (shown !== undefined && id !== shown) at = Date.now(); shown = id; });
  const give = (n: number) => untracked(() => { const w = lead(), a = w && answersOf(w)[n]; if (a && Date.now() - at > 500) d.answer(w.id, a.id); });
  const digits = (mod: string) => Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`${mod}${i + 1}`, () => give(i)]));
  keymap.bind(digits(""), { when: "notEditing" });
  keymap.bind({ ...digits("alt+"), escape: f.close }, { when: "always" });

  const box = d.boxes.of(TRAY_BOX);
  const send = () => {
    const text = untracked(box.text).trim();
    if (!text) return;
    d.sender.send({ text, box: TRAY_BOX });
    d.boxes.clear(box);
  };
  // the list scrolls once the whole is higher than the screen has room for
  const list = signal(0), listHeight = () => Math.min(list(), f.room - FOOT);
  const clear = platform.os === "macos";
  return (
    <Small.Provider value={true}>
      <View testID="tray-window" style={{ flex: 1, borderCurve: "continuous", overflow: "hidden", ...(clear ? { borderRadius: 28, backgroundColor: isDark() ? "rgba(28,28,31,0.96)" : "rgba(249,249,251,0.96)", borderWidth: 0.5, borderColor: alpha(colors.text, 0.16) } : { ...sheet(), boxShadow: undefined }) }}>
        <Scroll style={{ height: listHeight(), flexShrink: 0 }}>
          <View onLayout={({ bounds }) => { list.set(bounds.size.height); f.onHeight(untracked(listHeight) + FOOT); }} style={{ width: "100%", paddingTop: 14, paddingHorizontal: 10, paddingBottom: 10, gap: 10 }}>
            <T header lines={2} style={{ paddingHorizontal: 14, fontSize: 34, lineHeight: 40, fontWeight: 700, letterSpacing: -0.4 }}>{s() ? headline(d.waits(), problems(s()).length) : L("Loading…", "读取中…")}</T>
            <If when={isStopped(d)}>
              <H gap={10} testID="tray-offline" style={{ minHeight: 30, paddingLeft: 14, paddingRight: 6 }}>
                <Icon name="offline" size={17} weight={2} tint={colors.warn} />
                <T t="row" lines={2} num style={{ flex: 1 }}>{d.hub.offline() ? L("No connection: answers can’t leave now", "没有连接，现在发不出答复") : until(d)}</T>
                <Key small testID="tray-reconnect" label={d.hub.trying() ? L("Connecting…", "正在重连…") : L("Connect now", "现在重连")} onPress={d.hub.reconnect} />
              </H>
            </If>
            <If when={d.waits()}>
              <View testID="tray-waits" style={{ ...slab(), borderRadius: 22, borderCurve: "continuous" }}>
                <View style={{ borderRadius: 22, borderCurve: "continuous", overflow: "hidden" }}>
                  <If when={lead()}>{(w) => <Each of={[w()]} key={(x) => x.id}>{(x) => <Lead w={x()} off={d.hub.offline()} onOpen={() => go({ name: "card", id: x().id })} onAnswer={give} />}</Each>}</If>
                  <Each of={rest().slice(0, ROWS)} key={(w) => w.id}>{(w) => <YouRow testID={`tray-${w().id}`} icon={asks(w()).icon} title={asks(w()).title} sub={asks(w()).sub} onPress={() => go({ name: "card", id: w().id })} />}</Each>
                  <If when={rest().length > ROWS}><YouRow testID="tray-more" icon="today" title={L(`${rest().length - ROWS} more`, `还有 ${rest().length - ROWS} 件`)} onPress={() => go({ name: "today" })} /></If>
                  <If when={d.skills.pending()}><YouRow testID="tray-skills" icon="skill" title={skillLine(d.skills.pending())} sub={change(d)?.sub} onPress={() => go(change(d)?.route ?? { name: "skills" })} /></If>
                </View>
              </View>
            </If>
            <If when={d.sender.last()}>
              {(o) => (
                <H gap={10} testID="tray-sent" style={{ minHeight: 30, paddingLeft: 14, paddingRight: 6 }}>
                  <Icon name={o().state === "failed" ? "warning" : "check"} size={17} weight={2.4} tint={o().state === "failed" ? colors.warn : colors.text} />
                  <T t="row" lines={2} style={{ flex: 1 }}>{props.says(o())}</T>
                  <Key small testID="tray-undo" label={o().state === "failed" ? L("Try again", "重试") : L("Undo", "撤回")} onPress={() => (o().state === "failed" ? d.sender.resend(o().id) : d.sender.undo(o().id))} />
                </H>
              )}
            </If>
            <If when={under().length}>
              <View testID="tray-under-way">
                <T t="subh" w={600} c={colors.muted} header style={{ paddingHorizontal: 14, paddingVertical: 2 }}>{L("Under way", "进行中")}</T>
                <Each of={under().slice(0, ROWS)} key={(x) => x.t.id}>
                  {(x) => (
                    <View role="button" testID={`tray-${x().t.id}`} onPress={() => go({ name: "task", id: x().t.id })} hoverStyle={hovered()} activeStyle={{ backgroundColor: colors.press }} focusStyle={focusRing(-2)}
                      style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 14, paddingVertical: 3, borderRadius: 12, borderCurve: "continuous", cursor: "default" }}>
                      <View style={{ width: 19, alignItems: "center", flexShrink: 0 }}>{x().runs ? <Ring size={17} /> : <Icon name="clock" size={17} weight={2} tint={colors.muted} />}</View>
                      <V style={{ flex: 1 }}>
                        <T t="row" w={600} lines={1}>{x().t.title}</T>
                        <If when={x().runs ? step(x().t) : null}>{(now) => <Live mono={now().mono}>{now().text}</Live>}</If>
                      </V>
                      <T t="subh" c={colors.muted} num style={{ flexShrink: 0 }}>{x().runs ? since(x().t.started) : L("in line", "排队")}</T>
                    </View>
                  )}
                </Each>
                <If when={under().length > ROWS}><View style={{ paddingLeft: 38, paddingTop: 2 }}><Key small testID="tray-more-tasks" label={L(`${under().length - ROWS} more`, `还有 ${under().length - ROWS} 件`)} onPress={() => go({ name: "tasks" })} /></View></If>
              </View>
            </If>
          </View>
        </Scroll>
        <H gap={8} style={{ height: FOOT, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 10 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Input testID="tray-field" autoComplete="off" value={box.text()} onChange={(v) => box.text.set(v)} onSubmit={send} placeholder={L("Hand over a job…", "交代一件事…")} style={{ minHeight: 38, height: 38, borderRadius: 19, paddingLeft: 16, paddingRight: 44 }} />
            <View role="button" testID="tray-send" accessibilityLabel={L("Send", "发送")} accessibilityState={box.text().trim() ? undefined : { disabled: true }} onPress={send} activeStyle={{ opacity: 0.7 }} focusStyle={focusRing()}
              style={{ position: "absolute", right: 4, top: 4, width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center", cursor: "default", ...soft() }}><Icon name="arrow-up" size={16} weight={2.4} tint={box.text().trim() ? colors.text : colors.faint} /></View>
          </View>
          <Key testID="tray-open" label={L("Open Noob", "打开 Noob")} onPress={() => { f.show(); f.close(); }} />
        </H>
      </View>
    </Small.Provider>
  );
}

/** The first card, opened up: the question, its figure, and its answers with the number that picks each. */
function Lead(props: { w: Waiting; /** No connection: an answer would not leave. */ off: boolean; onOpen: () => void; onAnswer: (n: number) => void }) {
  const a = () => asks(props.w);
  const proof = () => { const b = readBlocks(props.w.event?.blocks).blocks.find((b): b is Compare => b.type === "compare"); return b && { now: figure(b.rows[0].to, b.rows[0].unit), before: `${b.from} ${figure(b.rows[0].from).n}` }; };
  return (
    <V gap={12} testID={`tray-first-${props.w.id}`} style={{ padding: 14 }}>
      <View role="button" testID="tray-first-open" onPress={props.onOpen} activeStyle={{ opacity: 0.8 }} focusStyle={focusRing(2)} style={{ flexDirection: "row", gap: 14, cursor: "default" }}>
        <V gap={3} style={{ flex: 1 }}>
          <T c={colors.onYou} lines={4} style={{ fontSize: 17, lineHeight: 23, fontWeight: 700 }}>{a().title}</T>
          <If when={proof() ? claim() : a().sub}>{(sub) => <T t="subh" c={colors.onYou} lines={3}>{sub()}</T>}</If>
        </V>
        <If when={proof()}>
          {(p) => (
            <V style={{ alignItems: "flex-end", flexShrink: 0, maxWidth: "45%" }}>
              <H gap={5} style={{ alignItems: "baseline" }}>
                <T c={colors.onYou} num lines={1} style={{ fontSize: 30, lineHeight: 34, fontWeight: 700, letterSpacing: -0.8 }}>{p().now.n}</T>
                <If when={p().now.rest}><T c={colors.onYou} num lines={1} style={{ fontSize: 15, lineHeight: 20, fontWeight: 500 }}>{p().now.rest}</T></If>
              </H>
              <T t="cap" c={colors.onYou} num lines={1}>{p().before}</T>
            </V>
          )}
        </If>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
        <Each of={answersOf(props.w)} key={(x) => x.id}>
          {(x, i) => (
            <View role="button" testID={`tray-answer-${x().id}`} accessibilityLabel={x().label} accessibilityState={props.off ? { disabled: true } : undefined} onPress={() => { if (!props.off) props.onAnswer(i()); }} hoverStyle={props.off ? undefined : { opacity: 0.9 }} activeStyle={props.off ? undefined : { opacity: 0.78 }} focusStyle={focusRing(2)}
              style={{ opacity: props.off ? 0.5 : 1, flexGrow: 1, flexShrink: 1, maxWidth: "100%", minHeight: 36, borderRadius: 18, borderCurve: "continuous", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, paddingHorizontal: 12, paddingVertical: 7, cursor: "default",
                ...(x().best ? { backgroundColor: "rgba(255,255,255,0.95)", boxShadow: "inset 0 1px 0 #ffffff, 0 1px 2px rgba(80,10,0,0.35)" } : { backgroundColor: colors.youFill, boxShadow: "inset 0 0 0 0.75px rgba(255,255,255,0.26)" }) }}>
              <T c={x().best ? "#a92a10" : colors.onYou} style={{ fontSize: 14, lineHeight: 21, fontWeight: 600, flexShrink: 1 }}>{x().label}</T>
              <View style={{ minWidth: 17, height: 17, borderRadius: 5, alignItems: "center", justifyContent: "center", flexShrink: 0, backgroundColor: x().best ? "rgba(169,42,16,0.12)" : "rgba(255,255,255,0.18)" }}>
                <T c={x().best ? "#a92a10" : colors.onYou} num style={{ fontSize: 11.5, lineHeight: 17, fontWeight: 600 }}>{String(i() + 1)}</T>
              </View>
            </View>
          )}
        </Each>
      </View>
    </V>
  );
}

function YouRow(props: { icon: IconName; title: string; sub?: string; onPress: () => void; testID: string }) {
  return (
    <View role="button" testID={props.testID} onPress={props.onPress} hoverStyle={{ backgroundColor: colors.youFill }} activeStyle={{ backgroundColor: colors.youFill }} focusStyle={focusRing(-3)}
      style={{ minHeight: 50, flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 14, paddingVertical: 6, cursor: "default" }}>
      <RowLine inset={44} you />
      <Icon name={props.icon} size={19} tint={colors.onYou} />
      <V style={{ flex: 1 }}>
        <T t="row" w={600} c={colors.onYou} lines={1}>{props.title}</T>
        <If when={props.sub}><T t="subh" c={colors.onYou} lines={1}>{props.sub}</T></If>
      </V>
      <Icon name="chevron" size={14} weight={2.4} tint={colors.onYou} />
    </View>
  );
}

/** A small white button. */
const Key = (props: { label: string; small?: boolean; onPress: () => void; testID: string }) => (
  <View role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress} hoverStyle={{ opacity: 0.86 }} activeStyle={{ opacity: 0.78 }} focusStyle={focusRing()}
    style={{ alignSelf: "center", height: props.small ? 28 : 38, borderRadius: 19, borderCurve: "continuous", paddingHorizontal: props.small ? 12 : 14, justifyContent: "center", alignItems: "center", flexShrink: 0, cursor: "default", ...soft() }}>
    <T lines={1} style={{ fontSize: props.small ? 13 : 14, lineHeight: 20, fontWeight: 600 }}>{props.label}</T>
  </View>
);
