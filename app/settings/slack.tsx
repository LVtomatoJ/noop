// The Slack connection.
import { cleanup, signal } from "nsh";
import { type SlackView, slackChannels, type SlackCheckItem, type SlackCheck, patches, slackCreateUrl, slackSignature } from "../hub";
import { L } from "../i18n";
import type { Hub } from "../look";
import { Field } from "../parts";
import { colors, IconButton, Icon, Button, Row, T, touch } from "../ui";
import { Connection, ReplyField, Steps, UpdatePrimary, type Wrap } from "./connection";
import { Editor } from "./editor";
import type { Settings } from "./store";

/** The two tokens Slack gives, stored as the team's shared keys (src/slack.ts reads them on the primary). */
export const SLACK_KEYS = [
  { name: "SLACK_APP_TOKEN", prefix: "xapp-", label: () => L("App token", "App 令牌"), hint: () => L("Basic Information → App-Level Tokens, scope connections:write", "Basic Information → App-Level Tokens，权限选 connections:write") },
  { name: "SLACK_USER_TOKEN", prefix: "xoxp-", label: () => L("User token", "用户令牌"), hint: () => L("Install App → User OAuth Token", "Install App → User OAuth Token") },
];
/** `saved`: both tokens are already in Settings, so "setup" only means the primary has not read them yet. */
const SLACK_STATE = (v: SlackView | undefined, saved = false) => {
  switch (v?.state === "setup" && saved ? "connecting" : v?.state) {
    case "connected": return L("Connected", "已连接");
    case "connecting": return L("Connecting…", "连接中…");
    case "setup": return L("Waiting for the two tokens", "等待填写两个令牌");
    case "error": return L("Can’t connect", "连接失败");
    default: return L("Off", "未开启");
  }
};
/** What a failed connection means, in words the owner can act on. */
const slackError = (code?: string) =>
  code === "token_rejected" ? L("Slack rejected a token. Paste a new one below.", "Slack 拒绝了令牌，请在下方重新粘贴。")
  : code === "token_type" ? L("A token is in the wrong place: the App token starts with xapp-, the User token with xoxp-.", "令牌填反了：App 令牌以 xapp- 开头，用户令牌以 xoxp- 开头。")
  : code === "missing_scope" ? L("The app is missing a permission. Create it again from step 1.", "App 缺少权限，请按第 1 步重新创建。")
  : code ?? "";
export const slackShort = (v: SlackView | undefined) => v ? SLACK_STATE(v) : undefined;
const SLACK_LIMITS = [0, 5, 10, 20];

function SlackChannelRows(props: { st: Settings; channels: string[]; names?: Record<string, string> }) {
  const st = props.st, adding = signal(false), entry = signal(""), note = signal("");
  const parsed = () => slackChannels(entry());
  const refuse = (why: string) => { note.set(why); return false; };
  const save = async (edit: (channels: string[]) => string[]) => {
    if (st.saving()) return false;
    if (await st.load()) await st.save(patches.slack({ channels: edit(props.channels) }));
    return !st.error() || refuse(st.error());
  };
  const add = async () => {
    const ids = parsed();
    if (!ids.length) return refuse(L("Paste a channel link or ID such as C0123ABCD.", "请粘贴频道链接或 ID，如 C0123ABCD。"));
    if (ids.every((c) => props.channels.includes(c))) return refuse(L("Already on the list", "已经在列表里"));
    return save((channels) => [...new Set([...channels, ...ids])]);
  };
  return (
    <>
      <Row testID="slack-channel-dm" icon="chat" title={L("Direct messages", "私信")} trail={L("Always allowed", "始终允许")} />
      <Each of={props.channels} key={(c) => c}>
        {(c) => <Row testID={`slack-channel-${c()}`} icon="chat"
          title={<T t="row" lines={2} testID={`slack-channel-name-${c()}`}>{`#${props.names?.[c()] ?? c()}`}</T>}
          sub={props.names?.[c()] ? c() : undefined}
          end={<IconButton testID={`slack-channel-remove-${c()}`} icon="close" disabled={!!st.saving()}
            label={L(`Remove #${props.names?.[c()] ?? c()}`, `移除 #${props.names?.[c()] ?? c()}`)}
            onPress={() => { const id = c(); void save((channels) => channels.filter((x) => x !== id)); }} />} />}
      </Each>
      <Row testID="slack-channel-add" icon="plus" title={L("Add channel", "添加频道")} disabled={!!st.saving()}
        onPress={() => { entry.set(""); note.set(""); adding.set(true); }} />
      <Editor id="slack-channel" settings={st} title={L("Add channel", "添加频道")} open={adding()} close={() => adding.set(false)}
        sub={L("In Slack, open the channel details and copy the link or ID.", "在 Slack 里打开频道详情，复制链接或频道 ID。")}
        ready={!!entry().trim()} action={L("Add", "添加")} actionID="slack-channel-confirm" save={add} note={note()}>
        {(submit) => <Field label={L("Channel link or ID", "频道链接或 ID")} value={entry()} onChange={(v) => { entry.set(v); note.set(""); }}
          placeholder="https://acme.slack.com/archives/C0123ABCD" testID="slack-channel-entry" autoFocus onSubmit={submit}
          hint={parsed().length > 1 ? L(`Adds ${parsed().length} channels`, `将添加 ${parsed().length} 个频道`) : L("Separate several channels with commas.", "一次添加多个，用逗号分隔。")} />}
      </Editor>
    </>
  );
}

