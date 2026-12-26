// The signed-in app: navigation, the conversation with its message box, and the pages that open over it.
import {
  type ViewStyle, platform, signal, cleanup, createAnimatedValue, windowSize, reduceMotion, effect, Keyboard, untracked,
  LayoutAnimation, Storage, computed, keymap, lifecycle, type Signal, type ListRef, type InputRef, Text, View, Picker,
  locale, host, Notifications, List, createMotion, keyboardFrame, safeArea, Clipboard, Shader, Image, Overlay,
} from "nsh";
import { type SpeechSession, Speech } from "nsh-extra";
import { createNavStack, Dialog, Input, NavStack, NavPage, Sheet, ToastStack, Toast, Button as BaseButton } from "nsh/base";
import { isAvailable as hasWindow, currentWindow, titleBar } from "nsh/desktop";
import { type MenuChat } from "./app-menu";
import { badgeCount, isWaiting } from "./badge";
import { channelDigest } from "./channels";
import { createAttachments, CommandList } from "./composer";
import { KEYS, hostCall, systemHeader } from "./connect";
import { type Place, type ProjectTab, type Desk, PLACES } from "./desk";
import { isDoc, attachmentName, recentDocs } from "./files";
import { HelpSheet } from "./help";
import {
  type HubEvent, merge, type Attachment, answeredIds, isAsk, mediaUrl, type Row, rows, asksOf, sentAt, slashQuery,
  commandItems, type CommandItem, choicesOf, greeting, dayLabel, automationTitle, imageType,
} from "./hub";
import { L, lang } from "./i18n";
import { type Route, type Hub, isWide, desktopChrome, toggleTheme, Mark, surfaceEdge, windowMaterial, paneGlass, READER_WIDTH } from "./look";
import { viewerDialog, ImagePager } from "./media";
import { type Outgoing, type SendState, SEND_STATUS_MS, markSent, Message, OwnerBubble, under, SendStatusPill, noticeGlass, shortGitHubRefs } from "./message";
import { type NotifyRules, notificationFor } from "./notify";
import { AutomationsPage, AutomationPage } from "./pages/automations";
import { ChannelHeader, TaskHistory } from "./pages/history";
import { KnowledgePage, DocPage } from "./pages/knowledge";
import { MachineDetail } from "./pages/machine";
import { MachinesPage } from "./pages/machines";
import { ProjectAbout, ProjectTasks, ProjectsPage } from "./pages/projects";
import { SkillsPage, SkillPage } from "./pages/skills";
import { TaskDetail } from "./pages/task";
import { Workbench } from "./pages/workbench";
import { dialogLayer, layers, Problem } from "./parts";
import { Push as phonePush } from "./native-push";
import { createPush, clearNotification, setBadge, systemNotifications, showing, closeNotification } from "./push";
import { isRead } from "./read";
import { readerAt, type DocRef, clearDocCache, reading, DocPane, PastedDoc, ReportsPage } from "./reader";
import { createMessageReads, createChannels, type Folded, type TaskActs, CHANNEL_HEAD } from "./reads";
import { reposIn, Rich, chipText, firstLine, setTaskLink, setTaskState, setKnownRepos } from "./rich";
import { SettingsToast } from "./settings-toast";
import { type SettingsTab, TeamSettings } from "./settings/index";
import { type PhoneSection, phoneSectionTitle, PhoneSettings, PhoneSettingsSection, PhoneNotify } from "./settings/phone";
import { createSettings } from "./settings/store";
import { updateAllMachines, fleetLine } from "./settings/version";
import { sidebarInset, Sidebar } from "./sidebar";
import { createSkills } from "./skills";
import { createTimelineWindow } from "./timeline";
import { type TrayChat } from "./tray";
import {
  menuGlass, colors, corner, glass, iosGlass, size, touch, IconButton, Spinner, Kbd, Button, alpha, Icon, Segmented,
  radius, composerGlass, tints, Tooltip, hovered, isDark, Indicator,
} from "./ui";
import { composerBeam } from "./ui/composer-beam";
import { updates } from "./updates-view";

/** The bottom of the stack: the workbench (its overview or the conversation), or the project it is narrowed to. */
const CHANNEL: Route = { name: "channel" };
/** The place a page belongs to, for the navigation. */
const PLACE_OF: Partial<Record<Route["name"], Place>> = { projects: "projects", automations: "automations", automation: "automations", skills: "skills", skill: "skills", machines: "machines", host: "machines", knowledge: "knowledge", doc: "knowledge", tasks: "workbench", reports: "workbench" };

/**
 * The phone sidebar's sheet: Liquid Glass, as the macOS sidebar. iOS 26 takes the bare material (`menuGlass`); Android 12+
 * and earlier iOS a tinted blur; where nothing is drawn behind (Android before 12) it stays the opaque sidebar color.
 * Only the edge away from the screen's side is rounded.
 */
const drawerGlass = (): ViewStyle => ({
  ...(platform.os === "ios" ? menuGlass(colors.sidebar, corner.sheet) : glass(colors.sidebar, corner.sheet)),
  borderTopLeftRadius: 0,
  borderBottomLeftRadius: 0,
  borderWidth: 0,
  boxShadow: iosGlass ? "none" : "0 0 32px rgba(0,0,0,0.12)",
});

