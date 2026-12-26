// One message in a conversation: what the owner said on a card at the right, what Noob said as plain words, a card that
// waits as a red block, one already answered as a line.
import { Clipboard, cleanup, computed, type JSX, Scroll, signal, type Signal, View, type ViewStyle } from "nsh";
import { Menu, Popover } from "nsh/base";
import { Blocks } from "./blocks-view";
import { type Attachment, type HubEvent, choiceLabel, isHub, asksOf, timeOf, isAsk, cardText, answerOf, merge, recommended, choicesOf } from "./hub";
import { L } from "./i18n";
import type { Hub } from "./look";
import { MediaRow } from "./media";
import { stateText } from "./parts";
import { cardLink, firstLine, Rich, taskState, taskLink } from "./rich";
import {
  Button, Card, colors, corner, dense, float, focusRing, H, hovered, Icon, type IconName, IconButton, menuBox, menuEnter, MenuPanel, MenuRow,
  PopIn, raise, RowLine, T, touch, V,
} from "./ui";

/** Who a message is from. Everything the fleet says is Noob's, whatever role an old record names; only a machine
 *  repairing itself (src/medic.ts) says so. */
export const displayName = (from: string): string => (/^medic\b/i.test(from) ? L("Noob · self-repair", "Noob · 自修复") : "Noob");

/** Messages the hub just confirmed: a quiet check beside their time, for a moment. */
const justSent = signal<Set<string>>(new Set());
const SENT_CHECK_MS = 1600;
export function markSent(id: string | undefined) {
  if (!id) return;
  justSent.update((s) => new Set(s).add(id));
  setTimeout(() => justSent.update((s) => { const n = new Set(s); n.delete(id); return n; }), SENT_CHECK_MS);
}

/** A message the owner sent that the hub has not confirmed yet: it reads as sent unless delivery fails. */
export type Outgoing = { id: string; ts: string; text: string; ref: string | null; files: Attachment[]; state: "held" | "sending" | "failed"; channel?: string; box?: string };

/** The label of an option button: the option's own text when the hub gives one ("B: 升级"). */
export function optionText(e: HubEvent, c: string): string {
  if (c === "all" || c === "none") return choiceLabel(c);
  const full = (e.options ?? []).find((o) => new RegExp(`^\\s*${c}\\s*([:：.、)]|\\s)`).test(o));
  // a button can't hold a link: a GitHub PR / issue URL reads as "nsh#747"
  return full ? shortGitHubRefs(full.trim()) : choiceLabel(c);
}

/** Plain text that can't hold a link (buttons, notifications): a GitHub PR / issue URL reads as "nsh#747". */
export function shortGitHubRefs(text: string): string {
  return text.replace(/https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/(?:pull|issues)\/(\d+)\/?/g, "$1#$2");
}

type Proposal = { n: string; title: string; note: string };
/** The items of an approval batch, from either message format ("1. [agent] title (source)" or "1. 标题（agent）"). */
function proposalsOf(text: string): Proposal[] {
  const out: Proposal[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\\\s*$/, "").replace(/\*\*/g, "").trim();
    const m = line.match(/^(\d+)[.、]\s*(.+)$/);
    if (!m) continue;
    let rest = m[2], note = "";
    const a = rest.match(/^\[([\w-]+)\]\s*/);
    if (a) rest = rest.slice(a[0].length);
    const src = rest.match(/\s*[(（]((?:routine|followup|approved)[^)）]*)[)）]\s*$/);
    if (src) {
      rest = rest.slice(0, src.index);
      const [kind, ref] = src[1].split(":");
      note = kind === "routine" ? L("Automations", "自动化") : kind === "followup" && ref ? L(`Follow-up to ${ref}`, `接着 ${ref}`) : "";
    }
    if (!a) rest = rest.replace(/\s*[(（][\w-]+[)）]\s*$/, "");
    rest = rest.replace(/\s*·\s*\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}\s*$/, "").trim();
    out.push({ n: m[1], title: rest, note });
  }
  return out;
}
/** The items of a card that takes several: what the hub lists, else what its text or its options say. */
const menuItems = (e: HubEvent): Proposal[] =>
  e.items?.length ? e.items.map((i) => ({ n: String(i.n), title: i.title, note: i.why ?? "" })) : proposalsOf(e.kind === "menu" ? (e.options ?? []).join("\n") : e.text);