/** A Check line's title and what it found, in the owner's words. */
function slackCheckLine(it: SlackCheckItem, names?: Record<string, string>): { title: string; mono: boolean; text: string } {
  const [kind, arg = ""] = it.id.split(/:(.*)/s);
  if (kind === "scope") return { title: arg, mono: true, text: it.status === "ok" ? L("Granted", "已授予")
    : L("Missing: add it under OAuth & Permissions → User Token Scopes, then Reinstall to Workspace", "缺少：在 OAuth & Permissions → User Token Scopes 添加，再点 Reinstall to Workspace") };
  if (kind === "channel") return { title: `#${it.detail ?? names?.[arg] ?? arg}`, mono: !(it.detail ?? names?.[arg]), text:
    it.status === "ok" ? L("Readable, and you are in it", "可读取，你在频道里")
    : it.code === "not_in_channel" ? L("You are not in this channel: Noob only sees conversations you are in", "你不在这个频道里：Noob 只能看到你所在的对话")
    : it.code === "channel_not_found" ? L("Not found, or a private channel you are not in", "找不到频道，或是你不在其中的私有频道")
    : it.code === "missing_scope" ? L("Needs channels:read and groups:read to be read", "需要 channels:read 和 groups:read 才能读取")
    : slackError(it.code) };
  const app = kind === "app_token";
  return { title: app ? L("App token", "App 令牌") : L("User token", "用户令牌"), mono: false, text:
    it.status === "ok" ? (it.detail ?? L("Works", "可用"))
    : it.code === "missing" ? L(`Not set: paste it in step ${app ? 2 : 3}`, `未设置：在第 ${app ? 2 : 3} 步粘贴`)
    : slackError(it.code) };
}

