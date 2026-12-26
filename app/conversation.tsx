// A conversation: the main chat, or what was said in one project. A list that opens at its end, marks what is new, and
// remembers what was read.
import {
  cleanup, computed, createMotion, effect, lifecycle, List, type ListRef, reduceMotion, type Signal, signal, untracked, View,
} from "nsh";
import { channelDigest } from "./channels";
import type { Desk } from "./desk";
import { answeredIds, asksOf, dayLabel, type HubEvent, isAsk, loginOpen, merge, offers, type Row, rows } from "./hub";
import { L } from "./i18n";
import { Message, OwnerBubble, under as addLine } from "./message";
import { Problem } from "./parts";
import { isRead } from "./read";
import { releaseKeyboard } from "./reader";
import { createTimelineWindow } from "./timeline";
import { Button, colors, dense, float, focusRing, Frame, Icon, size, Spinner, standsBelow, T, touch } from "./ui";

/** Newest messages shown; older ones wait behind a button, so the list stays short. */
const PAGE = 200;
/** How long a card may be missing from the hub's list of open ones before it counts as settled. */
const SETTLED_MS = 120_000;
/** This close to the end the list follows it. */
const AT_END = 24;
type TimelineRow = Row | { key: string; unread: true } | { key: string; more: number; asks?: boolean };
const UNREAD: TimelineRow = { key: "unread", unread: true };
const proposalSelection = new Map<string, Signal<Set<string>>>();

type Shown = { /** The newest card that waits in it, of those that `fit`. */ pending: (fit?: (e: HubEvent) => boolean) => HubEvent | undefined; reply: (ref: string) => void; toEnd: () => void; atEnd: () => boolean; shows: (id: string) => boolean; shown: () => boolean };
const mounted = signal<Shown[]>([]);
/** The conversation on screen, for the keys and for the note about what was just sent. */
export const conversationNow = () => mounted().findLast((c) => c.shown());
/** The card a bare choice typed there answers ("B", "1,3", "全部"): it never becomes a new job. */
export const cardFor = (text: string, files: unknown[]) => (files.length ? undefined : conversationNow()?.pending((e) => offers(e, text))?.ref);