/** The answer that sets a question aside (the hub's decisions.IGNORE). */
export const IGNORE = "忽略";

export function answerText(t: string): string {
  const [, ref, rest] = t.match(/^([DLP]-[A-Z]?\d{4,}) (.+)$/) ?? [, "", t];
  const a = rest.trim();
  if (ref.startsWith("P-") || /^\d+(\s*[,，]\s*\d+)+$/.test(a)) {
    if (/^(all|全部)$/i.test(a)) return L("Approve all", "全部批准");
    if (/^(none|都不要)$/i.test(a)) return L("None", "都不要");
    if (/^\d+(\s*[,，]\s*\d+)*$/.test(a)) { const items = a.split(/\s*[,，]\s*/); return L(`Approve ${items.join(", ")}`, `批准 ${items.join("、")}`); }
  }
  return a === IGNORE ? L("Ignored", "忽略") : L(`Chose ${a}`, `选 ${a}`);
}

/** The first line of a card's text, as plain words: what an answer replies to. */
export function askLine(text: string): string {
  return (text.split("\n").find((l) => l.trim()) ?? "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*`_]/g, "").replace(/\\$/, "").trim();
}

/** An answer as the option's own words ("合并"), with its letter only where the card's text speaks of its options by letter. */
export function optionWords(e: HubEvent, c: string): string {
  const full = optionText(e, c), byLetter = choicesOf(e).some((x) => /^[A-Z]$/.test(x) && new RegExp(`(?:^|[^A-Za-z])${x}(?:[^A-Za-z]|$)`).test(cardText(e.text)));
  return byLetter ? full : full.replace(/^\s*[A-Z]\s*[:：.、)]\s*/, "") || full;
}
/** What was answered to a card, in words. */
const answered = (e: HubEvent | undefined, choice: string) => {
  const c = e?.kind === "decision" ? choicesOf(e).find((x) => x.toUpperCase() === choice.toUpperCase()) : undefined;
  return c ? optionWords(e!, c) : e?.ref ? answerText(`${e.ref} ${choice}`) : choice;
};

// ---------------------------------------------------------------- what stands under a message

type Actions = { id: string; text: string; onReply?: () => void; unread?: () => boolean; onToggleRead?: () => void };
/** Copy, reply, mark unread: under the pointer (or the keyboard's focus) in a window, behind one button on a phone. */
function MsgActions(props: Actions & { over: () => boolean }) {
  const copied = signal(false), focused = signal(false);
  let t: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(t));
  const copy = () => void Clipboard.writeText(props.text.trim()).then(() => {
    copied.set(true);
    clearTimeout(t);
    t = setTimeout(() => copied.set(false), 1500);
  }, () => {});
  const readLabel = () => (props.unread?.() ? L("Mark as read", "标为已读") : L("Mark as unread", "标为未读"));
  if (touch) return (
    <Menu margin={8} popupStyle={menuBox()} popupStartingStyle={menuEnter()} trigger={
      <View role="button" testID={`more-${props.id}`} accessibilityLabel={copied() ? L("Copied", "已复制") : L("More about this message", "这条消息的更多操作")} hitSlop={12} activeStyle={{ opacity: 0.6 }} style={{ width: 28, height: 20, alignItems: "center", justifyContent: "center" }}>
        <Icon name={copied() ? "check" : "more"} size={18} tint={colors.muted} />
      </View>
    }>
      <MenuPanel>
        <MenuRow testID={`copy-${props.id}`} icon="copy" label={L("Copy", "复制")} onSelect={copy} />
        <If when={props.onReply}><MenuRow testID={`reply-${props.id}`} icon="reply" label={L("Reply", "回复")} onSelect={() => props.onReply!()} /></If>
        <If when={props.onToggleRead}><MenuRow testID={`toggle-read-${props.id}`} icon="bubble" label={readLabel()} onSelect={() => props.onToggleRead!()} /></If>
      </MenuPanel>
    </Menu>
  );
  return (
    <View onFocusIn={() => focused.set(true)} onFocusOut={() => focused.set(false)}
      style={{ flexDirection: "row", alignItems: "center", marginVertical: -4, opacity: props.over() || copied() || focused() ? 1 : 0, transitionProperty: "opacity", transitionDuration: 120 }}>
      <IconButton testID={`copy-${props.id}`} icon={copied() ? "check" : "copy"} label={copied() ? L("Copied", "已复制") : L("Copy", "复制")} size="sm" tint={colors.muted} onPress={copy} />
      <If when={props.onReply}><IconButton testID={`reply-${props.id}`} icon="reply" label={L("Reply", "回复")} size="sm" tint={colors.muted} onPress={() => props.onReply!()} /></If>
      <If when={props.onToggleRead}><IconButton testID={`toggle-read-${props.id}`} icon="bubble" label={readLabel()} size="sm" tint={colors.muted} onPress={() => props.onToggleRead!()} /></If>
    </View>
  );
}