function SlackCheckRows(props: { hub: Hub; st: Settings; view: () => SlackView }) {
  const st = props.st;
  const checking = signal(false), note = signal(""), local = signal<SlackCheck | undefined>(undefined);
  const open = signal<boolean | undefined>(undefined);
  const result = () => { const a = local(), b = props.view().check; return a && (!b || a.at >= b.at) ? a : b; };
  const bad = () => (result()?.items ?? []).filter((i) => i.status !== "ok");
  const expanded = () => open() ?? bad().length > 0;
  let left = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => { left = true; clearTimeout(timer); });
  const run = async () => {
    if (checking() || st.saving()) return;
    checking.set(true); note.set(""); open.set(undefined);
    try {
      const before = props.view().check?.at ?? "";
      const r = await props.hub.api("POST", "/api/slack/check");
      if (left) return;
      if (!r.ok) {
        note.set(r.status === 404 ? L("The server runs an older Noob. Update the machines in Settings › Version, then check again.", "服务器上的 Noob 版本较旧。先在 设置 › 版本 里更新所有机器，再来检查。")
          : L(`Could not start the check (${r.status || "offline"})`, `无法开始检查（${r.status || "离线"}）`));
        return;
      }
      if (r.data.check) { local.set(r.data.check as SlackCheck); return; }
      // The primary publishes the result in settings. Stop on a result, after 30s, or on leaving this page.
      for (let i = 0; i <= 20; i++) {
        await new Promise<void>((ok) => { timer = setTimeout(ok, 1500); });
        if (left || (props.view().check?.at ?? "") > before) return;
        if (i < 20) st.load();
      }
      note.set(L("The primary machine did not answer. Is it online?", "主控机没有回应，它在线吗？"));
    } finally { checking.set(false); }
  };
  return (
    <>
      <Row testID="slack-check" title={L("Check permissions", "检查权限")} subLines={0}
        sub={<T testID="slack-check-note" t="subh" c={note() ? colors.warn : colors.muted}>{note() || L("Check both tokens, permissions and channel access.", "检查两个令牌、权限和频道访问。")}</T>}
        end={<Button label={checking() ? L("Checking…", "检查中…") : L("Check", "检查")} size={touch ? "md" : "sm"} disabled={checking() || !!st.saving()} onPress={() => void run()} testID="slack-check-run" />} />
      <If when={result()}>
        {(c) => <>
          <Row testID="slack-check-summary" onPress={() => open.set(!expanded())}
            title={<T testID="slack-check-result" t="row" w={600}>{bad().length ? L(`${bad().length} of ${c().items.length} checks need attention`, `${c().items.length} 项检查中 ${bad().length} 项有问题`) : L(`All ${c().items.length} checks passed`, `${c().items.length} 项检查全部通过`)}</T>}
            sub={new Date(c().at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            end={<Icon name={expanded() ? "chevron-up" : "chevron-down"} size={16} tint={colors.muted} />} />
          <If when={expanded()}>
            <Each of={c().items} key={(i) => i.id}>
              {(i) => {
                const line = () => slackCheckLine(i(), props.view().names);
                return <Row testID={`slack-check-item-${i().id}`} icon={i().status === "ok" ? "check" : "close"}
                  iconTint={i().status === "ok" ? colors.muted : i().status === "warn" ? colors.warn : colors.danger}
                  title={<T t="row" mono={line().mono}>{line().title}</T>} sub={line().text} subLines={0} />;
              }}
            </Each>
          </If>
        </>}
      </If>
    </>
  );
}

export function SlackSettings(props: { hub: Hub; settings: Settings; Wrap: Wrap }) {
  const st = props.settings, W = props.Wrap;
  void st.loadSecrets();
  const has = (name: string) => st.secrets()?.some((k) => k.name === name);
  const saved = () => SLACK_KEYS.every((k) => has(k.name));
  const next = (v: SlackView) => {
    if (v.state === "error" && v.error === "missing_scope") return 0;
    if (v.state === "error" && (v.error === "token_rejected" || v.error === "token_type")) return 1;
    if (saved()) return -1;
    if (has("SLACK_APP_TOKEN")) return 2;
    return has("SLACK_USER_TOKEN") ? 1 : 0;
  };
  return (
    <If when={st.view()?.effective.slack} else={<UpdatePrimary st={st} id="slack" Wrap={W} />}>
      {(v) => <>
        <Connection st={st} id="slack" view={v()} Wrap={W} limits={SLACK_LIMITS}
          account={v().state === "connected" ? [v().user && `@${v().user}`, v().team].filter(Boolean).join(" · ") : ""}
          state={SLACK_STATE(v(), saved())}
          hint={L("Noob checks DMs, mentions and threads you replied in. It can reply once with verified facts or an earlier decision. It never commits you to dates, prices or promises, or replies after you do.", "Noob 关注私信、提及和你回复过的讨论串，只用核实过的事实或已有决定代答。每个讨论串最多一次，不承诺日期、金额或其他事项。你回复后它就不代答。")}
          detail={v().state === "error" ? slackError(v().error) : !v().rules.enabled ? L("Turn on to watch Slack.", "开启后关注 Slack。") : saved()
            ? L("The primary machine connects within a minute or two.", "主控机会在一两分钟内连接。") : L("Finish the three steps below.", "完成下方三步。")} />
        <If when={!saved() || v().state === "error"}><Setup st={st} view={v()} next={next(v())} Wrap={W} hub={props.hub} /></If>
        <W title={L("Where Noob may reply", "允许代答的地方")} hint={L("For other channels and past the daily limit, Noob drafts a reply and asks you.", "其他频道或超过上限的消息，Noob 会拟好回复交给你决定。")}>
          <SlackChannelRows st={st} channels={v().rules.channels} names={v().names} />
        </W>
        <W title={L("Signature", "署名")}><ReplyField st={st} id="slack" value={v().rules.signature} placeholder={slackSignature(v().user)} /></W>
        <If when={saved() && v().state !== "error"}><Setup st={st} view={v()} next={next(v())} Wrap={W} hub={props.hub} /></If>
      </>}
    </If>
  );
}

function Setup(props: { st: Settings; hub: Hub; view: SlackView; next: number; Wrap: Wrap }) {
  const W = props.Wrap;
  return (
    <W title={L("Connect your workspace", "连接工作区")} hint={L("Your Slack app reads and replies as you. It can only see conversations you’re in. Saved tokens stay hidden.", "Slack App 以你的身份读消息和回复，只能看到你所在的对话。令牌保存后不再显示。")}>
      <Steps st={props.st} next={props.next} steps={[
        { id: "slack-step-create", title: L("Create the Slack app", "创建 Slack App"), hint: L("Choose your workspace, then Create. Noob fills in the settings.", "配置已填好。选择工作区，点 Create。"),
          url: props.view.manifest ? slackCreateUrl(props.view.manifest) : undefined, label: L("Open Slack", "打开 Slack"), actionID: "slack-create" },
        ...SLACK_KEYS.map((k) => ({ id: `slack-key-${k.name}`, title: k.label(), key: k.name, hint: k.hint(), actionID: `slack-key-set-${k.name}` })),
      ]} />
      <If when={props.view.rules.enabled}><SlackCheckRows hub={props.hub} st={props.st} view={() => props.view} /></If>
    </W>
  );
}