export function Chat(props: { hub: Hub; openRef?: string | null; onConnection: () => void; onDisconnect: () => void; onTray?: (chat: TrayChat | null) => void; onMenu?: (chat: MenuChat | null) => void }) {
  const hub = props.hub;
  const settings = createSettings(hub);
  const push = createPush(hub, settings.toast.show);
  const reads = createMessageReads(hub);
  const channels = createChannels(hub, reads);
  const skills = createSkills(hub);
  const wide = isWide;
  const drawer = signal(false);
  const drawerDragging = signal(false);
  const drawerVisible = signal(false);
  let drawerHideTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(drawerHideTimer));
  const drawerX = createAnimatedValue(0);
  const drawerWidth = () => Math.min(size.sidebar + 16, windowSize().width * 0.86);
  const drawerTranslate = () => drawerX.interpolate({ inputRange: [0, drawerWidth()], outputRange: [0, drawerWidth()] });
  const animateDrawer = (open: boolean) => {
    if (reduceMotion()) drawerX.set(open ? drawerWidth() : 0);
    else drawerX.timing(open ? drawerWidth() : 0, { duration: 200, easing: "easeOut" });
  };
  effect(() => {
    if (wide()) { drawer.set(false); return; } // a window made wide shows the sidebar itself: nothing is left open for Escape or a narrow window
    const open = drawer();
    // Opening the sidebar is leaving the composer: hide the keyboard, as native apps do.
    if (open) Keyboard.dismiss();
    // A touch screen shows the sidebar as a sheet, which slides itself; the swipe that opened it starts over.
    if (touch) { if (!open) drawerX.set(0); return; }
    clearTimeout(drawerHideTimer);
    if (open) drawerVisible.set(true);
    else drawerHideTimer = setTimeout(() => drawerVisible.set(false), reduceMotion() ? 0 : 200);
    animateDrawer(open);
  });
  /** A swipe toward the edge on the phone sidebar's sheet closes it. */
  const sheetPanX = createAnimatedValue(0);
  const finishDrawerPan = (e: { cancelled: boolean; translation: { x: number } }) => {
    const wasOpen = untracked(drawer);
    const next = e.cancelled ? wasOpen : wasOpen ? e.translation.x > -45 : e.translation.x > 45;
    drawerDragging.set(false);
    if (next === wasOpen) animateDrawer(next);
    else drawer.set(next);
  };
  const sidebarOpen = signal(true);
  const setSidebarOpen = (open: boolean) => {
    if (open === untracked(sidebarOpen)) return;
    if (!reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(200, "easeInEaseOut"));
    sidebarOpen.set(open);
  };
  const help = signal(false);
  // The pages: the channel at the bottom, what the sidebar, a link or settings opened above it.
  const nav = createNavStack<Route>([CHANNEL]);
  const top = () => { const r = nav.routes(); return r[r.length - 1]; };
  // Any page change (settings, a task, back) takes the keyboard down with the input it served.
  let lastTop: Route | undefined;
  effect(() => { const t = top(); if (lastTop !== undefined && t !== lastTop) Keyboard.dismiss(); lastTop = t; });
  const onChannel = () => nav.routes().length === 1;
  /** The project the root page is narrowed to, or null for the workbench. Same view, same composer. */
  const scope = signal<string | null>(null);
  /** The workbench shows its overview or the conversation; the one picked last comes back at the next start. */
  const home = signal<"overview" | "chat">("overview");
  let homePicked = false;
  void Storage.getItem(KEYS.home).then((v) => { if (v === "chat" && !homePicked) home.set("chat"); });
  const showHome = (v: "overview" | "chat") => { homePicked = true; home.set(v); };
  const projectTab = signal<ProjectTab>("chat");
  /** The root page shows a conversation: the main one, or the project's. */
  const chatView = () => (scope() ? projectTab() === "chat" : home() === "chat");
  const chatOpen = () => onChannel() && chatView();
  /** Brings the conversation of the current scope to the front. */
  const toChat = () => { if (!untracked(onChannel)) nav.popToRoot(); if (untracked(scope)) projectTab.set("chat"); else showHome("chat"); };
  effect(() => { const r = top(); readerAt.set(r.name === "task" ? `task:${r.id}` : r.name === "channel" ? `channel:${scope() ?? ""}` : r.name); });
  const scoped = () => { const slug = scope(); return slug ? channels.list().find((c) => c.slug === slug) : undefined; };
  const openScope = (slug: string | null, tab: ProjectTab = "chat") => { drawer.set(false); nav.popToRoot(); projectTab.set(tab); setScope(slug); };
  // a channel's history beyond what this device holds; what is said there arrives live like the main chat's
  type ChannelFeed = { slug: string | null; events: HubEvent[]; /** The server has earlier ones. */ more?: boolean; state: "loading" | "ready" | "failed" };
  const channelFeed = signal<ChannelFeed>({ slug: null, events: [], state: "ready" });
  let feedReads = 0;
  const readChannel = async (slug: string | null, size: number) => {
    const mine = ++feedReads;
    if (untracked(channelFeed).slug !== slug) channelFeed.set({ slug, events: [], state: slug ? "loading" : "ready" });
    if (!slug) return;
    const r = await hub.api("GET", `/api/channels/feed?slug=${encodeURIComponent(slug)}&limit=${size}`).catch(() => null);
    if (mine !== feedReads) return;
    if (r?.ok && Array.isArray(r.data.events)) {
      const read = r.data.events as HubEvent[], had = untracked(channelFeed);
      // added to what is there: the newest page alone would take the oldest messages from under the reader, one for each new one
      const further = !!had.events.length && !!read.length && had.events[0].ts < read[0].ts;
      channelFeed.set({ slug, events: merge(had.events, read), more: further ? had.more : r.data.more === true, state: "ready" });
    }
    else channelFeed.update((f) => ({ ...f, state: r?.status === 404 ? "ready" : "failed" })); // 404: the server has no such project yet, so nothing was said there
  };
  /** Shows a page over the channel, in place of the one shown (the sidebar's pages are siblings). */
  const show = (...routes: Route[]) => { drawer.set(false); nav.setRoutes([CHANNEL, ...routes]); };
  /** A task a page or a message links to: on top of that page (back returns to it), in place of another task. */
  const openTask = (id: string) => {
    drawer.set(false);
    const rs = untracked(nav.routes);
    nav.setRoutes([...(rs[rs.length - 1].name === "task" ? rs.slice(0, -1) : rs), { name: "task", id }]);
  };
  setTaskLink(openTask);
  const repos = computed(() => { const m = new Map<string, string>(); for (const e of props.hub.events()) reposIn(`${e.text}\n${(e.options ?? []).join("\n")}`, m); return m; });
  setKnownRepos(repos);
  setTaskState((id) => { const s = props.hub.status(); return [...(s?.active ?? []), ...(s?.recent ?? [])].find((t) => t.id === id)?.state ?? (s?.active?.some((t) => t.id === id) ? "active" : undefined); });
  /** A card being scrolled to (picked from the sidebar, a notification): entering the channel leaves the scroll to it. */
  let jumping: string | null = null;
  // Entering the channel (first load, back from a task or settings) shows the latest messages.
  effect(() => { if (chatOpen() && !jumping) { atEnd.set(true); unseen.set(0); toEnd(); } });
  const draft = signal("");
  const replyTo = signal<string | null>(null);
  /** What the reply answers, for the chip ("Kai：nsh #812 主要修的是…"); none for a decision (its id says it). */
  const replyNote = signal<string | null>(null);
  const focused = signal(false);
  const inputHeight = signal(28);
  /** What is being written elsewhere: the workbench ("") and every project keep their own words, reply and files. */
  const written = new Map<string, { text: string; ref: string | null; note: string | null; files: Attachment[] }>();
  function setScope(slug: string | null) {
    const from = untracked(scope);
    if (from === slug) return;
    if (untracked(speech) !== "off") stopDictation(true); // what was heard is in the draft
    written.set(from ?? "", { text: untracked(draft), ref: untracked(replyTo), note: untracked(replyNote), files: untracked(attachments) });
    const w = written.get(slug ?? "");
    scope.set(slug);
    draft.set(w?.text ?? "");
    caret = null; // it was the other conversation's
    replyTo.set(w?.ref ?? null);
    replyNote.set(w?.note ?? null);
    attachments.set(w?.files ?? []);
    viewing.set(null);
    attachNote.set(null);
    if (!w?.text) inputHeight.set(28);
  }
  const outbox = signal<Outgoing[]>([]);
  const delivered = signal<Outgoing[]>([]);
  const atEnd = signal(true);
  /** The channel's head (name, goal, actions) has scrolled under the bar. */
  const headPassed = signal(false);
  const unseen = signal(0);
  const chosen = signal<string | null>(null);

  // The server can accept a message even when the POST response is lost (e.g. iOS
  // suspends the app). A streamed/replayed event is also a delivery receipt.
  effect(() => {
    const receipts = new Set(hub.events().filter((e) => e.kind === "owner").map((e) => e.client_id));
    const pending = untracked(outbox);
    const remaining = pending.filter((o) => !receipts.has(o.id));
    if (remaining.length !== pending.length) outbox.set(remaining);
  });

  /** The timeline: the hub's events and the messages on their way. */
  const shown = computed(() => {
    const slug = scope();
    const outgoing = outbox().filter((o) => (o.channel ?? null) === slug).map((o) => ({
      id: o.id, ts: o.ts, from: "owner", kind: "owner" as const, text: o.text, ref: o.ref ?? undefined, channel: o.channel,
      attachments: o.files.length ? o.files.map((f) => f.preview) : undefined,
    }));
    if (slug) {
      const ch = untracked(scoped);
      const refs = scoped()?.refs ?? ch?.items.filter((i) => i.kind !== "report").map((i) => i.id) ?? [];
      return merge(channelDigest(merge(channelFeed().events, hub.events()), refs, slug, Infinity), outgoing);
    }
    return merge(hub.events().filter((e) => !e.thread && !e.channel && !(e.kind === "system" && e.text.startsWith("⚙️ 设置已更新"))), outgoing);
  });
  // one answer state for every view: the owner may answer a card in the main chat that a channel also shows
  const answered = computed(() => {
    const here = shown(), held = hub.events(), done = answeredIds(merge(held, here)), open = hub.status()?.decisions, from = held[0]?.ts;
    // of a card older than what this device holds the answer may be missing, one given in the main chat: the hub lists every open card
    if (open && scope()) for (const e of here) if (isAsk(e) && (!from || e.ts < from) && !open.some((d) => d.id === e.ref)) done.add(e.ref!);
    return done;
  });
  // every view's pending replies, not just this one's: the sidebar lists cards from all channels
  const answeredAll = computed(() => answeredIds([...hub.events(), ...[...outbox(), ...delivered()].map((o) => ({ id: o.id, ts: o.ts, from: "owner", kind: "owner" as const, text: o.text, ref: o.ref ?? undefined }))]));
  /** The newest Markdown report in this conversation, and when its message was sent. */
  const latestDoc = computed((): (DocRef & { ts: string }) | null => {
    const list = shown();
    for (let i = list.length - 1; i >= 0; i--) {
      const path = [...(list[i].attachments ?? [])].reverse().find(isDoc);
      if (path) return { src: mediaUrl(hub.cfg.url, hub.cfg.token, path), name: attachmentName(path), ts: list[i].ts };
    }
    return null;
  });
  // a different hub or a sign-out starts with no reports kept from the last one
  cleanup(clearDocCache);
  const readerWide = signal(false);
  /** The width beside the navigation sidebar: the page's room. */
  const chatRoom = () => windowSize().width - (wide() && sidebarOpen() ? size.sidebar : 0);
  /**
   * macOS, wide: the chat floats as a pane of clear Liquid Glass inset from the window's edges, on the window's glass (the
   * sidebar material), with no fill of its own, a faint hairline rim drawing its edge, and no shadow (a shadow under a
   * see-through pane is a mask the window server redraws on every frame of a resize).
   */
  // The same card with the sidebar folded away, inset on its left too, so its bar and title do not move.
  const floating = () => desktopChrome && wide();
  /** A desktop window's header: the page bar shares one row with the window controls and the sidebar's header. */
  const macHead = () => desktopChrome && wide();
  // Windows draws its caption buttons a full title bar tall in the window's corner: on the floating card they move into
  // its header (a pane inset and its 1 pt rim in from the top and right), so their hover fill stays inside the card.
  if (platform.os === "windows" && hasWindow) {
    effect(() => {
      const inset = floating() ? sidebarInset + 1 : 0;
      currentWindow().set({ titleBar: { style: "hidden", height: size.bar, ...(inset ? { controlsOffset: { x: inset, y: inset } } : {}) } });
    });
  }
  const shownDoc = () => { const d = reading(); return d && d.at === readerAt() ? d : null; };
  dialogLayer(() => !!shownDoc(), () => reading.set(null));
  /** Every report the team attached to a message (main chat, channels and tasks), newest first, for the Reports page. */
  const allReports = computed(() => recentDocs(hub.events(), Date.now(), Infinity).map((d) => ({ src: mediaUrl(hub.cfg.url, hub.cfg.token, d.path), name: d.name, ts: d.ts })));
  const toggleReaderWide = () => { if (!reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut")); readerWide.set(!untracked(readerWide)); };
  // Shift+Esc maximizes or restores the open reader dialog
  keymap.bind("shift+escape", () => { if (!touch && untracked(shownDoc)) toggleReaderWide(); }, { when: "always" });
  const readerPane = () => {
    const d = shownDoc();
    if (!d) return null;
    return <DocPane mode="dialog" doc={d} wide={!touch} expanded={readerWide()} onExpand={toggleReaderWide} onClose={() => reading.set(null)} />;
  };
  /** The messages on screen, as the list last reported them, and the view they were in. */
  const visibleMessages = signal<{ scope: string | null; events: HubEvent[] }>({ scope: null, events: [] });
  let readTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(readTimer));
  effect(() => {
    clearTimeout(readTimer);
    if (!reads.loaded() || lifecycle() !== "active") return;
    const route = top();
    if (chatOpen()) {
      const slug = scope();
      // At the end the newest row is on screen: the whole view is read once it stayed there a moment (after the
      // entry's "new messages" divider is placed). The list reports its viewable rows by index only, so a channel
      // with as many rows as the view before reports nothing new; this doesn't wait for that report.
      if (atEnd()) {
        shown();
        readTimer = setTimeout(() => {
          if (untracked(atEnd) && untracked(chatOpen) && untracked(scope) === slug && untracked(lifecycle) === "active") reads.read(untracked(shown) as HubEvent[]);
        }, 300);
        return;
      }
      // Reading is top-down: everything at or above the newest row on screen counts as read, so rows the
      // reader scrolled past don't pop back as unread later. Rows reported in another view say nothing about this one.
      const v = visibleMessages();
      const seen = v.scope === slug ? v.events : [];
      const newest = seen.reduce((ts, e) => (e.ts > ts ? e.ts : ts), "");
      reads.read(newest ? untracked(shown).filter((e) => e.ts <= newest) as HubEvent[] : seen);
    }
    else if (route.name === "task") { hub.events(); reads.ref(route.id); }
  });
  // "以下为新消息": above the first unread message when entering a view, from the one read record the
  // main chat and every channel share; fixed for the visit so reading on doesn't move it.
  const divider = signal<string | null | undefined>(undefined);
  let dividerScope: string | null | undefined;
  effect(() => {
    const slug = scope();
    if (!hub.loaded() || !reads.loaded()) return;
    if (slug && !scoped()) return;
    if (dividerScope === slug && untracked(divider) !== undefined) return;
    dividerScope = slug;
    divider.set(untracked(shown).find((e) => e.kind !== "owner" && !isRead(e, untracked(reads.state)))?.id ?? null);
  });
  // List diffs its items by identity: rebuilt rows would read as all replaced on every new message,
  // losing their measurements and the reader's place. Reuse each row while its event is the same.
  type TimelineRow = Row | { key: string; unread: true } | { key: string; more: number; asks?: boolean } | { key: string; head: string };
  /** The newest messages shown; older ones wait behind 「加载更早的消息」 so the list stays short. */
  const PAGE = 200;
  const limit = signal(PAGE);
  // read again when something happened there and when the reader asks for more; a read that failed, once the connection is back
  effect(() => { scoped()?.last_activity; const slug = scope(), size = limit(); untracked(() => void readChannel(slug, size)); });
  effect(() => { if (hub.conn() === "live" && untracked(channelFeed).state === "failed") untracked(() => void readChannel(scope(), limit())); });
  let built = new Map<string, TimelineRow>();
  let timelineWindow = createTimelineWindow(PAGE);
  const UNREAD: TimelineRow = { key: "unread", unread: true };
  const timeline = computed((): TimelineRow[] => {
    const d = divider();
    const next = new Map<string, TimelineRow>();
    const out: TimelineRow[] = [];
    const all = shown();
    const hidden = timelineWindow.update(all, hub.loaded(), limit(), untracked(atEnd) && untracked(chatOpen));
    // a channel's head stays the first row, above any older history still to load, so its name, goal and actions are always at the top
    const slug = scope();
    if (slug) {
      const key = `head:${slug}`;
      const head = built.get(key) ?? { key, head: slug };
      next.set(key, head);
      out.push(head);
    }
    const asks = !!slug && !!channelFeed().more; // the server has earlier ones than those
    if (hidden || asks) {
      const old = built.get("more");
      const more = old && "more" in old && old.more === hidden && old.asks === asks ? old : { key: "more", more: hidden, asks };
      next.set("more", more);
      out.push(more);
    }
    for (const row of rows(hidden ? all.slice(hidden) : all)) {
      if ("event" in row && row.event.id === d) out.push(UNREAD);
      const old = built.get(row.key);
      const keep = old && ("event" in row ? "event" in old && old.event === row.event : "day" in old);
      const r = keep ? old : row;
      next.set(r.key, r);
      out.push(r);
    }
    built = next;
    return out;
  });
  const pending = computed(() => asksOf(hub.events()).filter((e) => !answered().has(e.ref!)));
  /** The badge and the tray count the hub's open cards, as the sidebar does (see badge.ts). */
  const waitingCount = computed(() => badgeCount(hub.status(), answeredAll(), pending().length));
  /** The pending asks of the conversation on screen: a key or a bare "A" never answers a card of another project. */
  const asksHere = computed(() => (scope() ? asksOf(shown()).filter((e) => !answered().has(e.ref!)) : pending()));
  /** The pending ask the keys act on: the one picked (J / K, the sidebar), else the newest. */
  const target = computed(() => {
    const p = asksHere();
    const c = chosen();
    return p.find((e) => e.ref === c)?.ref ?? p[p.length - 1]?.ref ?? null;
  });
  const proposalSelection = new Map<string, Signal<Set<string>>>();
  let scroller: ListRef | undefined;
  let composer: InputRef | undefined;

  let count = 0;
  const toEnd = (animated = false) => setTimeout(() => scroller?.scrollToEnd({ animated }), 40);
  // Switching between the main chat and a channel (or channel to channel) is entering too: start at the latest message.
  effect(() => { scope(); if (untracked(chatOpen) && !jumping) { atEnd.set(true); unseen.set(0); toEnd(); } });
  // A channel's history arrives after the switch; land on its end unless the reader has scrolled up meanwhile.
  effect(() => { channelFeed(); if (untracked(atEnd) && !jumping) toEnd(); });
  // The list follows its end by itself (alignment="bottom"); scrolled further up than AT_END, it stays put and this counts what came below.
  const AT_END = 24;
  // Only others' messages count: the owner's own send is followed by the status above the composer, and its
  // local copy and the hub's echo would otherwise count twice.
  const incoming = (since = "") => shown().reduce((n, e) => n + (e.kind === "owner" || e.ts < since ? 0 : 1), 0);
  let oldest = "";
  effect(() => {
    const grew = incoming(oldest) > count; // earlier ones the reader asked for are not new
    oldest = shown()[0]?.ts ?? "";
    count = incoming();
    if (grew && !untracked(atEnd)) unseen.update((u) => u + 1);
  });
  /** What the floating composer covers at the bottom of the timeline. */
  const composerHeight = signal(0);
  const beamDuration = 1500;
  /** Messages sent from the composer; while one can still be recalled or is on its way, the light keeps circling. */
  const composerSent = new Set<string>();
  const sweeps = signal<number[]>([]);
  /** The shader's clock time the light has faded out by: far away while busy. */
  const sweepUntil = signal(1e6);
  let sweepId = 0;
  let sweepStart = 0;
  let sweepTimer: ReturnType<typeof setTimeout>;
  cleanup(() => clearTimeout(sweepTimer));
  // Keep every explicit timeline jump short, including off-screen decision cards.
  // Stage the target one viewport away, let recycled rows lay out, then use the
  // platform's smooth scroll for the final screen instead of traversing the history.
  let firstVisibleRow = -1;
  let lastVisibleRow = -1;
  let timelineHeight = 600;
  let jumpVersion = 0;
  const cancelJump = () => { jumpVersion++; };
  cleanup(cancelJump);
  function scrollTimeline(index: number, end = false) {
    const list = scroller;
    if (!list || index < 0) return;
    const version = ++jumpVersion;
    const animated = !reduceMotion();
    const finish = () => {
      if (version !== jumpVersion || scroller !== list) return;
      if (end) list.scrollToEnd({ animated });
      else list.scrollToIndex({ index, viewOffset: 24, animated });
    };
    // Out of sight (or unknown), never animate across the history: the glide is decoration with a fixed
    // duration, so stage the target one viewport away without animation, re-stage while row measuring
    // moves it, and only then glide the last screen.
    const far = firstVisibleRow < 0 || index < firstVisibleRow - 1 || index > lastVisibleRow + 1;
    if (!animated || !far) { finish(); return; }
    const direction = end || index > lastVisibleRow ? 1 : -1;
    const stage = () => list.scrollToIndex({
      index, viewPosition: end ? 1 : 0,
      viewOffset: (end ? 0 : 24) + direction * timelineHeight,
      animated: false,
    });
    let tries = 0;
    const settle = () => {
      if (version !== jumpVersion || scroller !== list) return;
      // Staged, the target sits about one viewport past the visible rows.
      const span = lastVisibleRow - firstVisibleRow + 1;
      const near = direction > 0 ? index - lastVisibleRow <= span + 2 : firstVisibleRow - index <= span + 2;
      if (near || ++tries >= 4) { finish(); return; }
      stage();
      requestAnimationFrame(() => requestAnimationFrame(settle));
    };
    stage();
    requestAnimationFrame(() => requestAnimationFrame(settle));
  }
  const jumpToEnd = () => {
    unseen.set(0);
    scrollTimeline(untracked(timeline).length - 1, true);
  };
  // another channel is another conversation: its own window, its own page of history, opened at its latest
  let windowScope: string | null = null;
  effect(() => {
    const slug = scope();
    if (slug === windowScope) return;
    windowScope = slug;
    timelineWindow = createTimelineWindow(PAGE);
    built = new Map();
    limit.set(PAGE);
    headPassed.set(false);
    atEnd.set(true); unseen.set(0); count = untracked(() => incoming()); toEnd();
  });
  // Pages whose head has scrolled under the bar, which then carries a compact title instead; back at the head it unfolds.
  const taskFolds = signal<Record<string, Folded | null>>({});
  const taskActs = signal<Record<string, TaskActs | null>>({});
  const actsOf = (r: Route): TaskActs | null => (r.name === "task" ? taskActs()[r.id] ?? null : null);
  /** A task's Done and Cancel, as the bar's other small buttons. */
  const TaskActButtons = (p: { acts: TaskActs }) => (
    <If when={!p.acts.busy} else={<Text style={{ fontSize: 13, color: colors.muted, paddingHorizontal: 6 }}>{L("Working…", "处理中…")}</Text>}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: macHead() ? 4 : 6 }}>
        <IconButton testID="finish-task" size={macHead() ? "sm" : undefined} label={L("Done", "完成")} icon="check" onPress={() => p.acts.finish()} />
        <IconButton testID="cancel-task" size={macHead() ? "sm" : undefined} label={L("Cancel task", "取消任务")} icon="close" onPress={() => p.acts.cancel()} />
      </View>
    </If>
  );
  const folded = (r: Route): Folded | null => {
    if (r.name === "task") return taskFolds()[r.id] ?? null;
    if (r !== CHANNEL || !headPassed() || !scope() || !chatView()) return null;
    const c = scoped();
    return { title: c?.name ?? scope()!, detail: c?.goal ?? "", reveal: () => scrollTimeline(0) };
  };

  /** The composer is at the foot of the workbench and of a project's conversation, not under a project's other tabs. */
  const composerShown = () => !scope() || chatView();
  const compose = () => { if (!untracked(composerShown)) toChat(); composer?.focus(); };
  const reply = (ref: string, note?: string) => {
    replyNote.set(note ?? null);
    replyTo.set(ref);
    if (!untracked(onChannel) || !untracked(composerShown)) toChat();
    composer?.focus();
  };

  // A message reads as sent at once but leaves a few seconds later, so 撤回 (or Mod+Z) can still take it back.
  const UNDO_MS = hub.testTimers?.undoMs ?? 5000;
  const holds = new Map<string, ReturnType<typeof setTimeout>>();
  /** The message the floating send status follows, sent while the reader was up in the history. */
  const statusId = signal<string | null>(null);
  let statusTimer: ReturnType<typeof setTimeout>;
  cleanup(() => clearTimeout(statusTimer));
  const sendStatus = computed((): SendState | null => {
    const id = statusId();
    if (!id) return null;
    const o = outbox().find((x) => x.id === id);
    return !o ? "sent" : o.state === "failed" ? "failed" : "sending";
  });
  effect(() => {
    const st = sendStatus();
    if (st === "sent" || st === "failed") {
      const id = untracked(statusId);
      clearTimeout(statusTimer);
      statusTimer = setTimeout(() => { if (untracked(statusId) === id) statusId.set(null); }, SEND_STATUS_MS);
    }
  });
  // Back at the end, the message itself is in sight.
  effect(() => { if (atEnd()) untracked(() => statusId.set(null)); });
  function send(text: string, ref: string | null, id = `local:${crypto.randomUUID()}`, files: Attachment[] = [], silent = false) {
    const ts = sentAt(untracked(shown));
    const channel = untracked(scope) ?? undefined;
    outbox.update((o) => [...o.filter((x) => x.id !== id), { id, ts, text, ref, files, state: "held", channel }]);
    // answering a card is a quiet act: the reader stays where the card is. Reading further up, the
    // reader stays too, and a status above the composer follows the message from sending to sent.
    if (!silent) {
      if (!untracked(chatOpen)) toChat(); // said from the overview: the conversation opens on it
      // The list follows its end in the same frame; no glide on top, which would hold the message back.
      else if (untracked(atEnd)) { cancelJump(); unseen.set(0); toEnd(); }
      else { clearTimeout(statusTimer); statusId.set(id); }
    }
    holds.set(id, setTimeout(() => { holds.delete(id); void deliver(id); }, UNDO_MS));
  }
  function deliverHeld() {
    return [...holds].map(([id, hold]) => {
      clearTimeout(hold);
      holds.delete(id);
      return deliver(id);
    });
  }
  // Leaving the app must not strand a message that already looks sent.
  effect(() => {
    if (lifecycle() !== "active") deliverHeld();
  });
  // An update restarts the app: what looks sent leaves first, and what is being typed comes back.
  async function restartToUpdate() {
    await Promise.allSettled(deliverHeld());
    const all = new Map([...written].map(([slug, w]) => [slug, w.text] as const)).set(untracked(scope) ?? "", draft()); // what stands here now, also when it is nothing
    const kept = [...all].filter(([, text]) => text);
    if (kept.length) await Storage.setItem(KEYS.drafts, JSON.stringify(kept));
    await updates.install();
    await Storage.removeItem(KEYS.drafts); // the install failed: this run still holds the draft
  }
  const restore = (slug: string, text: string) => {
    if (slug !== (untracked(scope) ?? "")) { if (!written.get(slug)?.text) written.set(slug, { ref: null, note: null, files: [], ...written.get(slug), text }); }
    else if (!untracked(draft)) draft.set(text);
  };
  void Storage.getItem(KEYS.drafts).then((v) => {
    if (!v) return;
    for (const [slug, text] of JSON.parse(v) as [string, string][]) restore(slug, text);
    void Storage.removeItem(KEYS.drafts);
  });
  void Storage.getItem(KEYS.draft).then((v) => { if (v) { restore("", v); void Storage.removeItem(KEYS.draft); } }); // left by a version before 1.2.1605
  function undo(id?: string) {
    const o = id ? outbox().find((x) => x.id === id) : [...outbox()].reverse().find((x) => x.state === "held");
    if (!o || !holds.has(o.id)) return false;
    if (untracked(statusId) === o.id) statusId.set(null);
    clearTimeout(holds.get(o.id));
    holds.delete(o.id);
    outbox.update((list) => list.filter((x) => x.id !== o.id));
    if (!/^[DLP]-[A-Z]?\d{4,} \S+$/.test(o.text) || o.ref || o.files.length) {
      if ((o.channel ?? null) !== untracked(scope)) openScope(o.channel ?? null); // back to where it was said
      draft.set([o.text, untracked(draft)].filter(Boolean).join("\n"));
      replyNote.set(null);
      replyTo.set(o.ref);
      attachments.update((a) => [...o.files, ...a]);
      composer?.focus();
    }
    return true;
  }
  async function deliver(id: string) {
    const o = outbox().find((x) => x.id === id);
    if (!o || o.state === "sending") return;
    const { text, ref, files, channel } = o;
    outbox.update((l) => l.map((x) => (x.id === id ? { ...x, state: "sending" } : x)));
    try {
      markSent(await hub.send(text, ref, files, false, id, channel));
      delivered.update((d) => [...d.slice(-50), o]); // until the hub's own event arrives
      outbox.update((o) => o.filter((x) => x.id !== id));
    } catch {
      outbox.update((o) => o.map((x) => (x.id === id ? { ...x, state: "failed" } : x)));
    }
  }
  // Commands: a draft of "/<query>" lists the built-in and saved commands; Return runs the first one.
  const slash = () => slashQuery(draft());
  /** The list shows: not under a dialog, the sidebar or another page, whose keys it would take. */
  const commandsOpen = () => slash() != null && onChannel() && composerShown() && !drawer() && !layers().length;
  const commands = () => { const q = slash(); return q == null ? [] : commandItems(settings.view(), q).slice(0, 8); };
  /** The command Return runs: Up and Down move it, a new query starts it over at the first. */
  const cmdSel = signal(0);
  effect(() => { slash(); cmdSel.set(0); });
  const pickedCommand = () => commands()[Math.min(cmdSel(), commands().length - 1)];
  effect(() => { if (slash() != null && !untracked(settings.view)) settings.load(); });
  function runCommand(c: CommandItem) {
    draft.set("");
    inputHeight.set(28);
    if (c.action === "update-fleet") void updateAllMachines(hub);
    else if (c.text) void send(c.text, null);
  }

  function submit() {
    if (speech() !== "off") stopDictation(true);
    if (slash() != null && commands().length && !attachments().length) return runCommand(pickedCommand()!);
    const v = draft().trim();
    const files = attachments();
    if (!v && !files.length) return;
    // A bare choice ("1", "B", "1,3", "全部") answers the decision the keyboard is on, never becomes a new task.
    const r = replyTo() ?? (!files.length && /^([1-9](\s*[,，]\s*[1-9])*|[A-Za-z]|全部|都不要)$/.test(v) ? target() : null);
    draft.set("");
    replyTo.set(null);
    attachments.set([]);
    viewing.set(null);
    attachNote.set(null);
    inputHeight.set(28);
    const id = `local:${crypto.randomUUID()}`;
    composerSent.add(id);
    send(v, r, id, files, !!r && !untracked(chatOpen)); // an answer from the overview leaves the owner there
  }

  // Images the owner attaches: pasted, dropped on the window, or picked.
  const { list: attachments, note: attachNote, attach, unattach: dropAttachment, attachUris, paste } = createAttachments();
  /** The attached images (pasted text files are not paged through as images). */
  const imageAttachments = () => attachments().filter((a) => a.type !== "text/markdown");
  /** The thumbnail whose full-size view is open; it pages through every attached image. */
  const viewing = signal<string | null>(null);
  const viewingIndex = () => Math.max(0, imageAttachments().findIndex((a) => a.id === viewing()));
  // A file drag over the window: null when none, else the offered files (empty until the shell reports them).
  const dropping = signal<string[] | null>(null);
  function unattach(id: string) {
    if (viewing() === id) viewing.set(null);
    dropAttachment(id);
  }
  async function pickImages() {
    try {
      const picked = await Picker.pickImages({ multiple: true, limit: 10 });
      for (const p of picked) attach(p.file, p.file.name, true);
    } catch {
      attachNote.set(L("Can’t pick images on this device", "这台设备上不能选择图片"));
    }
    composer?.focus();
  }
  // Dictation (语音输入): nsh-extra's Speech, which uses the system recognizer in the native apps and
  // the browser's speech recognition on the web. Its words land in the composer where the caret was
  // (or at the end), live as they are heard; nothing is sent. Where it is unavailable, there is no button.
  const canDictate = signal(false);
  const speech = signal<"off" | "on" | "stopping">("off");
  /** The light circles the composer as long as something is under way: dictation, or a sent message not yet delivered. */
  const busy = computed(() => {
    if (speech() === "on") return true;
    const here = scope() ?? null;
    return outbox().some((o) => composerSent.has(o.id) && (o.state === "held" || o.state === "sending") && (o.channel ?? null) === here);
  });
  effect(() => {
    const on = busy() && !reduceMotion();
    untracked(() => {
      const lit = sweeps().length > 0;
      if (on) {
        clearTimeout(sweepTimer);
        sweepUntil.set(1e6);
        if (!lit) { sweepStart = Date.now(); sweeps.set([++sweepId]); }
        return;
      }
      if (!lit || sweepUntil() < 1e6) return;
      for (const id of composerSent) if (!outbox().some((o) => o.id === id && (o.state === "held" || o.state === "sending"))) composerSent.delete(id);
      // Finish fading from where the light is now, and never cut short its first lap.
      const now = (Date.now() - sweepStart) / 1000;
      const until = Math.max(now + 0.18 * beamDuration / 1000, beamDuration / 1000);
      sweepUntil.set(until);
      sweepTimer = setTimeout(() => sweeps.set([]), (until - now) * 1000);
    });
  });
  let session: SpeechSession | null = null;
  void Speech.available()
    .catch(() => false)
    .then((ok) => canDictate.set(ok));
  let caret: { start: number; end: number } | null = null;
  let before = "";
  let after = "";
  let dictated = ""; // the draft as dictation last left it: anything else is the owner typing
  /** The recognizer's language: the device's Chinese, else Mandarin (the team is written to in Chinese). */
  const speechLang = () => {
    const l = String(locale() ?? "");
    return /^zh\b/i.test(l) ? l : "zh-CN";
  };
  const speechError = (e: string) =>
    e === "not-allowed" || e === "service-not-allowed" ? (platform.os === "web" ? L("No microphone permission. Allow the microphone in your browser settings.", "没有麦克风权限，请在浏览器设置里允许使用麦克风") : L("No microphone or speech recognition permission. Allow it in System Settings.", "没有麦克风或语音识别权限，请在系统设置里允许"))
      : e === "no-speech" ? L("Didn’t hear anything", "没有听到声音")
      : e === "audio-capture" ? L("No microphone found", "找不到麦克风")
      : e === "network" ? L("Speech recognition needs a network connection", "语音识别需要联网")
      : e === "language-not-supported" ? L("This device doesn’t support Chinese speech recognition", "这台设备不支持中文语音识别")
      : e === "unavailable" ? L("Voice input isn’t available on this device", "这台设备不能语音输入")
      : L("Voice input failed", "语音输入出错了");
  /** The whole transcript so far (final and still-being-heard words). */
  const heard = (text: string) => {
    if (untracked(speech) === "off") return;
    const words = text.trim();
    // a space between Latin words, none in Chinese
    const gap = /[A-Za-z0-9.,!?;:]$/.test(before) && /^[A-Za-z0-9]/.test(words) ? " " : "";
    const head = before + gap + words;
    dictated = head + after;
    draft.set(dictated);
    composer?.setSelection(head.length, head.length);
  };
  const ended = (error?: string | null) => {
    if (untracked(speech) === "off") return;
    speech.set("off");
    if (error) attachNote.set(speechError(error));
  };
  function startDictation() {
    const v = draft();
    const start = Math.min(caret?.start ?? v.length, v.length);
    const end = Math.min(Math.max(caret?.end ?? v.length, start), v.length);
    before = v.slice(0, start);
    after = v.slice(end);
    dictated = v;
    attachNote.set(null);
    speech.set("on");
    try {
      const s = Speech.start({ lang: speechLang() });
      session = s;
      s.on("result", (r) => session === s && heard(r.text));
      s.on("end", (e) => {
        if (session !== s) return;
        session = null;
        ended(e.error);
      });
    } catch {
      session = null;
      speech.set("off");
      attachNote.set(L("Couldn’t start voice input", "无法开始语音输入"));
    }
  }
  /** Stop listening: the words still being heard arrive first, unless `drop` (the draft was sent or edited). */
  function stopDictation(drop = false) {
    if (drop) {
      speech.set("off");
      if (session) { const s = session; session = null; s.abort(); }
    } else {
      speech.set("stopping");
      session?.stop();
    }
  }
  /** The mic / stop button: start, stop (keeping the words), and if the recognizer hangs while finishing, a second press ends it. */
  const toggleDictation = () => (speech() === "off" ? startDictation() : stopDictation(speech() === "stopping"));
  cleanup(() => {
    if (untracked(speech) !== "off") stopDictation(true);
  });

  const canSend = () => !!draft().trim() || attachments().length > 0;
  const compactComposer = () => !focused() && !draft() && !attachments().length && !replyTo() && speech() === "off";
  const answer = (ref: string, c: string) => {
    clearNotification(ref);
    return send(`${ref} ${c}`, null, undefined, [], true);
  };

  function pick(ref: string) {
    drawer.set(false);
    // set before the channel comes back: entering it would otherwise scroll to the latest messages, over this card
    jumping = ref;
    atEnd.set(false);
    const back = !untracked(chatOpen);
    if (untracked(scope) && !untracked(shown).some((e) => e.ref === ref)) setScope(null);
    toChat();
    chosen.set(ref);
    clearNotification(ref);
    // back from another page the channel lays out first
    setTimeout(() => toCard(ref, 4), back ? 120 : 0);
  }
  /** Virtualized cards can be off screen; locate the row by identity instead of measuring a view. */
  function toCard(ref: string, tries: number) {
    const card = asksOf(shown()).find((e) => e.ref === ref);
    const at = card ? shown().indexOf(card) : -1;
    if (at >= 0 && shown().length - at > untracked(limit)) limit.set(shown().length - at); // older than the page: show it
    const index = timeline().findIndex((row) => "event" in row && row.event.id === card?.id);
    if (index >= 0 && scroller) {
      scrollTimeline(index);
      if (jumping === ref) jumping = null;
    } else if (tries > 0 && !scroller) {
      setTimeout(() => toCard(ref, tries - 1), 80);
    } else {
      if (jumping === ref) jumping = null;
      if (pending().some((e) => e.ref === ref)) reply(ref);
    }
  }

  // Opened from a notification (`?ref=`), or one clicked while the app is open: show that event.
  let openRef = props.openRef ?? null;
  effect(() => {
    const loaded = hub.loaded();
    if (!openRef || !loaded) return;
    const ref = openRef;
    openRef = null;
    setTimeout(() => pick(ref), 300);
  });
  if (host.available()) {
    host.on("open", (p) => {
      const ref = (p as { ref?: string | null } | null)?.ref;
      if (ref) setTimeout(() => pick(ref), 50);
    });
  }
  // The app's badge and the page's title count the decisions waiting. iOS needs the permission, so it follows that too.
  effect(() => {
    const n = waitingCount();
    push.info();
    if (hub.loaded()) setBadge(n);
  });
  if (systemNotifications()) {
    // A press can start the app; before the timeline loads the effect above opens it.
    cleanup(Notifications.on("press", ({ id }) => {
      if (id.startsWith("noob:")) return;
      if (untracked(hub.loaded)) setTimeout(() => pick(id), 50);
      else openRef = id;
    }));
    if (phonePush) {
      // In front the app shows a card itself; only the test from the settings has nothing else to be seen by.
      phonePush.setForegroundPresentation({ banner: false, list: false, sound: false, badge: false });
      phonePush.setForegroundPresentation({ banner: true, list: true, sound: false, badge: false }, { threadId: "test" });
      cleanup(phonePush.on("press", ({ payload }) => {
        const ref = (payload as { ref?: unknown } | null)?.ref;
        if (typeof ref !== "string") return;
        if (untracked(hub.loaded)) setTimeout(() => pick(ref), 50);
        else openRef = ref;
      }));
    }
    // Back in the app: the owner may have changed the permission in the system's settings.
    effect(() => {
      if (lifecycle() === "active") void push.refresh();
    });
    // While the app is not in front, what would reach a browser as Web Push shows as a system notification.
    let latest: string | null = null;
    effect(() => {
      const evs = hub.events();
      if (!hub.loaded()) return;
      const last = evs[evs.length - 1]?.ts ?? "";
      if (latest === null) {
        latest = last;
        return;
      }
      const since: string = latest;
      const fresh = evs.filter((e) => e.ts > since);
      if (!fresh.length) return;
      latest = last;
      if (untracked(lifecycle) === "active" || !untracked(push.info)?.subscribed || untracked(push.remote) === "on") return;
      void hub.api("GET", "/api/settings").then((r) => {
        const prefs = (r.data.current as { notify_prefs?: NotifyRules } | undefined)?.notify_prefs ?? {};
        // Waking from sleep can bring many: the latest few say enough, the badge counts the rest.
        for (const e of fresh.slice(-5)) {
          const note = notificationFor(e, { ...prefs, lang: lang() });
          if (!note) continue;
          const id = e.ref ?? `noob:${e.kind}`;
          showing.add(id);
          void Notifications.show({ id, ...note, silent: true }); // Noob is quiet: the notification alone, no sound
        }
      });
    });
    // Answered, here or on another device: the notification has done its job.
    const gone = new Set<string>(); // the iPhone shows pushes this run knows nothing of: each answered card is taken back once
    effect(() => {
      const done = answered();
      for (const id of phonePush ? done : [...showing]) {
        if (!done.has(id) || gone.has(id)) continue;
        if (phonePush) gone.add(id);
        closeNotification(id);
      }
    });
  }
  // A new decision while the app is open: a quiet toast and a short vibration.
  const toast = signal<{ ref: string; text: string } | null>(null);
  let known: Set<string> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(toastTimer));
  effect(() => {
    const asks = pending();
    if (!hub.loaded()) return;
    if (!known) {
      known = new Set(asks.map((e) => e.ref!));
      return;
    }
    const fresh = asks.filter((e) => !known!.has(e.ref!));
    for (const e of asks) known.add(e.ref!);
    if (!fresh.length) return;
    const e = fresh[fresh.length - 1];
    toast.set({ ref: e.ref!, text: e.text.split("\n")[0].replace(/[*`]/g, "").slice(0, 80) });
    hostCall("vibrate");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.set(null), 6000);
  });
  /** J / K: the next or the previous pending ask, scrolled into view. */
  function step(by: number) {
    const p = untracked(asksHere).length ? untracked(asksHere) : untracked(pending); // none here: the next one anywhere
    if (!p.length) return;
    const at = p.findIndex((e) => e.ref === target());
    const next = p[Math.max(0, Math.min(p.length - 1, (at < 0 ? p.length - 1 : at) + by))];
    pick(next.ref!);
  }
  function choose(n: number) {
    const ref = target();
    const e = asksHere().find((x) => x.ref === ref);
    if (!e || !onChannel() || !composerShown()) return;
    const c = choicesOf(e)[n];
    if (c) answer(e.ref!, c);
  }
  const openTeam = () => {
    if (untracked(top).name === "team") { drawer.set(false); nav.popToRoot(); }
    else show({ name: "team" });
  };
  /** Settings at one of its sections: beside the others on a wide window, a page of its own on a phone. */
  const openSettings = (section?: string) => {
    if (section) settings.tab.set(section as SettingsTab);
    show({ name: "team" }, ...(section && !untracked(wide) ? [section === "notify" ? { name: "notify" } as const : { name: "settings", section: section as PhoneSection } as const] : []));
  };
  const openPlace = (p: Place) => (p === "workbench" ? openScope(null) : show({ name: p }));
  /** What the pages in app/pages/ get from here. */
  const desk: Desk = {
    hub, wide, settings, skills,
    projects: { list: channels.list, error: channels.error, load: channels.load, unread: channels.unread, save: channels.save },
    open: (r) => (r.name === "task" ? openTask(r.id) : nav.push(r)),
    back: () => { nav.pop(); },
    top: () => top().name,
    openProject: openScope,
    openChat: () => { openScope(null); showHome("chat"); },
    openSettings,
    rich: (text, report) => <Rich text={text} report={report} />,
    card: (event) => <Message bare hub={hub} event={event} answered={answeredAll} target={target} onAnswer={answer} onReply={reply} selection={proposalSelection} />,
    waiting: () => {
      const s = hub.status(), done = answeredAll(), asks = pending();
      if (!s) return asks.map((event) => ({ id: event.ref!, event }));
      return s.decisions.filter((d) => isWaiting(d) && !done.has(d.id)).map((d) => ({ id: d.id, question: d.question, task: d.task, event: asks.find((e) => e.ref === d.id) }));
    },
    answer,
    sending: () => outbox().filter((o) => !o.channel && (o.ref || /^[DLP]-/.test(o.text))).map((o) => ({ id: o.id, text: o.text, failed: o.state === "failed" })),
    undo,
    resend: (id) => void deliver(id),
    fleetUpdate: { line: () => fleetLine(hub), run: () => void updateAllMachines(hub) },
  };
  // The tray menu counts the decisions waiting and opens the one the keys act on, or the team settings.
  effect(() => props.onTray?.({ pending: waitingCount(), review: () => { const ref = untracked(target) ?? untracked(pending).at(-1)?.ref; if (ref) pick(ref); }, settings: openTeam }));
  cleanup(() => props.onTray?.(null));
  // The application menu runs the same commands as the keys below (and names their keystrokes).
  effect(() => props.onMenu?.({
    sidebar: sidebarOpen(),
    pending: waitingCount(),
    settings: openTeam,
    toggleSidebar: () => setSidebarOpen(!untracked(sidebarOpen)),
    go: openPlace,
    tasks: () => show({ name: "tasks" }),
    next: () => step(1),
    previous: () => step(-1),
    reply: () => { const ref = untracked(target); if (ref) reply(ref); },
    bottom: jumpToEnd,
    compose,
    shortcuts: () => help.set(true),
  }));
  cleanup(() => props.onMenu?.(null));

  // Shortcuts. Single keys never fire while typing (`notEditing`).
  keymap.bind("mod+enter", () => { if (onChannel() && composerShown()) submit(); }, { when: "always" }); // never words that are out of sight
  keymap.bind("mod+k", compose, { when: "always" });
  // Mod+Z recalls a held message only while the draft is empty and one is held; otherwise the key stays with the
  // composer, whose own undo / redo must keep working.
  effect(() => {
    if (draft() || !outbox().some((o) => o.state === "held")) return;
    const off = keymap.bind("mod+z", () => { undo(); }, { when: "always" });
    cleanup(off);
  });
  keymap.bind("mod+,", openTeam, { when: "always" });
  keymap.bind("mod+b", () => setSidebarOpen(!untracked(sidebarOpen)), { when: "always" });
  keymap.bind("mod+shift+l", toggleTheme, { when: "always" });
  keymap.bind(
    {
      "/": compose,
      "shift+/": () => help.set(!untracked(help)),
      j: () => step(1),
      k: () => step(-1),
      r: () => target() && reply(target()!),
      g: jumpToEnd,
      "shift+g": jumpToEnd,
      ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i + 1), () => choose(i)])),
    },
    { when: "notEditing" },
  );
  // The same moves with Alt work while typing, so the cursor never has to leave the composer.
  keymap.bind(
    {
      "alt+j": () => step(1),
      "alt+k": () => step(-1),
      "alt+r": () => target() && reply(target()!),
      "alt+g": jumpToEnd,
      ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`alt+${i + 1}`, () => choose(i)])),
    },
    { when: "always" },
  );
  // Escape is NSH's: it closes the newest menu, alert or dialog, else leaves the focused field, else goes back a page. A
  // binding takes the key from all of them, so there is one only for what NSH does not do by itself.
  effect(() => {
    const bind = (run: () => void, when: "always" | "notEditing" = "always") => cleanup(keymap.bind("escape", run, { when }));
    const top = layers().at(-1);
    if (top) { if (top.appCloses && top.close) bind(top.close); }
    else if (commandsOpen()) return; // the command list has its own
    else if (drawer()) bind(() => drawer.set(false));
    else if (onChannel() && composerShown() && replyTo()) bind(() => replyTo.set(null));
    else if (touch) { // with a hardware keyboard, which leaves neither a field nor a page by itself
      bind(() => Keyboard.dismiss());
      if (nav.routes().length > 1) bind(() => nav.pop(), "notEditing");
    }
  });

  const sidebar = (inDrawer: boolean) => (
    <Sidebar
      onRestart={() => void restartToUpdate()}
      hub={hub}
      place={() => { const r = nav.routes()[1]; return r ? PLACE_OF[r.name] ?? null : scope() ? null : "workbench"; }}
      onPlace={openPlace}
      waits={waitingCount}
      proposals={skills.pending}
      task={() => { const t = top(); return t.name === "task" ? t.id : null; }}
      onTask={(id) => show({ name: "task", id })}
      onSettings={openTeam}
      channels={channels}
      channel={() => (nav.routes().length === 1 ? scope() : null)}
      onChannel={(slug) => openScope(slug)}
      onClose={inDrawer ? () => drawer.set(false) : undefined}
      chrome={!inDrawer}
      onCollapse={inDrawer ? undefined : () => setSidebarOpen(false)}
      unread={() => reads.main().length}
      onReadAll={reads.all}
    />
  );
  // Only a touchscreen swipes the sidebar in: a pan handler takes every mouse press on the web,
  // so dragging over a message would select nothing.
  const swipeDrawer = () => touch && !wide() && !drawer();
  /** The conversation's list, and the pills over its end. */
  const Timeline = () => {
    cleanup(() => { scroller = undefined; firstVisibleRow = lastVisibleRow = -1; });
    return (
    <>
    <List
      testID="timeline"
      each={timeline()}
      viewabilityConfig={{ minimumViewTime: 300 }}
      onViewableItemsChange={({ viewableItems }) => {
        firstVisibleRow = viewableItems.reduce((m, t) => Math.min(m, t.index ?? Infinity), Infinity);
        lastVisibleRow = viewableItems.reduce((m, t) => Math.max(m, t.index ?? -1), -1);
        visibleMessages.set({ scope: untracked(scope), events: viewableItems.flatMap((t) => "event" in t.item ? [t.item.event] : []) });
      }}
      alignment="bottom"
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: AT_END }}
      estimatedItemSize={120}
      contentStyle={{ paddingTop: wide() ? 24 : 12, paddingBottom: composerHeight() + 16 }}
      keyExtractor={(row) => row.key}
      ref={(r) => { scroller = r; }}
      onLayout={({ bounds }) => { timelineHeight = Math.max(1, bounds.size.height); }}
      onTouchStartCapture={() => {
        cancelJump();
        if ((platform.os === "ios" || platform.os === "macos") && focused()) composer?.blur();
      }}
      style={{ flex: 1 }}
      scrollEventThrottle={100}
      keyboardShouldPersistTaps="handled"
      onScroll={(ev) => {
        const end = ev.contentSize.height - ev.offset.y - ev.size.height <= AT_END;
        if (end !== untracked(atEnd)) atEnd.set(end);
        if (end) unseen.set(0);
        const passed = ev.offset.y > (wide() ? 24 : 12) + CHANNEL_HEAD;
        if (passed !== untracked(headPassed)) headPassed.set(passed);
      }}
      empty={() => <View style={{ width: "100%", maxWidth: size.column + gutter() * 2, alignSelf: "center", paddingHorizontal: gutter(), paddingTop: wide() ? 24 : 12, paddingBottom: composerHeight() + 16 }}>
        <If when={!hub.loaded()}>
          <View style={{ alignItems: "center", paddingTop: 120, gap: 14 }}>
            <Spinner size={22} tint={colors.muted} />
            <Text style={{ fontSize: 15, color: colors.muted }}>{L("Loading the conversation…", "正在载入对话…")}</Text>
          </View>
        </If>
        <If when={hub.loaded() && shown().length === 0}>
          <View style={{ alignItems: "center", paddingTop: wide() ? 120 : 64, paddingBottom: 32, gap: 12 }}>
            <Mark size={44} />
            <Text style={{ fontSize: 30, fontWeight: "600", color: colors.text, letterSpacing: -0.4 }}>{greeting()}</Text>
            <Text style={{ fontSize: 16, lineHeight: 24, color: colors.muted, textAlign: "center" }}>{L("Noob works in the background. What needs you appears here.", "Noob 在后台工作。需要你拍板的事会出现在这里。")}</Text>
            <If when={!touch}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 }}>
                <Kbd keys="/" />
                <Text style={{ fontSize: 14, color: colors.faint }}>{L("Start typing", "开始输入")}</Text>
                <View style={{ width: 12 }} />
                <Kbd keys="?" />
                <Text style={{ fontSize: 14, color: colors.faint }}>{L("All shortcuts", "全部快捷键")}</Text>
              </View>
            </If>
          </View>
        </If>
      </View>}
    >
      {(item) => (
        <View style={{ width: "100%", maxWidth: size.column + gutter() * 2, alignSelf: "center", paddingHorizontal: gutter() }}>
        <Each of={[item()]} key={(r) => r.key}>
          {(r) => {
            const row = r();
            if ("head" in row) {
              return (
                <View>
                  <ChannelHeader channels={channels} slug={row.head} />
                  <If when={channelFeed().state === "failed"}>
                    <View style={{ paddingTop: 16 }}><Problem testID="channel-failed" text={L("Couldn’t load the earlier messages", "更早的消息没读出来")} again={() => readChannel(untracked(scope), untracked(limit))} /></View>
                  </If>
                  <If when={channelFeed().state === "loading" && shown().length === 0}>
                    <Text testID="channel-loading" style={{ paddingVertical: 16, fontSize: 14, color: colors.muted }}>{L("Loading…", "读取中…")}</Text>
                  </If>
                  <If when={channelFeed().state === "ready" && shown().length === 0}>
                    <View testID="channel-empty" style={{ gap: 6, paddingVertical: 16 }}>
                      <Text style={{ fontSize: 16, fontWeight: "600", color: colors.text }}>{L(`This is the start of ${scoped()?.name ?? row.head}`, `这里是「${scoped()?.name ?? row.head}」的开始`)}</Text>
                      <Text style={{ fontSize: 14, lineHeight: 21, color: colors.muted }}>{L("This project’s results and decisions land here. What you say here stays with the project, out of the main chat.", "这个项目的结果和决策会出现在这里。在这里说的话只留在项目里，不进主对话。")}</Text>
                    </View>
                  </If>
                </View>
              );
            }
            if ("more" in row) {
              return (
                <View style={{ alignItems: "center", marginTop: 16, marginBottom: 4 }}>
                  <Button testID="timeline-more" label={row.asks ? L("Load earlier messages", "加载更早的消息") : L(`Load earlier messages (${row.more})`, `加载更早的消息（还有 ${row.more} 条）`)} variant="secondary" onPress={() => limit.set(untracked(limit) + PAGE)} />
                </View>
              );
            }
            if ("unread" in row) {
              return (
                <View testID="unread" style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 16, marginBottom: 4 }}>
                  <View style={{ flex: 1, height: 1, backgroundColor: alpha(colors.danger, 0.14) }} />
                  <Text style={{ fontSize: 12, fontWeight: "500", color: alpha(colors.danger, 0.8) }}>{L("New messages", "以下为新消息")}</Text>
                  <View style={{ flex: 1, height: 1, backgroundColor: alpha(colors.danger, 0.14) }} />
                </View>
              );
            }
            if ("day" in row) {
              return (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 24, marginBottom: 8 }}>
                  <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
                  <Text style={{ fontSize: 13, fontWeight: "500", color: colors.faint }}>{dayLabel(row.day)}</Text>
                  <View style={{ flex: 1, height: 1, backgroundColor: colors.line }} />
                </View>
              );
            }
            const arriving = timelineWindow.takeArrival(row.event.id) && !reduceMotion();
            if (row.event.kind === "owner") {
              const out = () => outbox().find((o) => o.id === row.event.id);
              // Just sent: readable in its place from the first frame, with only a small settle. Fading in, or rising from
              // behind the composer, leaves an empty gap where the message should be: it looks like lag.
              const sent = arriving && untracked(out) !== undefined;
              const entrance = arriving ? createMotion({
                enter: sent
                  ? { keyframes: { translateY: [10, 0], scale: [0.97, 1] }, duration: 160, easing: "easeOut" }
                  : { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" },
              }) : undefined;
              return <View testID={sent ? "sent-entrance" : undefined} style={[entrance?.style ?? null, { transformOrigin: "right bottom" }]}><OwnerBubble hub={hub} event={row.event} out={out()} onRetry={() => void deliver(row.event.id)} onRecall={() => undo(row.event.id)} onRef={pick} /></View>;
            }
            const entrance = arriving ? createMotion({
              enter: { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" },
            }) : undefined;
            return (
              <View style={entrance?.style}>
                <Message
                  hub={hub}
                  event={row.event}
                  answered={answered}
                  target={target}
                  among={shown}
                  onAnswer={answer}
                  onReply={reply}
                  onSay={(ref, line, note) => { if (untracked(speech) !== "off") stopDictation(true); reply(ref, note); draft.update((now) => under(now, line)); }}
                  selection={proposalSelection}
                  taskRef
                  unread={() => reads.loaded() && !isRead(row.event, reads.state())}
                  onToggleRead={() => reads.toggle(row.event)}
                />
              </View>
            );
          }}
        </Each>
        </View>
      )}
    </List>

    <If when={!atEnd() && shown().length > 0}>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: composerHeight() + 4, paddingVertical: 4, alignItems: "center", pointerEvents: "box-none" }}>
        <View
          role="button"
          accessibilityLabel={L("Back to bottom", "回到底部")}
          onPress={jumpToEnd}
          hoverStyle={{ opacity: 0.92 }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            height: 38,
            paddingHorizontal: 16,
            ...glass(unseen() ? colors.accentFill : colors.surface, 19),
            backgroundColor: platform.os === "linux" || (platform.os === "android" && Number(platform.version) < 31)
              ? (unseen() ? colors.accentFill : colors.surface)
              : (unseen() ? alpha(colors.accentFill, 0.85) : alpha(colors.surface, 0.25)),
            borderWidth: platform.os === "ios" || platform.os === "macos" ? 0 : 1,
            boxShadow: "0 4px 16px rgba(0,0,0,0.08)",
          }}
        >
          <Icon name="arrow-down" size={15} tint={unseen() ? colors.onAccent : colors.text} />
          <Text style={{ fontSize: 14, fontWeight: "600", color: unseen() ? colors.onAccent : colors.text }}>
            {unseen() ? L(`${unseen()} new messages`, `${unseen()} 条新消息`) : L("Back to bottom", "回到底部")}
          </Text>
          <If when={!touch}>
            <Text style={{ fontSize: 12, color: unseen() ? alpha(colors.onAccent, 0.7) : colors.faint }}>G</Text>
          </If>
        </View>
      </View>
    </If>

    {/* No "Sending…": the hold before delivery is ours (it keeps Undo open), so only the outcome shows. */}
    <If when={sendStatus() && sendStatus() !== "sending"}>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: composerHeight() + (!atEnd() && shown().length > 0 ? 50 : 4), paddingVertical: 4, alignItems: "center", pointerEvents: "none" }}>
        <SendStatusPill state={sendStatus()!} />
      </View>
    </If>
    </>
    );
  };
  const HomeTabs = () => (
    <Segmented value={home()} onChange={(v) => { showHome(v); void Storage.setItem(KEYS.home, v); }} size="small"
      options={[{ value: "overview", label: L("Overview", "总览") }, { value: "chat", label: L("Chat", "对话"), count: home() !== "chat" && reads.main().length ? reads.main().length : undefined }]} />
  );
  const ProjectTabs = () => (
    <Segmented value={projectTab()} onChange={projectTab.set} size="small"
      options={[{ value: "chat", label: L("Activity", "动态") }, { value: "tasks", label: L("Tasks", "任务") }, { value: "about", label: L("About", "资料") }]} />
  );
  /** The root page: the workbench or one project, over the composer. */
  const channelPage = () => (
    <View style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
      <View testID="channel-swipe" pan={swipeDrawer() ? { x: drawerX } : undefined}
        onPanStart={swipeDrawer() ? () => { Keyboard.dismiss(); drawerDragging.set(true); } : undefined}
        onPanEnd={swipeDrawer() ? finishDrawerPan : undefined}
        style={{ flex: 1, backgroundColor: floating() ? "transparent" : colors.background, paddingBottom: keyboardFrame().height }}>
          <View
            testID="composer-area"
            style={{ flex: 1 }}
          >
            <If when={(systemHeader || !wide()) && scope()}>
              <View testID="project-tabs" style={{ paddingHorizontal: gutter(), paddingTop: 8, paddingBottom: 6, borderBottomWidth: 0.5, borderBottomColor: surfaceEdge() }}><ProjectTabs /></View>
            </If>
            <If when={chatView()} else={
              <If when={scope()} else={<Workbench desk={desk} foot={composerHeight} />}>
                {(slug) => <If when={projectTab() === "tasks"} else={<ProjectAbout desk={desk} slug={slug()} />}><ProjectTasks desk={desk} slug={slug()} /></If>}
              </If>
            }>
              <Timeline />
            </If>

          {/* The composer floats over the timeline, which scrolls on under its glass. */}
          <View
            onLayout={({ bounds }) => composerHeight.set(bounds.size.height)}
            style={{ visibility: composerShown() ? "visible" : "hidden", position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: wide() ? 32 : 10, paddingTop: 4, paddingBottom: keyboardFrame().height > 0 ? 8 : Math.max(12, safeArea().bottom + 8), pointerEvents: "box-none" }}
          >
            <View style={{ width: "100%", maxWidth: size.column, alignSelf: "center", gap: 8, pointerEvents: "box-none" }}>
              <If when={hub.conn() === "blocked"}>
                <View style={{ gap: 6, paddingHorizontal: 14, paddingVertical: 10, ...noticeGlass(radius.inset) }}>
                  <Text style={{ fontSize: 14, color: colors.danger }}>
                    {L(`This device's public IP ${hub.blockedIp()} isn't on the Worker's allow-list (HUB_ALLOW_IPS). Add it under Settings › IP allow-list on a device that can connect (or on the host); Noob reconnects by itself.`,
                      `这台设备的出口 IP ${hub.blockedIp()} 不在允许名单（HUB_ALLOW_IPS）里。在能连上的设备的 设置 › IP 白名单 里把它加进去（或在主机上加），Noob 会自动重连。`)}
                  </Text>
                  <View style={{ flexDirection: "row" }}>
                    <Button label={L("Copy IP", "复制 IP")} onPress={() => void Clipboard.writeText(hub.blockedIp())} />
                  </View>
                </View>
              </If>
              <If when={hub.conn() === "offline" || hub.conn() === "unauthorized"}>
                {/* A floating pill of glass, like 回到底部 and 已发送 above it, so the notices over the timeline read as one set. */}
                <View
                  testID="connection-notice"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    alignSelf: "center",
                    maxWidth: "100%",
                    gap: 8,
                    minHeight: 38,
                    paddingLeft: 16,
                    paddingRight: hub.conn() === "unauthorized" ? 4 : 16,
                    paddingVertical: 4,
                    ...noticeGlass(19),
                  }}
                >
                  <If when={hub.conn() === "offline"}><Spinner size={12} tint={colors.warn} /></If>
                  <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: "500", color: hub.conn() === "unauthorized" ? colors.danger : colors.warn }}>
                    {hub.conn() === "unauthorized" ? L("Your session expired. Please sign in again.", "登录已过期，请重新登录。") : L("Lost connection to Noob. Reconnecting…", "与 Noob 的连接断开了，正在自动重连…")}
                  </Text>
                  <If when={hub.conn() === "unauthorized"}>
                    <Button size="sm" label={L("Sign in again", "重新登录")} variant="danger" onPress={props.onConnection} />
                  </If>
                </View>
              </If>
              <If when={commandsOpen()}>
                <CommandList
                  items={commands()}
                  selected={commands().indexOf(pickedCommand()!)}
                  touch={touch}
                  onHover={(i) => cmdSel.set(i)}
                  onMove={(d) => { const n = untracked(commands).length; if (n) cmdSel.set((untracked(cmdSel) + d + n) % n); }}
                  onRun={(c) => runCommand(c)}
                  onClose={() => draft.set("")}
                  onManage={() => { draft.set(""); openTeam(); }}
                />
              </If>
              <View
                style={{
                  flexDirection: "column",
                  alignItems: "stretch",
                  overflow: "hidden",
                  gap: 6,
                  paddingTop: compactComposer() ? 4 : 12,
                  paddingBottom: compactComposer() ? 4 : (touch ? 44 : 36) + 14,
                  paddingLeft: 18,
                  paddingRight: 8,
                  ...composerGlass(focused()),
                  // The compact outline and its round controls share a center: radius + 4pt inset.
                  ...(compactComposer() ? { borderRadius: corner.composerCompact } : {}),
                  ...(dropping() && onChannel() && composerShown() ? { borderColor: colors.accent, borderStyle: "dashed" as const } : {}),
                }}
              >
                <Each of={sweeps()}>
                  {() => (
                    <Shader
                      testID="composer-sweep"
                      source={composerBeam}
                      uniforms={{ radius: compactComposer() ? corner.composerCompact : corner.composer, tint: colors.info, duration: beamDuration / 1000, until: sweepUntil() }}
                      style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, pointerEvents: "none" }}
                    />
                  )}
                </Each>
                <If when={replyTo()}>
                  {(ref) => (
                    <View testID="reply-chip" style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", maxWidth: "100%", height: 30, paddingLeft: 10, paddingRight: 4, borderRadius: 8, backgroundColor: tints.accent }}>
                      <Text style={{ ...chipText, flexShrink: 1, numberOfLines: 1, fontSize: 14, fontWeight: "500", color: colors.accent }}>{firstLine(replyNote() ?? shown().findLast((e) => e.ref === ref())?.text ?? ref()).replace(/\s+/g, " ").trim()}</Text>
                      <View
                        onPress={() => replyTo.set(null)}
                        role="button"
                        accessibilityLabel={L("Cancel reply", "取消回复")}
                        tooltip={<Tooltip label={L("Cancel reply", "取消回复")} shortcut="Esc" />}
                        hoverStyle={hovered()}
                        style={{ width: 24, height: 24, borderRadius: 6, alignItems: "center", justifyContent: "center" }}
                      >
                        <Icon name="close" size={13} tint={colors.accent} />
                      </View>
                    </View>
                  )}
                </If>
                <If when={attachments().length}>
                  <>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 }}>
                      <Each of={attachments()} key={(a) => a.id}>
                        {(a) => (
                          <View testID="attachment" style={{ width: 64, height: 64 }}>
                            <If when={a().type === "text/markdown"} else={
                              <View
                                role="button"
                                accessibilityLabel={L(`View ${a().name}`, `查看 ${a().name}`)}
                                onPress={() => viewing.set(a().id)}
                                style={{ width: 64, height: 64, cursor: "pointer" }}
                              >
                                <Image
                                  src={a().preview}
                                  style={{ width: 64, height: 64, borderRadius: radius.inset, backgroundColor: colors.inset, objectFit: "cover" }}
                                />
                              </View>
                            }>
                              <PastedDoc name={a().name} size={64} />
                            </If>
                            <View
                              testID="remove-attachment"
                              role="button"
                              accessibilityLabel={L(`Remove ${a().name}`, `移除 ${a().name}`)}
                              tooltip={touch ? undefined : <Tooltip label={L("Remove", "移除")} />}
                              onPress={() => unattach(a().id)}
                              hoverStyle={{ opacity: 0.85 }}
                              style={{
                                position: "absolute", top: -6, right: -6, width: 22, height: 22, borderRadius: 11,
                                alignItems: "center", justifyContent: "center",
                                backgroundColor: colors.text,
                              }}
                            >
                              <Icon name="close" size={10} tint={colors.background} />
                            </View>
                          </View>
                        )}
                      </Each>
                    </View>
                    <Dialog
                      open={viewing() != null}
                      animation="fade"
                      onOpenChange={({ open }) => !open && viewing.set(null)}
                      {...viewerDialog()}
                    >
                      <If when={viewing() != null}>
                        <ImagePager urls={imageAttachments().map((a) => a.preview)} start={viewingIndex} onClose={() => viewing.set(null)} />
                      </If>
                    </Dialog>
                  </>
                </If>
                <If when={attachNote()}>
                  {(note) => <Text testID="attach-note" style={{ fontSize: 13, color: colors.danger }}>{note()}</Text>}
                </If>
                <Input
                  autoComplete="off"
                  testID="composer"
                  ref={(r) => (composer = r)}
                  multiline
                  submitBehavior={touch ? "newline" : "submit"}
                  onSubmit={submit}
                  value={draft()}
                  onChange={({ value }) => {
                    draft.set(value);
                    if (untracked(speech) !== "off" && value !== dictated) stopDictation(true);
                  }}
                  onSelectionChange={({ start, end }) => (caret = { start, end })}
                  pasteBehavior="report"
                  onPaste={(e) => paste(e, draft(), caret, (v, at) => {
                    draft.set(v);
                    caret = { start: at, end: at };
                    composer?.setSelection(at);
                  })}
                  onFocus={() => {
                    if (compactComposer() && !reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut", "opacity"));
                    focused.set(true);
                  }}
                  onBlur={() => {
                    if (!draft() && !attachments().length && !replyTo() && !reduceMotion()) LayoutAnimation.configureNext(LayoutAnimation.create(180, "easeInEaseOut", "opacity"));
                    focused.set(false);
                  }}
                  // the text's height, plus the 2 + 2 of padding below, or the last line scrolls under the bottom edge
                  onContentSizeChange={({ size: s }) => inputHeight.set(Math.min(220, Math.max(28, s.height + 4)))}
                  placeholder={replyTo() ? L(`Reply to ${replyTo()}…`, `回复 ${replyTo()}…`) : scope() ? L(`Message ${scoped()?.name ?? scope()}`, `在「${scoped()?.name ?? scope()}」里说…`) : wide() ? L("Tell Noob what to do, e.g. review the open pull requests", "交代一件事，例如：审查一遍待处理的 PR") : L("Tell Noob what to do…", "交代一件事…")}
                  class={platform.os === "ios" ? "placeholder:text-muted-foreground" : "placeholder:text-faint"}
                  style={{
                    height: compactComposer() ? (touch ? 44 : 36) : inputHeight(),
                    marginLeft: compactComposer() ? (touch ? 44 : 36) - 2 : 0,
                    marginRight: compactComposer() && canDictate() ? (touch ? 44 : 36) + 8 : 0,
                    // desktops: a size under the messages', so the field reads as a field, not as another message
                    // (its line 22 pt, padded to the same 36 pt pill, so the text stays centred on the round buttons)
                    minWidth: 0, fontSize: touch ? size.text : 15, lineHeight: touch ? 24 : 22, color: colors.text,
                    // Windows, compact: the line sits 1.5 pt above the pill's middle, where its font's ink centres on the
                    // round buttons' (measured); other desktops keep an even inset
                    ...(compactComposer() && !touch
                      ? (platform.os === "windows" ? { paddingTop: 5.5, paddingBottom: 8.5 } : { paddingVertical: 7 })
                      : { paddingVertical: compactComposer() ? 10 : 2 }),
                  }}
                />
                {/* Keep the toolbar and its buttons in one place in the tree as the field expands. */}
                <View style={{ position: "absolute", left: compactComposer() ? 12 : 18, right: compactComposer() ? 4 : 8, bottom: compactComposer() ? 4 : 8, flexDirection: "row", alignItems: "center", gap: 8, pointerEvents: "box-none" }}>
                  <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, pointerEvents: "box-none" }}>
                    <View
                      testID="attach"
                      role="button"
                      accessibilityLabel={L("Add image", "添加图片")}
                      tooltip={touch ? undefined : <Tooltip label={L("Add image (or paste or drop)", "添加图片（也可粘贴或拖入）")} />}
                      onPress={() => void pickImages()}
                      hoverStyle={hovered()}
                      style={{ width: touch ? 44 : 36, height: touch ? 44 : 36, marginLeft: -8, borderRadius: touch ? 22 : 18, alignItems: "center", justifyContent: "center" }}
                    >
                      <Icon name="plus" size={touch ? 22 : 18} tint={colors.text} />
                    </View>
                    <If when={speech() !== "off"}>
                      <Text testID="dictating" style={{ fontSize: 13, color: colors.accent, numberOfLines: 1 }}>
                        {speech() === "on" ? L("Listening…", "正在听…") : L("Recognizing…", "正在识别…")}
                      </Text>
                    </If>
                  </View>
                  <If when={canDictate()}>
                    {/* a large round target beside send, unfilled so it does not compete with send; while listening it becomes a red stop in the same place */}
                    <View
                      testID="dictate"
                      role="button"
                      accessibilityLabel={speech() === "off" ? L("Voice input", "语音输入") : L("Stop voice input", "停止语音输入")}
                      accessibilityState={{ selected: speech() !== "off" }}
                      tooltip={touch ? undefined : <Tooltip label={speech() === "off" ? L("Voice input", "语音输入") : L("Stop voice input", "停止语音输入")} />}
                      onPress={toggleDictation}
                      hoverStyle={speech() === "off" ? hovered() : { opacity: 0.9 }}
                      style={{
                        width: touch ? 44 : 36,
                        height: touch ? 44 : 36,
                        borderRadius: touch ? 22 : 18,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: speech() === "off" ? undefined : tints.danger,
                        transitionProperty: "background-color",
                        transitionDuration: 120,
                      }}
                    >
                      <Icon name={speech() === "off" ? "mic" : "stop"} size={speech() === "off" ? (touch ? 22 : 19) : (touch ? 18 : 16)} tint={speech() === "off" ? colors.text : colors.danger} />
                    </View>
                  </If>
                  <If when={!compactComposer()}>
                    <IconButton variant="primary" icon="arrow-up" label={L("Send", "发送")} shortcut="Enter" testID="send" disabled={!canSend()} onPress={submit} />
                  </If>
                </View>
              </View>
            </View>
          </View>
          </View>
      </View>
    </View>
  );
  const gutter = () => (wide() ? 32 : 16);
  const titleOf = (r: Route): string => {
    switch (r.name) {
      case "channel": return scope() ? scoped()?.name ?? scope()! : L("Workbench", "工作台");
      case "team": return L("Settings", "设置");
      case "task": return L(`Task ${r.id}`, `任务 ${r.id}`);
      case "tasks": return L("All tasks", "全部任务");
      case "reports": return L("Reports", "报告");
      case "host": return r.host;
      case "notify": return L("Notifications", "通知");
      case "settings": return phoneSectionTitle(r.section);
      case "automation": { const a = settings.view()?.effective.routines.find((x) => x.name === r.id); return (a && automationTitle(a)) || r.id || L("New automation", "新建自动化"); }
      case "skill": return r.id ? r.id.split("/").pop()! : L("New skill", "新建 Skill");
      case "doc": return r.path.split("/").pop()!.replace(/\.md$/i, "");
      default: return PLACES().find((p) => p[0] === r.name)![1];
    }
  };
  /** The back button's label: the page below. */
  const backTitle = (r: Route | undefined) => (r ? titleOf(r) : "");
  const below = (r: Route) => { const rs = nav.routes(); const i = rs.indexOf(r); return i > 0 ? rs[i - 1] : undefined; };
  /** Beside the navigation a place needs no way back: it was picked there. */
  const isPlace = (r: Route) => wide() && nav.routes().indexOf(r) === 1 && PLACES().some((p) => p[0] === r.name);
  /** From a project to the list of them. The workbench is below that list, not the project left. */
  const toProjects = () => { setScope(null); show({ name: "projects" }); };
  /** A folded page's compact title in its bar: pressing it scrolls back to the head. Centered in two lines in a phone's system header. */
  const FoldedTitle = (p: { folded: Folded; stacked?: boolean }) => (
    <View
      testID="page-title-folded"
      role="button"
      accessibilityLabel={L(`${p.folded.title}, back to the top`, `${p.folded.title}，回到顶部`)}
      onPress={() => p.folded.reveal()}
      style={p.stacked
        // Native header slots are measured at intrinsic width, so a percentage
        // alone cannot constrain them. Reserve 80pt per side for bar controls
        // and their margins, including when an iPad shows the sidebar.
        ? { width: Math.max(0, chatRoom() - 160), minWidth: 0, alignItems: platform.os === "ios" ? "center" : "flex-start", overflow: "hidden" }
        : { flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}
    >
      <Text style={{ ...(p.stacked ? { flexShrink: 1, maxWidth: "100%" } : { flexShrink: 0, maxWidth: "100%" }), minWidth: 0, fontSize: macHead() ? 14 : 16, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{p.folded.title}</Text>
      <If when={p.folded.detail}>
        <Text testID="page-title-detail" style={{ flexShrink: 4, minWidth: 0, maxWidth: "100%", fontSize: p.stacked || macHead() ? 12.5 : 13.5, color: colors.muted, numberOfLines: 1 }}>{p.folded.detail}</Text>
      </If>
    </View>
  );
  /**
   * The pages the floating pane shows the window's material through: the channel, and on Windows the team settings
   * too (over Acrylic). Other pages keep their fill: one opened from a page slides in over the page below it.
   */
  const seeThrough = (route: Route) => floating() && (route === CHANNEL || (platform.os === "windows" && route.name === "team"));
  /** The page header on desktops and the web; phones use the system header. */
  const Bar = (p: { route: Route }) => (
    <View
      desktop={{ windowDrag: true }}
      onTouchStartCapture={() => { if (platform.os === "macos" && focused()) composer?.blur(); }}
      style={{
        // macOS: one row with the traffic lights and the sidebar header, centred a pane inset plus half a 36 pt row from
        // the window's top (the card starts a pane inset and its 1 pt rim below it), whether the sidebar is shown or not.
        height: floating() ? size.bar - 2 * sidebarInset - 1 : size.bar,
        flexDirection: "row",
        alignItems: "center",
        gap: macHead() ? 4 : 6,
        // folded, the card's bar starts after the traffic lights, which sit over its corner
        paddingLeft: floating()
          ? (sidebarOpen() ? 0 : Math.max(0, titleBar().left - sidebarInset - 1)) + 16
          : (wide() && sidebarOpen() ? 0 : hasWindow ? titleBar().left : 0) + (wide() ? 24 : 8),
        // Opening the reader leaves the header geometry intact. macOS: its small buttons sit as far from the pane's
        // edge as from its top and bottom, give or take.
        paddingRight: (hasWindow ? titleBar().right : 0) + (macHead() ? 8 : wide() ? 16 : 8),
        borderBottomWidth: 0.5,
        // In the floating pane a see-through hairline, as the pane's rim, so the glass shows through it too.
        borderBottomColor: floating() ? alpha(colors.text, isDark() ? 0.1 : 0.06) : surfaceEdge(),
        backgroundColor: seeThrough(p.route) ? "transparent" : colors.background,
      }}
    >
      <If when={!wide() && p.route === CHANNEL && !scope()}>
        <IconButton icon="menu" label={L("Menu", "菜单")} onPress={() => drawer.set(true)} />
      </If>
      <If when={wide() && !sidebarOpen()}>
        <IconButton icon="sidebar" size={macHead() ? "sm" : undefined} label={L("Show sidebar", "显示侧栏")} shortcut={keymap.label("mod+b")} onPress={() => setSidebarOpen(true)} />
      </If>
      <If when={p.route === CHANNEL ? (scope() ? PLACES()[1][1] : "") : isPlace(p.route) ? "" : backTitle(below(p.route))}>
        {(to) => (
          <View
            role="button"
            testID="back"
            accessibilityLabel={L(`Back to ${to()}`, `返回${to()}`)}
            onPress={() => { if (p.route === CHANNEL) toProjects(); else nav.pop(); }}
            hoverStyle={hovered()}
            // macOS's header: the small buttons' height and type, its fill inside the bar's row
            style={{ height: touch ? 44 : macHead() ? size.controlSm : 32, flexDirection: "row", alignItems: "center", gap: 2, paddingLeft: macHead() ? 2 : 4, paddingRight: macHead() ? 8 : 10, marginLeft: macHead() ? -6 : 0, borderRadius: macHead() ? corner.icon : radius.control, borderCurve: "continuous" }}
          >
            <Icon name="back" size={macHead() ? 16 : 18} tint={colors.accent} />
            <Text style={{ fontSize: macHead() ? 14 : 15, fontWeight: "500", color: colors.accent, maxWidth: 180, numberOfLines: 1 }}>{to()}</Text>
          </View>
        )}
      </If>
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
        <If when={folded(p.route)} else={
          <If when={wide() || p.route !== CHANNEL || scope()}><Text testID="page-title" role="header" style={{ flexShrink: 1, minWidth: 0, fontSize: macHead() ? 14 : 16, fontWeight: "600", color: colors.text, numberOfLines: 1 }}>{titleOf(p.route)}</Text></If>
        }>
          {(f) => <FoldedTitle folded={f()} />}
        </If>
        <If when={p.route === CHANNEL && (wide() || !scope())}>
          <View testID="root-tabs" style={{ flexShrink: 0, marginLeft: wide() ? 8 : 0, minWidth: wide() ? undefined : 180 }}><If when={scope()} else={<HomeTabs />}><ProjectTabs /></If></View>
        </If>
      </View>
      <If when={actsOf(p.route)}>{(a) => <TaskActButtons acts={a()} />}</If>
      <If when={p.route === CHANNEL && !shownDoc() && latestDoc()}>
        <IconButton icon="document" size={macHead() ? "sm" : undefined} label={L("Reports", "报告")} onPress={() => show({ name: "reports" })} testID="doc-reopen" />
      </If>
      <If when={!wide() && p.route === CHANNEL}>
        <IconButton icon="sliders" label={L("Settings", "设置")} onPress={openTeam} testID="settings-top" />
      </If>
    </View>
  );
  const content = (r: Route) => {
    switch (r.name) {
      case "channel": return channelPage();
      case "task": return <TaskDetail hub={hub} id={r.id} wide={wide()} onSkill={(id) => nav.push({ name: "skill", id })} onFold={(f) => taskFolds.update((m) => ({ ...m, [r.id]: f }))} onActions={(a) => taskActs.update((m) => ({ ...m, [r.id]: a }))} />;
      case "tasks": return <TaskHistory hub={hub} wide={wide()} state={r.state} onTask={openTask} />;
      case "projects": return <ProjectsPage desk={desk} />;
      case "automations": return <AutomationsPage desk={desk} />;
      case "automation": return <AutomationPage desk={desk} id={r.id} />;
      case "skills": return <SkillsPage desk={desk} />;
      case "skill": return <SkillPage desk={desk} id={r.id} />;
      case "machines": return <MachinesPage desk={desk} />;
      case "knowledge": return <KnowledgePage desk={desk} />;
      case "reports": return <ReportsPage docs={allReports()} wide={wide()} width={chatRoom()} onOpen={(d) => reading.set({ src: d.src, name: d.name, at: readerAt() })} />;
      case "host": return <MachineDetail hub={hub} host={r.host} wide={wide()} onTask={openTask} />;
      case "team":
        return (
          <If
            when={wide()}
            else={<PhoneSettings hub={hub} push={push} settings={settings} onOpen={(x) => nav.push(x)} onDisconnect={props.onDisconnect} />}
          >
            <TeamSettings hub={hub} push={push} settings={settings} wide={wide()} onOpen={(r) => nav.push(r)} onConnection={props.onConnection} onDisconnect={props.onDisconnect} />
          </If>
        );
      case "settings": return <PhoneSettingsSection section={r.section} hub={hub} push={push} settings={settings} onOpen={(x) => nav.push(x)} onDisconnect={props.onDisconnect} />;
      case "notify": return <PhoneNotify push={push} settings={settings} />;
      case "doc": return <DocPage desk={desk} path={r.path} />;
    }
  };

  return (
    <View
      testID="drop-window"
      onFileDragEnter={(e?: { uris?: string[] }) => dropping.set(e?.uris ?? [])}
      onFileDragLeave={() => dropping.set(null)}
      onFileDrop={({ uris }) => {
        dropping.set(null);
        // files land in the chat composer: from a page without it, go back to the chat first
        if (!onChannel() || !composerShown()) toChat();
        void attachUris(uris);
      }}
      // macOS and Windows: a tint over the window's material (the sidebar material, Acrylic), which shows through
      // around the floating pane
      style={{ flex: 1, flexDirection: "row", backgroundColor: windowMaterial ? alpha(colors.sidebar, platform.os === "macos" ? 0.6 : 0.93) : colors.sidebar, overflow: "hidden" }}
    >
      <If when={platform.os === "macos" && hasWindow}>
        {/* Liquid Glass over the window's material, behind the sidebar and around the floating pane; tinted enough to read
            as the window's base, so the brighter pane and the selected row's raised capsule stand on it (as Rex's) */}
        <View style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, ...glass(colors.sidebar, 0), backgroundColor: alpha(colors.sidebar, 0.45), borderWidth: 0, boxShadow: "none", pointerEvents: "none" }} />
      </If>
      <If when={wide() && sidebarOpen()}>
        <View onTouchStartCapture={() => { if (platform.os === "macos" && focused()) composer?.blur(); }} style={{ width: size.sidebar, paddingTop: sidebarInset }}>{sidebar(false)}</View>
      </If>
      <If when={!wide() && !touch}>
        <View testID="drawer" pan={drawer() ? { x: drawerX } : undefined} onPanStart={() => { Keyboard.dismiss(); drawerDragging.set(true); }} onPanEnd={finishDrawerPan} style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: drawerWidth(), paddingTop: touch ? safeArea().top : 0, visibility: drawerVisible() || drawerDragging() ? "visible" : "hidden", pointerEvents: drawer() ? "auto" : "none" }}>{sidebar(true)}</View>
      </If>
      <View testID="chat-pane" style={{ flex: 1, minWidth: 0, backgroundColor: colors.background, borderTopLeftRadius: wide() && sidebarOpen() ? 20 : 0, borderBottomLeftRadius: wide() && sidebarOpen() ? 20 : 0, borderCurve: "continuous", borderLeftWidth: !wide() && !touch && (drawer() || drawerDragging()) ? 1 : 0, borderLeftColor: colors.line, overflow: "hidden", translate: [wide() || touch ? 0 : drawerTranslate(), 0], boxShadow: wide() && sidebarOpen() ? "-3px 0 18px rgba(0,0,0,0.08)" : undefined,
        ...(floating() ? { ...paneGlass(), marginLeft: sidebarOpen() ? 0 : sidebarInset } : {}) }}>
      <NavStack state={nav} testID="pages" style={{ flex: 1, minWidth: 0 }}>
        {(route, index) => (
          <NavPage
            testID={`page-${route.name}`}
            // with the sidebar beside it, a page picked there replaces the view at once; only a page opened from a page slides in
            animation={wide() && index() <= 1 ? "none" : "default"}
            title={titleOf(route)}
            header={systemHeader ? undefined : <Bar route={route} />}
            headerBackTitle={backTitle(route)}
            headerLeft={systemHeader && route === CHANNEL && !wide() ? <If when={scope()} else={<IconButton icon="menu" label={L("Menu", "菜单")} onPress={() => drawer.set(true)} />}><IconButton icon="back" label={L("Back to Projects", "返回项目")} onPress={toProjects} testID="back" /></If> : undefined}
            // iOS draws the bar's trailing buttons itself: the channel's gear, a task's Done and Cancel (a lone symbol would press only
            // the first view of headerRight, so a task page must not inherit the channel's gear)
            ios={route === CHANNEL ? { headerLeftSymbol: scope() ? "chevron.left" : "sidebar.left", headerRightSymbol: "gearshape" }
              : actsOf(route) && !actsOf(route)!.busy ? { headerRightItems: [
                { key: "finish-task", symbol: "checkmark", label: L("Done", "完成"), onPress: () => actsOf(route)?.finish() },
                { key: "cancel-task", symbol: "xmark", label: L("Cancel task", "取消任务"), onPress: () => actsOf(route)?.cancel() },
              ] } : undefined}
            headerTitle={
              // phones: a folded page's compact title replaces the system title until its head is back in sight
              systemHeader && folded(route) ? <FoldedTitle folded={folded(route)!} stacked />
                : systemHeader && route === CHANNEL && !scope() ? <View testID="root-tabs" style={{ width: 200 }}><HomeTabs /></View> : undefined
            }
            headerRight={systemHeader && route === CHANNEL ? <View style={{ flexDirection: "row", alignItems: "center" }}><IconButton icon="sliders" label={L("Settings", "设置")} onPress={openTeam} testID="settings-top" /></View>
              : systemHeader && actsOf(route) ? <TaskActButtons acts={actsOf(route)!} /> : undefined}
            // Windows: the page's own opaque fill (the window's color) would hide the Acrylic under the floating pane.
            contentBackground={!(platform.os === "windows" && seeThrough(route))}
            style={{ backgroundColor: seeThrough(route) ? "transparent" : colors.background }}
          >
            {content(route)}
          </NavPage>
        )}
      </NavStack>
      <If when={!wide() && !touch && drawer()}>
        <View testID="drawer-dismiss" role="button" accessibilityLabel={L("Close sidebar", "关闭侧栏")} onPress={() => drawer.set(false)} pan={{ x: drawerX }} onPanStart={() => { Keyboard.dismiss(); drawerDragging.set(true); }} onPanEnd={finishDrawerPan} style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: "rgba(0,0,0,0.08)" }} />
      </If>
      </View>

      {/* A report opened from a message: a dialog over the window, closed with Escape, a press beside it or its close button. */}
      <If when={!touch}>
        <Dialog
          testID="doc-dialog"
          open={!!shownDoc()}
          animation="fade"
          onOpenChange={({ open }) => { if (!open) reading.set(null); }}
          backdropClass="bg-scrim"
          style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: readerWide() ? 0 : 32, pointerEvents: "box-none" }}
        >
          <View testID="doc-side" style={{
            width: readerWide() ? "100%" : Math.min(windowSize().width - 64, READER_WIDTH + 120), height: "100%", maxHeight: readerWide() ? "100%" : 1000,
            borderRadius: readerWide() ? 0 : corner.dialog, borderCurve: "continuous", borderWidth: readerWide() ? 0 : 0.5, borderColor: colors.border,
            backgroundColor: colors.background, overflow: "hidden", boxShadow: readerWide() ? "none" : "0 18px 48px rgba(0,0,0,0.22)",
          }}>
            {readerPane()}
          </View>
        </Dialog>
      </If>

      {/* A touch screen: the sidebar is a sheet from the left edge, the report reader one from the bottom over the chat. */}
      <If when={touch}>
        <Sheet
          side="left"
          open={drawer() && !wide()}
          onOpenChange={({ open }) => { if (!open) drawer.set(false); }}
          backdropClass="bg-scrim"
          popupStyle={{ width: drawerWidth(), paddingTop: safeArea().top, ...drawerGlass() }}
        >
          <View testID="drawer" pan={{ x: sheetPanX }} onPanEnd={(e) => { sheetPanX.set(0); if (!e.cancelled && e.translation.x < -45) drawer.set(false); }} style={{ flex: 1 }}>
            {sidebar(true)}
          </View>
        </Sheet>
        <Sheet
          side="bottom"
          open={!!shownDoc()}
          onOpenChange={({ open }) => { if (!open) reading.set(null) }}
          closeOnSwipe
          backdropClass="bg-scrim"
          popupStyle={{
            height: windowSize().height - safeArea().top - 8, paddingBottom: safeArea().bottom, overflow: "hidden",
            borderTopLeftRadius: corner.sheet, borderTopRightRadius: corner.sheet, borderCurve: "continuous", backgroundColor: colors.background,
          }}
        >
          <View testID="doc-sheet" style={{ flex: 1 }}>{readerPane()}</View>
        </Sheet>
      </If>

      <SettingsToast state={settings.toast} />
      <If when={toast()}>
        {(t) => (
          <Overlay style={{ top: touch ? safeArea().top + 8 : size.bar + 10, left: 0, right: 0, alignItems: "center", paddingHorizontal: 12, pointerEvents: "box-none" }}>
            <ToastStack placement="topCenter" onCancel={() => toast.set(null)}
              motion={reduceMotion() ? { duration: 0 } : undefined}
              style={{ width: "100%", maxWidth: 520 }}>
              <Toast testID="decision-notification" transitionStatus="present" swipeDirection="up"
                accessibilityLabel={L(`New decision ${t().ref}: ${t().text}`, `新决策 ${t().ref}：${t().text}`)}
                onDismissRequest={() => toast.set(null)}
                style={{ width: "100%", flexDirection: "row", alignItems: "flex-start", borderRadius: radius.card,
                  borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
                  boxShadow: "0 4px 16px rgba(0,0,0,0.12)" }}>
                <BaseButton testID="toast" accessibilityLabel={L(`View ${t().ref}`, `查看 ${t().ref}`)}
                  class="focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
                  onPress={() => {
                    const ref = t().ref;
                    toast.set(null);
                    pick(ref);
                  }}
                  style={{ flex: 1, minWidth: 0, minHeight: 44, padding: 12, alignItems: "stretch", gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Indicator status="waiting" />
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: "600", color: colors.muted, numberOfLines: 1 }}>
                      {L(`New decision ${t().ref}`, `新决策 ${t().ref}`)}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 16, color: colors.text, numberOfLines: 2 }}>{shortGitHubRefs(t().text)}</Text>
                </BaseButton>
                <BaseButton testID="dismiss-decision-notification" accessibilityLabel={L("Dismiss notification", "关闭通知")}
                  onPress={() => toast.set(null)} class="focus-visible:ring-2 focus-visible:ring-ring active:opacity-70"
                  style={{ width: 44, height: 44, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                  <Icon name="close" size={16} tint={colors.muted} />
                </BaseButton>
              </Toast>
            </ToastStack>
          </Overlay>
        )}
      </If>

      <HelpSheet open={help()} onClose={() => help.set(false)} />
      <If when={dropping()}>
        {(files) => <DropTarget files={files()} />}
      </If>
    </View>
  );
}