/** A quiet word to press in the line under a message. */
const FootAct = (props: { testID?: string; label: string; name?: string; onPress: () => void }) => (
  <View role="button" testID={props.testID} accessibilityLabel={props.name ?? props.label} onPress={props.onPress} hitSlop={12} hoverStyle={{ opacity: 0.7 }} activeStyle={{ opacity: 0.6 }} focusStyle={focusRing()} style={{ borderRadius: 6 }}>
    <T t="foot" w={600}>{props.label}</T>
  </View>
);
/** One height whatever stands in it, so nothing moves when a word comes or goes. */
const Foot = (props: { end?: boolean; children: JSX.Element }) => <H gap={10} style={{ height: 20, justifyContent: props.end ? "flex-end" : "flex-start", ...(props.end ? { paddingHorizontal: 6 } : {}) }}>{props.children}</H>;

/** Long texts that were opened, by message: they stay open while their row is recycled. */
const unfolded = signal<Set<string>>(new Set());
const isLong = (text: string) => text.length > 1200 || text.split("\n").length > 24;
function Fold(props: { id: string; text: string; children: JSX.Element }) {
  if (!isLong(props.text)) return props.children;
  const open = () => unfolded().has(props.id);
  return (
    <View style={{ gap: 6, alignItems: "flex-start" }}>
      <View testID={`fold-${props.id}`} style={{ alignSelf: "stretch", ...(open() ? {} : { maxHeight: 320, overflow: "hidden", maskImage: "linear-gradient(to top, transparent, black 64px)" }) }}>{props.children}</View>
      <FootAct testID={`unfold-${props.id}`} label={open() ? L("Show less", "收起") : L("Show all", "看全文")} onPress={() => unfolded.update((s) => { const n = new Set(s); if (!n.delete(props.id)) n.add(props.id); return n; })} />
    </View>
  );
}

// ---------------------------------------------------------------- the owner's

const ANSWER = /^([DLP]-[A-Z]?\d{4,}) (\S.*)$/;

