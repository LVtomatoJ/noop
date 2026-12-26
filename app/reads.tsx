// What the owner has read, and the projects' own conversations.
import { signal, Storage, untracked, computed, effect, cleanup } from "nsh";
import { type Channel, sortChannels, channelDigest } from "./channels";
import { KEYS } from "./connect";
import { type ProjectPatch } from "./desk";
import { type HubEvent } from "./hub";
import { type Hub } from "./look";
import { failure } from "./parts";
import { type MessageReadState as ReadState, markRead, unreadEvents, toggleMessageRead } from "./read";

export const HISTORY_PAGE = 50;

/** One event read record, shared by all views on this device. The old chat watermark migrates once. */
export function createMessageReads(hub: Hub) {
  const state = signal<ReadState>({ through: "", ids: [], marked: [] });
  const loaded = signal(false);
  const key = `hub.read:${hub.cfg.url}`;
  let saving = Promise.resolve();
  Promise.all([Storage.getItem(key), Storage.getItem(KEYS.seen), Storage.getItem("hub.markedUnread")]).then(([raw, old, marked]) => {
    let next: ReadState = { through: old ?? "", ids: [], marked: [] };
    try { const marks = JSON.parse(marked ?? "[]"); if (Array.isArray(marks)) next.marked = marks.filter((v: unknown) => typeof v === "string"); } catch {}
    try { const j = JSON.parse(raw ?? "null"); if (j && typeof j.through === "string" && Array.isArray(j.ids)) next = { through: j.through, ids: j.ids.filter((id: unknown) => typeof id === "string"), marked: Array.isArray(j.marked) ? j.marked.filter((v: unknown) => typeof v === "string") : next.marked }; } catch {}
    state.set(next); loaded.set(true);
  });
  const persist = (next: ReadState) => { state.set(next); saving = saving.then(async () => { await Storage.setItem(key, JSON.stringify(next)); await Storage.setItem("hub.markedUnread", JSON.stringify(next.marked ?? [])); }).catch(() => {}); };
  const read = (events: HubEvent[], explicit = false) => {
    if (!untracked(loaded)) return;
    const old = untracked(state);
    const marks = explicit ? (old.marked ?? []).filter((id) => !events.some((e) => e.id === id)) : old.marked;
    const base = marks?.length !== old.marked?.length ? { ...old, marked: marks } : old;
    const next = markRead(base, events);
    if (next !== old) persist(next);
  };
  const unread = computed(() => loaded() ? unreadEvents(hub.events(), state()) : []);
  // the main chat's own: what was said inside a channel is counted on that channel only
  const main = computed(() => unread().filter((e) => !e.channel));
  return { loaded, state, read, unread, main,
    ref: (id: string) => read(untracked(hub.events).filter((e) => e.ref === id), true),
    toggle: (e: HubEvent) => persist(toggleMessageRead(untracked(state), e)),
    all: () => persist({ through: untracked(hub.events).reduce((ts, e) => e.ts > ts ? e.ts : ts, untracked(state).through), ids: [], marked: [] }),
  };
}
export type MessageReads = ReturnType<typeof createMessageReads>;

/** Channel snapshots refresh from pushed task/channel revisions, never on a timer. */
export function createChannels(hub: Hub, reads: MessageReads) {
  const list = signal<Channel[]>([]);
  /** Why the list could not be read; null until the first answer, so an unread list is not taken for an empty one. */
  const error = signal<string | null>(null);
  /** The list as the server last gave it, and the edits it took that the primary has not written yet, by project and field: what stood there and what was saved. */
  let server: Channel[] = [];
  const sent: Record<string, Record<string, [string, unknown]>> = {};
  const field = (c: Channel, k: string) => String((c as Record<string, unknown>)[k] ?? "");
  let generation = 0;
  const load = async () => {
    const mine = ++generation;
    const r = await hub.api("GET", "/api/channels");
    if (mine !== generation) return;
    error.set(r.ok ? "" : failure(r));
    if (!r.ok || !Array.isArray(r.data.channels)) return;
    server = r.data.channels as Channel[];
    // an edit is over once the server's value moves, not once it is the same: the server trims what it stores
    for (const c of server) for (const [k, [was]] of Object.entries(sent[c.slug] ?? {})) if (field(c, k) !== was) delete sent[c.slug][k];
    list.set(sortChannels(server.map((c) => ({ ...c, ...Object.fromEntries(Object.entries(sent[c.slug] ?? {}).map(([k, [, now]]) => [k, now])) }))));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = "";
  let loadedOnce = false;
  effect(() => {
    const st = hub.status();
    if (!st) {
      if (!loadedOnce) {
        loadedOnce = true;
        void load();
      }
      return;
    }
    const next = JSON.stringify([st.channels_revision, st.tasks, st.decisions, st.recent?.map((t) => [t.id, t.updated])]);
    if (!revision) {
      revision = next;
      // Initial status arrived: skip a second GET /api/channels when the mount fetch already started (unless it failed).
      if (!loadedOnce || untracked(error)) {
        loadedOnce = true;
        clearTimeout(timer); timer = setTimeout(() => void load(), 150);
      }
      return;
    }
    if (next === revision) return;
    revision = next;
    clearTimeout(timer); timer = setTimeout(() => void load(), 150);
  });
  cleanup(() => { clearTimeout(timer); generation++; });
  return {
    list, load, error, reads,
    unread: (c: Channel) => {
      const refs = new Set(c.refs ?? c.items.filter((i) => i.kind !== "report").map((i) => i.id));
      // the same messages the channel shows, so opening it clears exactly what was counted
      return channelDigest(reads.unread(), [...refs], c.slug, Infinity).length;
    },
    /** Saves an edit, or opens a project without a slug. Its slug, or null when it could not be saved. */
    async save(slug: string | null, patch: ProjectPatch): Promise<string | null> {
      generation++;
      const r = await hub.api("POST", "/api/channels", { ...(slug ? { slug } : {}), ...patch });
      // a server from before project notes and repositories drops them, answers ok and names no slug
      if (!r.ok || (!r.data.slug && Object.keys(patch).some((k) => k !== "goal" && k !== "archived"))) return null;
      const id = slug ?? String(r.data.slug), { archived, ...rest } = patch;
      const now = new Date().toISOString();
      const old: Channel = untracked(list).find((c) => c.slug === id) ?? { slug: id, name: id, goal: "", status: "active", created: now, last_activity: now, stale: false, count: 0, items: [] };
      const edit: Partial<Channel> = { ...rest, ...(archived !== undefined ? { status: archived ? "archived" : "active" } : {}) };
      const said = server.find((c) => c.slug === id);
      if (said) for (const [k, v] of Object.entries(edit)) if (String(v ?? "") !== field(said, k)) (sent[id] ??= {})[k] = [field(said, k), v]; else delete sent[id]?.[k];
      list.set(sortChannels([...untracked(list).filter((c) => c.slug !== id), { ...old, ...edit }]));
      return id;
    },
  };
}
export type Channels = ReturnType<typeof createChannels>;

/** A page whose head has scrolled out of sight: what its title bar shows in the head's place, and how to bring the head back. */
export type Folded = { title: string; detail: string; reveal: () => void };
/** A task's own actions, carried by the page's bar instead of a band of their own: ending it as done or cancelled, or a note while it ends. */
export type TaskActs = { busy: boolean; finish: () => void; cancel: () => void };
/** How far a page scrolls before its head's title row is under the bar: past a channel's 44 pt mark and name, past a task's state row and title. */
export const CHANNEL_HEAD = 52;