export function Conversation(props: {
  desk: Desk;
  /** A project's; the main chat without it. */
  slug?: string;
  /** A project on a phone starts with its tasks, in the same scroll as its messages. */
  header?: () => import("nsh").JSX.Element;
  scrolled?: Signal<boolean>;
  footer?: () => import("nsh").JSX.Element;
  /** What covers its top and bottom (`Screen`'s `fill`). */
  under: { top: number; bottom: number };
  /** The message to show first instead of the end. */
  at?: string;
}) {
  const d = props.desk, hub = d.hub, slug = props.slug ?? null, frame = Frame();
  const project = () => (slug ? d.projects.list().find((c) => c.slug === slug) : undefined);

  // ---- what is in it
  const limit = signal(PAGE);
  /** A project's history beyond what this device holds; what is said there arrives live like the main chat's. */
  const feed = signal<{ events: HubEvent[]; /** The server has earlier ones. */ more?: boolean; state: "loading" | "ready" | "failed" }>({ events: [], state: slug ? "loading" : "ready" });
  let reads = 0;
  const read = async (count: number) => {
    if (!slug) return;
    const mine = ++reads;
    const r = await hub.api("GET", `/api/channels/feed?slug=${encodeURIComponent(slug)}&limit=${count}`).catch(() => null);
    if (mine !== reads) return;
    if (!r?.ok || !Array.isArray(r.data.events)) return feed.update((f) => ({ ...f, state: r?.status === 404 ? "ready" : "failed" })); // 404: the server has no such project yet, so nothing was said there
    const got = r.data.events as HubEvent[], had = untracked(feed);
    // added to what is there: the newest page alone would take the oldest messages from under the reader, one for each new one
    const further = !!had.events.length && !!got.length && had.events[0].ts < got[0].ts;
    feed.set({ events: merge(had.events, got), more: further ? had.more : r.data.more === true, state: "ready" });
  };
  cleanup(() => { reads++; });
  // read again when something happened there, when the reader asks for more, and once the connection is back after a failure
  const activity = computed(() => project()?.last_activity);
  effect(() => { activity(); const count = limit(); untracked(() => void read(count)); });
  effect(() => { if (hub.conn() === "live" && untracked(feed).state === "failed") untracked(() => void read(limit())); });

  const shown = computed(() => {
    const mine = d.sender.events().filter((e) => !e.thread && (e.channel ?? null) === slug);
    if (!slug) return merge(hub.events().filter((e) => !e.thread && !e.channel && !(e.kind === "system" && e.text.startsWith("⚙️ 设置已更新"))), mine);
    const refs = project()?.refs ?? project()?.items.filter((i) => i.kind !== "report").map((i) => i.id) ?? [];
    return merge(channelDigest(merge(feed().events, hub.events()), refs, slug, Infinity), mine);
  });
  // one answer state for every view: the owner may answer a card in the main chat that a project also shows
  const answered = computed(() => {
    const here = shown(), done = new Set([...d.answered(), ...(slug ? answeredIds(here) : [])]), s = hub.status(), open = s?.decisions;
    // the hub lists every open card but the sign-ins: one it no longer has was settled elsewhere. A new one may be here before that list is.
    for (const e of here) if (isAsk(e) && (e.kind === "login" ? !loginOpen(e, s, hub.events()) : open && Date.now() - Date.parse(e.ts) > SETTLED_MS && !open.some((x) => x.id === e.ref))) done.add(e.ref!);
    return done;
  });

  // ---- the rows. List tells them apart by identity: rebuilt ones would lose their measurements and the reader's place
  const divider = signal<string | null | undefined>(undefined);
  effect(() => {
    // above the first unread message on entering; fixed for the visit, so reading on doesn't move it
    if (untracked(divider) !== undefined || !hub.loaded() || !d.reads.loaded() || (slug && !project())) return;
    divider.set(untracked(shown).find((e) => e.kind !== "owner" && !isRead(e, untracked(d.reads.state)))?.id ?? null);
  });
  const atEnd = signal(!props.at && !props.header), unseen = signal(0);
  let built = new Map<string, TimelineRow>();
  const span = createTimelineWindow(PAGE);
  const timeline = computed((): TimelineRow[] => {
    const first = divider(), all = shown(), next = new Map<string, TimelineRow>(), out: TimelineRow[] = [];
    const hidden = span.update(all, hub.loaded(), limit(), untracked(atEnd) && untracked(frame.top));
    const asks = !!slug && !!feed().more; // the server has earlier ones than those
    if (hidden || asks) {
      const old = built.get("more");
      const more = old && "more" in old && old.more === hidden && old.asks === asks ? old : { key: "more", more: hidden, asks };
      next.set("more", more);
      out.push(more);
    }
    for (const row of rows(hidden ? all.slice(hidden) : all)) {
      if ("event" in row && row.event.id === first) out.push(UNREAD);
      const old = built.get(row.key);
      const r = old && ("event" in row ? "event" in old && old.event === row.event : "day" in old) ? old : row;
      next.set(r.key, r);
      out.push(r);
    }
    built = next;
    return out;
  });

  // ---- where the reader is
  let list: ListRef | undefined, first = -1, last = -1, height = 600, jump = 0;
  cleanup(() => { jump++; list = undefined; });
  /** Goes to a row. Never glides across the history: a far one is staged one screen away, then the last screen glides. */
  function go(index: number, end = false) {
    const l = list;
    if (!l || index < 0) return;
    const mine = ++jump, animated = !reduceMotion();
    const finish = () => { if (mine === jump && list === l) { if (end) l.scrollToEnd({ animated }); else l.scrollToIndex({ index, viewOffset: props.under.top + 24, animated }); } };
    if (!animated || !(first < 0 || index < first - 1 || index > last + 1)) return finish();
    const dir = end || index > last ? 1 : -1;
    const stage = () => l.scrollToIndex({ index, viewPosition: end ? 1 : 0, viewOffset: (end ? 0 : 24) + dir * height, animated: false });
    let tries = 0;
    const settle = () => {
      if (mine !== jump || list !== l) return;
      const seen = last - first + 1; // staged, the row sits about one screen past the visible ones
      if ((dir > 0 ? index - last <= seen + 2 : first - index <= seen + 2) || ++tries >= 4) return finish();
      stage();
      requestAnimationFrame(() => requestAnimationFrame(settle));
    };
    stage();
    requestAnimationFrame(() => requestAnimationFrame(settle));
  }
  const settle = () => setTimeout(() => list?.scrollToEnd({ animated: false }), 40);
  const toEnd = () => { unseen.set(0); go(untracked(timeline).length - 1, true); };
  // opened, and again when a project's history arrives: at the end, unless the reader has scrolled up meanwhile
  effect(() => { feed(); if (untracked(atEnd)) settle(); });
  /** A message asked for (a search result): shown once it is here, in a longer page where it is old. */
  let wanted = props.at;
  effect(() => {
    const all = shown(), at = wanted ? all.findIndex((e) => e.id === wanted) : -1;
    if (!wanted || !hub.loaded()) return;
    if (at < 0) {
      wanted = undefined;
      atEnd.set(true);
      return;
    }
    const id = wanted;
    wanted = undefined;
    if (all.length - at > untracked(limit)) limit.set(all.length - at);
    setTimeout(() => go(untracked(timeline).findIndex((r) => "event" in r && r.event.id === id)), 80);
  });
  // The list follows its end by itself; further up it stays put and this counts what came below. Only others' messages:
  // the owner's own send has its note, and its local copy and the hub's echo would count twice.
  let count = 0, oldest = "";
  const incoming = (since = "") => shown().reduce((n, e) => n + (e.kind === "owner" || e.ts < since ? 0 : 1), 0);
  effect(() => {
    const before = oldest, more = incoming(before) - count; // earlier ones the reader asked for are not new, nor is what it opens with
    oldest = shown()[0]?.ts ?? "";
    count = incoming();
    if (more > 0 && before && !untracked(atEnd) && (!props.header || untracked(feed).state === "ready")) unseen.update((u) => u + more);
  });
  const mine = untracked(() => new Set(d.sender.events().map((e) => e.id)));
  effect(() => { // the owner just said something here: the end is where it stands
    const fresh = d.sender.events().filter((e) => !e.thread && (e.channel ?? null) === slug && !mine.has(e.id));
    for (const e of fresh) mine.add(e.id);
    if (fresh.length && untracked(atEnd)) { jump++; settle(); }
  });

  // ---- what was read
  const visible = signal<HubEvent[]>([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  effect(() => {
    clearTimeout(timer);
    if (!d.reads.loaded() || lifecycle() !== "active" || !frame.top()) return;
    // At the end the newest row is on screen: all of it is read once it stayed there a moment (after the divider is placed)
    if (atEnd()) {
      shown();
      timer = setTimeout(() => { if (untracked(atEnd) && untracked(frame.top) && untracked(lifecycle) === "active") d.reads.read(untracked(shown)); }, 300);
      return;
    }
    // Reading is top-down: everything above the newest row on screen counts, so rows scrolled past don't come back as unread
    const newest = visible().reduce((ts, e) => (e.ts > ts ? e.ts : ts), "");
    if (newest) d.reads.read(untracked(shown).filter((e) => e.ts <= newest));
  });

  const box = () => (slug ? `project:${slug}` : "");
  const reply = (ref: string, note?: string) => {
    const b = d.boxes.of(box());
    b.note.set(note ?? null);
    b.ref.set(ref);
  };
  const me: Shown = { pending: (fit) => asksOf(shown()).findLast((e) => !answered().has(e.ref!) && (!fit || fit(e))), reply, toEnd, atEnd, shown: frame.top, shows: (id) => untracked(shown).some((e) => e.id === id) };
  mounted.update((l) => [...l, me]);
  cleanup(() => mounted.update((l) => l.filter((c) => c !== me)));

  const side = () => (dense() ? 32 : 16);
  const Line = (p: { text: string; c: string; testID?: string }) => (
    <View testID={p.testID} style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 24, marginBottom: 8 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} /><T t="foot" w={600} c={p.c}>{p.text}</T><View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
    </View>
  );
  const row = (r: TimelineRow) => {
    if ("more" in r) return <View style={{ alignItems: "center", marginTop: 8, marginBottom: 4 }}><Button testID="timeline-more" label={r.asks ? L("Load earlier messages", "加载更早的消息") : L(`Load earlier messages (${r.more})`, `加载更早的消息（还有 ${r.more} 条）`)} onPress={() => limit.set(untracked(limit) + PAGE)} /></View>;
    if ("unread" in r) return <Line testID="unread" text={L("New messages", "以下为新消息")} c={colors.text} />;
    if ("day" in r) return <Line text={dayLabel(r.day)} c={colors.muted} />;
    const e = r.event, arriving = span.takeArrival(e.id) && !reduceMotion();
    if (e.kind === "owner") {
      const out = () => d.sender.outbox().find((o) => o.id === e.id);
      // Just sent: readable in its place from the first frame, with only a small settle; fading in would look like lag
      const sent = arriving && untracked(out) !== undefined;
      const enter = arriving ? createMotion({ enter: sent ? { keyframes: { translateY: [10, 0], scale: [0.97, 1] }, duration: 160, easing: "easeOut" } : { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" } }) : undefined;
      return <View testID={sent ? "sent-entrance" : undefined} style={[enter?.style ?? null, { transformOrigin: "right bottom" }]}><OwnerBubble hub={hub} event={e} out={out()} onRetry={() => d.sender.resend(e.id)} onRecall={() => d.sender.undo(e.id)} onRef={(ref) => d.open(/^T-/.test(ref) ? { name: "task", id: ref } : { name: "card", id: ref })} /></View>;
    }
    const enter = arriving ? createMotion({ enter: { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" } }) : undefined;
    return (
      <View style={enter?.style}>
        <Message hub={hub} event={e} answered={answered} among={shown} onAnswer={d.answer} onReply={reply}
          onSay={(ref, line, note) => { reply(ref, note); d.boxes.of(box()).text.update((now) => addLine(now, line)); }}
          selection={proposalSelection} taskRef unread={() => d.reads.loaded() && !isRead(e, d.reads.state())} onToggleRead={() => d.reads.toggle(e)} />
      </View>
    );
  };
  const away = () => !atEnd() && shown().length > 0 && (!props.scrolled || props.scrolled() || !!unseen()), backHeight = touch ? 44 : 32;
  standsBelow(() => (frame.top() && away() ? backHeight + 10 : 0));
  const none = () => (
    <If when={hub.loaded() && feed().state === "ready"} else={<If when={feed().state !== "failed"}><View testID="conversation-loading" style={{ alignItems: "center", paddingTop: 80 }}><Spinner size={22} tint={colors.muted} /></View></If>}>
      <View testID="conversation-empty" style={{ gap: 6, paddingVertical: 32 }}>
        <T t="title3">{slug ? L("Nothing here yet", "这里还没有动静") : L("Say what you need", "说说你要做什么")}</T>
        <T c={colors.muted}>{slug ? L("This project’s results and decisions land here. What you say here stays with the project.", "这个项目的结果和决定会出现在这里。在这里说的话只留在项目里。") : L("Noob works in the background and answers here.", "Noob 在后台工作，会在这里回答。")}</T>
      </View>
    </If>
  );
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <List
        testID="timeline"
        each={timeline()}
        keyExtractor={(r) => r.key}
        ref={(r) => { list = r; }}
        header={props.header}
        footer={props.footer}
        alignment={slug ? "top" : "bottom"}
        maintainVisibleContentPosition={{ autoscrollToBottomThreshold: AT_END }}
        estimatedItemSize={120}
        viewabilityConfig={{ minimumViewTime: 300 }}
        onViewableItemsChange={({ viewableItems: v }) => {
          first = v.reduce((m, t) => Math.min(m, t.index ?? Infinity), Infinity);
          last = v.reduce((m, t) => Math.max(m, t.index ?? -1), -1);
          visible.set(v.flatMap((t) => ("event" in t.item ? [t.item.event] : [])));
        }}
        onLayout={({ bounds }) => { height = Math.max(1, bounds.size.height); }}
        onTouchStartCapture={() => { jump++; releaseKeyboard(); }}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={100}
        onScroll={(e) => {
          props.scrolled?.set(e.offset.y > 52);
          const end = e.contentSize.height - e.offset.y - e.size.height <= AT_END;
          if (end !== untracked(atEnd)) atEnd.set(end);
          if (end) unseen.set(0);
        }}
        style={{ flex: 1 }}
        contentStyle={{ paddingTop: props.under.top + 12, paddingBottom: props.under.bottom + 16 }}
        empty={() => <View style={{ width: "100%", maxWidth: size.column + side() * 2, alignSelf: "center", paddingHorizontal: side(), paddingTop: props.under.top + 12, paddingBottom: props.under.bottom + 16 }}>{none()}</View>}
      >
        {(item) => <View style={{ width: "100%", maxWidth: size.column + side() * 2, alignSelf: "center", paddingHorizontal: side() }}><Each of={[item()]} key={(r) => r.key}>{(r) => row(r())}</Each></View>}
      </List>
      <If when={feed().state === "failed"}><View style={{ position: "absolute", top: props.under.top + 8, left: side(), right: side() }}><Problem testID="channel-failed" text={L("Couldn’t load the earlier messages", "更早的消息没读出来")} again={() => read(untracked(limit))} /></View></If>
      <If when={away()}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: props.under.bottom + 10, alignItems: "center", pointerEvents: "box-none" }}>
          <View testID="to-end" role="button" accessibilityLabel={unseen() ? L(`${unseen()} new ${unseen() === 1 ? "message" : "messages"}`, `${unseen()} 条新消息`) : L("Back to bottom", "回到底部")} onPress={toEnd} activeStyle={{ opacity: 0.8 }} focusStyle={focusRing()}
            style={{ height: backHeight, flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: unseen() ? 16 : touch ? 12 : 8, borderRadius: 22, ...float() }}>
            <Icon name="arrow-down" size={touch ? 20 : 16} weight={2.2} tint={colors.text} />
            <If when={unseen()}><T t="subh" w={600}>{L(`${unseen()} new`, `${unseen()} 条新消息`)}</T></If>
          </View>
        </View>
      </If>
    </View>
  );
}