export function OwnerBubble(props: { hub: Hub; event: HubEvent; out?: Outgoing; onRetry?: () => void; onRecall?: () => void; onRef?: (ref: string) => void }) {
  const e = props.event, over = signal(false), peek = signal(false);
  // an answer sent from a card ("D-0015 忽略") names its card in the text, not in `ref`
  const answer = e.text.match(ANSWER), ref = e.ref ?? answer?.[1];
  // on a task's own page everything is about that task: only what leads somewhere is quoted
  const quotes = !!ref && (!!props.onRef || !/^T-/.test(ref));
  // a reply to an agent's message about a task quotes that message (the last one about it before this)
  const said = () => [...props.hub.events()].reverse().find((x) => x.ref === ref && x.ts <= e.ts && x.kind !== "owner" && !isHub(x.from));
  const card = () => (ref ? asksOf(props.hub.events()).find((x) => x.ref === ref) : undefined);
  const original = () => (ref ? card() ?? said() : undefined);
  const asked = () => (ref ? askLine(card()?.text ?? "") || (props.hub.status()?.decisions.find((d) => d.id === ref)?.question ?? "")
    || (/^T-/.test(ref) && said() ? firstLine(said()!.text) : "") : "");
  const words = () => (answer ? answered(card(), answer[2].trim()) : e.text);
  return (
    <View style={{ alignItems: "flex-end", paddingVertical: dense() ? 6 : 10 }} onMouseEnter={() => over.set(true)} onMouseLeave={() => over.set(false)}>
      <View style={{ maxWidth: "82%", minWidth: 0, alignItems: "flex-end", gap: 5 }}>
        {/* what this answers, over the words; a press shows the original in place, "Go to message" opens it */}
        <If when={quotes}>
          <Popover open={peek()} onOpenChange={(o) => peek.set(o.open)} placement="bottom" align="end" offset={6} margin={8} trigger={
            <View role="button" testID={`reply-to-${ref}`} accessibilityLabel={L(`About ${ref}: ${asked()}`, `关于 ${ref}：${asked()}`)} hitSlop={10} hoverStyle={{ opacity: 0.75 }} activeStyle={{ opacity: 0.6 }} focusStyle={focusRing()}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", minWidth: 0, paddingHorizontal: 6, borderRadius: 6 }}>
              <Icon name="reply" size={13} tint={colors.muted} />
              <T t="foot" c={colors.muted} lines={1} style={{ flexShrink: 1 }}>{asked() || ref!}</T>
            </View>
          }>
            {/* No padding on the card: the body scrolls edge to edge, so its scroll bar sits on the card's edge. */}
            <PopIn style={{ borderRadius: corner.popup, borderCurve: "continuous", ...float(true), width: 400, maxWidth: "100%", padding: 0, overflow: "hidden" }}>
              <View testID={`reply-preview-${ref}`} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 16, paddingRight: 8, paddingVertical: 6, minHeight: 44, borderBottomWidth: 0.75, borderBottomColor: colors.line }}>
                <T t="foot" c={colors.muted} lines={1} num style={{ flex: 1 }}>{[ref!, original() ? timeOf(original()!.ts) : ""].filter(Boolean).join(" · ")}</T>
                <If when={props.onRef}><Button testID={`reply-goto-${ref}`} label={/^T-/.test(ref!) ? L("Open the task", "打开任务") : L("Open the card", "打开卡片")} variant="ghost" size="sm" onPress={() => { peek.set(false); props.onRef!(ref!); }} /></If>
              </View>
              <Scroll style={{ maxHeight: 320 }}>
                <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 }}>
                  <If when={original()} else={<T t="subh" c={colors.muted} select>{asked() || L("The original message is no longer loaded.", "原消息已不在当前记录里。")}</T>}>
                    <Rich text={original()!.text} t="subh" />
                  </If>
                </View>
              </Scroll>
            </PopIn>
          </Popover>
        </If>
        <If when={e.attachments?.length}>
          <View testID="owner-images" style={{ alignSelf: "stretch" }}><MediaRow hub={props.hub} paths={e.attachments ?? []} gap={6} align="flex-end" /></View>
        </If>
        <If when={e.text.trim()}>
          {/* long code lines wrap or scroll inside the card, never widen it past the column */}
          <View style={{ maxWidth: "100%", minWidth: 0, borderRadius: dense() ? 16 : 22, borderCurve: "continuous", ...raise() }}>
            <View style={{ paddingHorizontal: dense() ? 14 : 16, paddingVertical: dense() ? 9 : 10, borderRadius: dense() ? 16 : 22, borderCurve: "continuous", overflow: "hidden" }}>
              {answer ? <T testID={`answer-option-${ref}`} w={600} select>{words()}</T> : <Fold id={e.id} text={e.text}><Rich text={e.text} /></Fold>}
            </View>
          </View>
        </If>
        <If when={props.out?.state === "failed"} else={
          <Foot end>
            <If when={!props.out && e.text.trim()}><MsgActions id={e.id} text={words()} over={over} /></If>
            <If when={justSent().has(e.id)}><View testID="sent-check" accessibilityLabel={L("Sent", "已发送")}><Icon name="check" size={14} weight={2.4} tint={colors.muted} /></View></If>
            <T t="foot" c={colors.muted} num>{props.out?.state === "held" ? L("Sent", "已发送") : timeOf(e.ts)}</T>
            {/* only while it can still be taken back */}
            <If when={props.out?.state === "held"}><FootAct testID="recall-send" label={L("Undo", "撤回")} onPress={() => props.onRecall?.()} /></If>
          </Foot>
        }>
          <Foot end>
            <T testID="send-failed" t="foot" c={colors.warn}>{L("Not sent", "没有发出去")}</T>
            <FootAct testID="retry-send" label={L("Try again", "重试")} onPress={() => props.onRetry?.()} />
            <FootAct testID="recall-send" label={L("Undo", "撤回")} onPress={() => props.onRecall?.()} />
          </Foot>
        </If>
      </View>
    </View>
  );
}