/** What a file drag over the window shows: the whole window becomes the target, saying what the drop will do. */
function DropTarget(props: { files: string[] }) {
  const names = () => props.files.map((u) => { const n = u.split(/[\\/]/).pop() ?? ""; try { return decodeURIComponent(n); } catch { return n; } });
  const images = () => names().filter((n) => imageType(undefined, n)).length;
  const detail = () => {
    const n = names().length;
    if (n === 0) return L("Images are added to the message", "图片会添加到消息中");
    if (images() === 0) return L("Only images can be sent", "只能发送图片");
    if (images() < n) return L(`${images()} of ${n} files are images`, `${n} 个文件中有 ${images()} 张图片`);
    return n === 1 ? names()[0] : L(`${n} images`, `${n} 张图片`);
  };
  const ok = () => names().length === 0 || images() > 0;
  return (
    <View testID="drop-target" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, padding: 12, pointerEvents: "none" }}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, borderRadius: 20, borderCurve: "continuous", borderWidth: 2, borderStyle: "dashed", borderColor: ok() ? colors.accent : colors.faint, backgroundColor: alpha(colors.background, 0.88) }}>
        <View style={{ width: 56, height: 56, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: ok() ? tints.accent : colors.raised }}>
          <Icon name="image" size={28} tint={ok() ? colors.accent : colors.muted} />
        </View>
        <Text style={{ fontSize: 17, fontWeight: "600", color: colors.text }}>{L("Drop to attach", "松开以添加附件")}</Text>
        <Text testID="drop-detail" style={{ fontSize: 14, color: colors.muted, numberOfLines: 1, maxWidth: 360 }}>{detail()}</Text>
      </View>
    </View>
  );
}