/** A suggested line goes under what already stands in the box, never in its place. */
export const under = (now: string, line: string) => (now.trim() ? `${now.trimEnd()}\n${line}` : line);

// ---------------------------------------------------------------- a card

/** Answers of a few words share a line; sentences get one each. */
const short = (labels: string[]) => labels.every((l) => l.length <= 14);

/** A list to approve, or next steps: tick what may start, then approve. Several at once. */
function Picks(props: { event: HubEvent; items: Proposal[]; selection: Map<string, Signal<Set<string>>>; onAnswer: (choice: string) => void }) {
  const e = props.event, menu = e.kind === "menu";
  let picked = props.selection.get(e.id);
  if (!picked) { picked = signal<Set<string>>(new Set()); props.selection.set(e.id, picked); }
  const selection = picked;
  const toggle = (n: string) => selection.update((s) => { const x = new Set(s); if (!x.delete(n)) x.add(n); return x; });
  return (
    <V gap={12}>
      <V style={{ marginHorizontal: -8 }}>
        <Each of={props.items} key={(i) => i.n}>
          {(it) => {
            const on = () => selection().has(it().n);
            return (
              <View role="checkbox" testID={`proposal-${e.ref}-${it().n}`} accessibilityState={{ checked: on() }} accessibilityLabel={it().title} onPress={() => toggle(it().n)} hoverStyle={{ backgroundColor: colors.youFill }} activeStyle={{ backgroundColor: colors.youFill }} focusStyle={focusRing(-2)}
                style={{ flexDirection: "row", gap: 12, minHeight: dense() ? 32 : 44, paddingHorizontal: 8, paddingVertical: dense() ? 6 : 10, borderRadius: 12, borderCurve: "continuous" }}>
                <View style={{ width: dense() ? 18 : 22, height: dense() ? 18 : 22, borderRadius: 6, flexShrink: 0, alignItems: "center", justifyContent: "center", ...(on() ? { backgroundColor: colors.onYou } : { borderWidth: 1.5, borderColor: colors.onYou }) }}>
                  <If when={on()}><Icon name="check" size={dense() ? 13 : 16} weight={3} tint={colors.you} /></If>
                </View>
                <V style={{ flex: 1 }}>
                  <T t="row" c={colors.onYou} lines={3}>{it().title}</T>
                  <If when={it().note}><T t="foot" c={colors.onYou} lines={2}>{it().note}</T></If>
                </V>
              </View>
            );
          }}
        </Each>
      </V>
      <H gap={8} style={{ flexWrap: "wrap" }}>
        <Button testID={`approve-${e.ref}`} variant="onYou" label={selection().size ? L(`Approve selected (${selection().size})`, `批准所选（${selection().size}）`) : L("Approve selected", "批准所选")} disabled={!selection().size}
          onPress={() => props.onAnswer([...selection()].sort((a, b) => +a - +b).join(","))} />
        <Button testID={`opt-${e.ref}-all`} variant="youLine" label={L("Approve all", "全部批准")} onPress={() => props.onAnswer(menu ? "全部" : "all")} />
        <Button testID={`opt-${e.ref}-none`} variant="youLine" label={L("None", "都不要")} onPress={() => props.onAnswer(menu ? "都不要" : "none")} />
      </H>
    </V>
  );
}

/** What follows a card's question in the chat: its first words. The rest, with tables and code, is on the card's own page. */
function lead(text: string, most = 240): string {
  const out: string[] = [];
  let left = most;
  for (const p of text.split(/\n\s*\n/)) {
    const drawn = /^\s*(\||```|~~~|#+\s)/m.test(p);
    if (!drawn && !out.length && p.length > left) out.push(p.slice(0, most).trimEnd());
    else if (!drawn && p.length <= left) { out.push(p); left -= p.length; continue; }
    return out.length ? `${out.join("\n\n")}…` : "";
  }
  return out.join("\n\n");
}

/** A card that waits: the question, the answers, and the ways to say something else. `whole`: with all it says. */
function WaitingCard(props: { event: HubEvent; context: string; whole?: boolean; selection: Map<string, Signal<Set<string>>>; onAnswer: (choice: string) => void; onReply: () => void; onOpen?: () => void }) {
  const e = props.event, text = cardText(e.text).trim(), items = e.kind === "proposals" || e.kind === "menu" ? menuItems(e) : [];
  const at = text.search(/\n/), ask = at < 0 ? text : text.slice(0, at), more = at < 0 ? "" : text.slice(at).trim();
  const title = () => !items.length ? ask : e.kind === "menu" ? L("Next steps: which ones to do?", "下一步做哪些？")
    : items.length === 1 ? L("Noob would like to do this", "Noob 想做这件事") : L(`Noob would like to do these ${items.length} things`, `Noob 想做这 ${items.length} 件事`);
  const body = () => (items.length ? "" : props.whole || e.kind === "login" ? more : lead(more)); // a link cut short leads nowhere
  const choices = choicesOf(e).slice(0, 12), rec = recommended(e);
  const quiet = (label: string, testID: string, onPress: () => void, icon?: IconName) => (
    <View role="button" testID={testID} accessibilityLabel={label} onPress={onPress} hoverStyle={{ backgroundColor: colors.youFill }} activeStyle={{ backgroundColor: colors.youFill }} focusStyle={focusRing(-2)}
      style={{ height: dense() ? 32 : 44, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, borderRadius: 22 }}>
      <T t="subh" w={600} c={colors.onYou}>{label}</T>
      <If when={icon}><Icon name={icon!} size={14} weight={2.4} tint={colors.onYou} /></If>
    </View>
  );
  return (
    <Card you testID={`card-${e.ref}`} style={{ alignSelf: "stretch" }}>
      <V gap={12} style={{ paddingHorizontal: 16, paddingTop: dense() ? 13 : 16, paddingBottom: 14 }}>
        <V gap={6}>
          <Rich text={title()} context={props.context} you t="title3" w={600} />
          <If when={body()}><Rich text={body()} context={props.context} you t="subh" /></If>
        </V>
        <If when={items.length} else={
          <If when={choices.length}>
            {/* one answer to a line: they are sentences, side by side they read as a jumble; a few words each share one */}
            <View style={{ ...(short(choices.map((c) => optionWords(e, c))) ? { flexDirection: "row", flexWrap: "wrap" } : { alignItems: dense() ? "flex-start" : "stretch" }), gap: 8 }}>
              <Each of={choices}>
                {(c) => <Button testID={`opt-${e.ref}-${c()}`} variant={rec === c() ? "onYou" : "youLine"} label={rec === c() ? L(`${optionWords(e, c())} · Recommended`, `${optionWords(e, c())} · 推荐`) : optionWords(e, c())} onPress={() => props.onAnswer(c())} />}
              </Each>
            </View>
          </If>
        }>
          <Picks event={e} items={items} selection={props.selection} onAnswer={props.onAnswer} />
        </If>
      </V>
      <H gap={2} style={{ paddingHorizontal: 6, paddingVertical: 2 }}>
        <RowLine you />
        {quiet(L("Something else…", "其他指示…"), `other-${e.ref}`, props.onReply)}
        <If when={e.ref!.startsWith("D-")}>{quiet(L("Ignore", "忽略"), `ignore-${e.ref}`, () => props.onAnswer(IGNORE))}</If>
        <View style={{ flex: 1 }} />
        <If when={props.onOpen}>{quiet(L("Open", "打开"), `open-${e.ref}`, props.onOpen!, "chevron")}</If>
      </H>
    </Card>
  );
}

/** A card that is over, in one line: what it asked and what was answered. */
function SettledCard(props: { event: HubEvent; note: string; icon: IconName; testID: string; onOpen?: () => void }) {
  const e = props.event, items = e.kind === "proposals" ? menuItems(e) : [];
  const asked = items.length ? items.map((i) => i.title).join(L(", ", "，")) : askLine(cardText(e.text));
  return (
    <View testID={props.testID} role={props.onOpen ? "button" : undefined} accessibilityLabel={`${asked}${L(": ", "：")}${props.note}`} onPress={props.onOpen} hoverStyle={props.onOpen ? hovered() : undefined} activeStyle={props.onOpen ? { backgroundColor: colors.press } : undefined} focusStyle={focusRing()}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: dense() ? 30 : 44, marginHorizontal: -8, paddingHorizontal: 8, borderRadius: dense() ? 9 : 14, borderCurve: "continuous" }}>
      <Icon name={props.icon} size={dense() ? 15 : 18} weight={2.2} tint={colors.muted} />
      <T t="subh" c={colors.muted} lines={1} style={{ flexShrink: 1 }}>{asked}</T>
      <T t="subh" w={600} lines={1} style={{ flexShrink: 0, maxWidth: "50%" }}>{props.note}</T>
      <If when={props.onOpen}><Icon name="chevron" size={13} weight={2.2} tint={colors.muted} /></If>
    </View>
  );
}

// ---------------------------------------------------------------- Noob's

export function Message(props: {
  hub: Hub;
  event: HubEvent;
  answered: () => Set<string>;
  onAnswer: (ref: string, choice: string) => void;
  onReply: (ref: string, note?: string) => void;
  /** Puts a line the agent suggested into the message box, about this task. Nothing is sent. */
  onSay?: (ref: string, text: string, note: string) => void;
  selection?: Map<string, Signal<Set<string>>>;
  /** Unread on this device; the word under the message and the action beside it. */
  unread?: () => boolean;
  onToggleRead?: () => void;
  /** In the main chat: a message about a task carries a light line naming the task and its state, pressed to open it. */
  taskRef?: boolean;
  /** The card with everything it says, on a page of its own. */
  bare?: boolean;
  /** The events a newer version of this card would be among, where the page holds more than the feed. */
  among?: () => HubEvent[];
}) {
  const e = props.event, ask = isAsk(e), over = signal(false);
  const selection = props.selection ?? new Map<string, Signal<Set<string>>>();
  // an agent's message about a task can be replied to: the reply goes to that task
  const replyable = !ask && !isHub(e.from) && !!e.ref && /^T-[A-Z]?\d{4,}$/.test(e.ref);
  // Suggested lines go with the task as it stood: once it said more, or has a question open, one of them could be taken as the answer.
  const latest = computed(() => taskState(e.ref ?? "") !== "blocked" && !props.hub.status()?.decisions.some((d) => d.task === e.ref) && ![...(props.among?.() ?? []), ...props.hub.events()].some((x) => x.ref === e.ref && x.ts > e.ts));
  // what the message is about, for its bare "#746": the card's options, the task's title, the thread it belongs to
  const about = () => {
    if (!e.ref) return (e.options ?? []).join("\n");
    const s = props.hub.status();
    const task = [...(s?.active ?? []), ...(s?.recent ?? [])].find((t) => t.id === e.ref);
    return [...(e.options ?? []), task?.title ?? "", ...props.hub.events().filter((x) => x.ref === e.ref && x.id !== e.id).map((x) => x.text)].join("\n");
  };
  const done = () => !!e.ref && props.answered().has(e.ref);
  // a newer version of this card came since: its options may say something else, so an answer goes there, never from here
  const replaced = computed(() => ask && (props.among ?? props.hub.events)().some((x) => x.ref === e.ref && x.id !== e.id && x.ts > e.ts && isAsk(x)));
  // the latest since it was asked, also one still on its way: `among` has those
  const since = (events: HubEvent[]) => events.filter((x) => x.kind === "owner" && x.ts > e.ts);
  const picked = () => (e.ref && !replaced() ? answerOf([e, ...merge(since(props.hub.events()), since(props.among?.() ?? []))], e.ref) : null);
  const open = props.bare ? undefined : () => cardLink(e.ref!);

  // what the system notes in passing
  if (isHub(e.from) && !ask && e.kind === "system" && !e.attachments?.length) return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 5 }}>
      <T t="foot" c={colors.muted} num>{timeOf(e.ts)}</T>
      <View style={{ flex: 1, minWidth: 0 }}><Rich text={e.text} quiet /></View>
    </View>
  );
  const extras = () => (
    <>
      <If when={e.blocks}><Blocks event={e} ask={ask} onTask={(id) => taskLink(id)} onSay={replyable && props.onSay && latest() ? (text) => props.onSay!(e.ref!, text, firstLine(e.text)) : undefined} /></If>
      <If when={e.attachments?.length}><MediaRow hub={props.hub} paths={e.attachments ?? []} gap={10} /></If>
    </>
  );
  const foot = () => (
    <If when={!props.bare}>
      <Foot>
        <T t="foot" c={colors.muted} num>{[timeOf(e.ts), /^medic\b/i.test(e.from) ? displayName(e.from) : "", ask ? e.ref! : ""].filter(Boolean).join(" · ")}</T>
        <If when={props.unread?.()}><T testID={`unread-dot-${e.id}`} t="foot" w={600}>{L("Unread", "未读")}</T></If>
        {/* an open question is answered through its card, so it has no reply of its own */}
        <If when={e.text.trim()}><MsgActions id={e.id} text={e.text} over={over} unread={props.unread} onToggleRead={props.onToggleRead} onReply={e.ref && !ask ? () => props.onReply(e.ref!, replyable ? firstLine(e.text) : undefined) : undefined} /></If>
      </Foot>
    </If>
  );
  return (
    <View testID={`msg-${e.id}`} style={{ gap: 5, paddingVertical: props.bare ? 0 : dense() ? 6 : 10 }} onMouseEnter={() => over.set(true)} onMouseLeave={() => over.set(false)}>
      <If when={ask} else={
        <>
          <V gap={10}>
            <If when={e.text.trim()}><Fold id={e.id} text={e.text}><Rich text={e.text} context={about()} /></Fold></If>
            {extras()}
          </V>
          <If when={props.taskRef && replyable ? taskOf(props.hub, e.ref!) : null}>{(t) => <TaskRefLine id={e.ref!} title={t().title} state={t().state} />}</If>
          {foot()}
        </>
      }>
        <If when={!done() && !replaced()} else={
          <V gap={10}>
            <SettledCard event={e} testID={replaced() ? `replaced-${e.id}` : `replied-${e.ref}`} icon={replaced() ? "replace" : "check"} onOpen={open}
              note={replaced() ? L("asked again below", "后面又问了一次") : picked() ? answered(e, picked()!) : e.kind === "login" ? L("ended", "已结束") : L("settled", "已处理")} />
            <If when={props.bare}><Rich text={cardText(e.text)} context={about()} />{extras()}</If>
          </V>
        }>
          <V gap={10}>
            <WaitingCard event={e} context={about()} whole={props.bare} selection={selection} onAnswer={(c) => props.onAnswer(e.ref!, c)} onReply={() => props.onReply(e.ref!, firstLine(cardText(e.text)))} onOpen={open} />
            {props.bare ? extras() : <If when={e.attachments?.length}><MediaRow hub={props.hub} paths={e.attachments ?? []} gap={10} /></If>}
          </V>
          {foot()}
        </If>
      </If>
    </View>
  );
}

/** Which task a message in the chat is about, inline and light: its title and how it stands. */
function TaskRefLine(props: { id: string; title: string; state?: string }) {
  const st = () => stateText(props.state);
  return (
    <View role="link" testID={`task-ref-${props.id}`} accessibilityLabel={L(`Open task ${props.id}: ${props.title}`, `打开任务 ${props.id}：${props.title}`)} onPress={() => taskLink(props.id)} hitSlop={8} hoverStyle={{ opacity: 0.75 }} activeStyle={{ opacity: 0.6 }} focusStyle={focusRing()}
      style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start", maxWidth: "100%", minHeight: dense() ? 20 : 26, borderRadius: 6 }}>
      <T t="foot" w={600} c={colors.muted} lines={1} style={{ flexShrink: 1 }}>{props.title}</T>
      <If when={st()}><T t="foot" c={props.state === "blocked" ? colors.youText : props.state === "failed" ? colors.warn : colors.muted} style={{ flexShrink: 0 }}>{`· ${st()}`}</T></If>
      <Icon name="chevron" size={11} weight={2.4} tint={colors.muted} />
    </View>
  );
}

/** A task the dashboard carries, by id. */
function taskOf(hub: Hub, id: string): { title: string; state?: string } | null {
  const s = hub.status();
  return [...(s?.active ?? []), ...(s?.recent ?? [])].find((t) => t.id === id) ?? null;
}
