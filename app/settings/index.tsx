// Settings: what is set, said in words. On a phone an index whose rows open their pages; in a window a list beside the
// section picked in it.
import { effect, type JSX, lifecycle, signal, untracked, View } from "nsh";
import type { Desk, Route, Section as Id } from "../desk";
import { autonomyLabel, BUILTIN_COMMANDS, clock, type DiscordView, mediaDaysOf, savedCommands } from "../hub";
import { L, LANGS, lang } from "../i18n";
import { themePref, themeTitle } from "../look";
import { mcpServers } from "../mcp-servers";
import { Problem } from "../parts";
import { NotifySettings, notifyModel } from "../push";
import { BarButton, colors, dense, focusRing, Group, H, Icon, type IconName, Indicator, ListColumn, ListGroup, ListRow, raise, Row, Screen, SearchField, SettingsGroup as Wrap, T } from "../ui";
import { corner } from "../ui/tokens";
import { SECRETS_HINT } from "./access";
import { AccountSettings, Appearance, connLabel, connStatus, email, readEmail } from "./account";
import { AccountRows, MCP_HINT } from "./accounts";
import { CommandRows } from "./commands";
import { DiscordSettings } from "./discord";
import { McpRows } from "./mcp";
import { hostText } from "./parts";
import { LEVEL_SHORT, PermissionSettings } from "./permissions";
import { SecretRows } from "./secrets";
import { SlackSettings, slackShort } from "./slack";
import { StorageSettings } from "./storage";
import { fleetLine, revLine, VersionSettings } from "./version";

/** Each section's name and icon, and words that find it in the search besides its name (what is on its page), in both languages. */
const SECTIONS = (): Record<Id, [title: string, icon: IconName, words: string]> => ({
  notify: [L("Notifications", "通知"), "bell", "push quiet hours alerts 推送 免打扰 提醒"],
  permissions: [L("Permissions", "权限"), "shield", "autonomy approval policy rules gates 自主 审批 规则 边界"],
  commands: [L("Commands", "常用指令"), "cmd", "slash prompts 指令 斜杠"],
  mcp: [L("MCP & keys", "MCP 和密钥"), "plug", "servers tools keys secrets oauth 服务 工具 密钥"],
  claude: [L("AI accounts", "AI 账号"), "key", "claude codex antigravity token api key subscription account 令牌 订阅 账号 额度"],
  slack: ["Slack", "bubble", "messages reply mentions dm token workspace 消息 回复 提及 私信 令牌 工作区"],
  discord: ["Discord", "chat", "community server bot channels forum digest questions 社区 服务器 机器人 频道 论坛 汇总 问题"],
  general: [L("Appearance & language", "外观与语言"), "sun", ""],
  storage: [L("Storage", "存储"), "image", "images media retention disk 图片 保留 媒体 磁盘"],
  version: [L("Version", "版本"), "refresh", "update upgrade machines code 更新 升级 代码"],
  account: [L("Account & connection", "账号与连接"), "person", "sign out logout server language appearance theme dark light ip allow privacy hide show email 退出 登录 服务器 语言 外观 深色 浅色 白名单 隐私 隐藏 显示 邮箱"],
});
/** A window's list. Appearance and language are on its account page, which the phone keeps short. */
const GROUPS: Id[][] = [["notify", "permissions"], ["commands", "mcp", "claude", "slack", "discord"], ["storage", "version", "account"]];
const titleOf = (id: Id) => SECTIONS()[id][0];
const to = (section: Id): Route => ({ name: "setting", section });

/** The AI accounts in a few words: how many some machine can use now, and what the others wait for. */
export function accountsLine(list: { cli: string; name: string; state: string; until?: string }[], now = Date.now()): { ok: number; note: string } | null {
  const best = new Map<string, { state: string; until: string }>(), rank = ["ok", "cooldown", "login"];
  for (const a of list) {
    const key = `${a.cli}:${a.name}`, was = best.get(key), state = a.state === "cooldown" && a.until && Date.parse(a.until) <= now ? "ok" : a.state;
    if (rank.includes(state) && (!was || rank.indexOf(state) < rank.indexOf(was.state) || (state === was.state && (a.until ?? "") < was.until))) best.set(key, { state, until: a.until ?? "" });
  }
  if (!best.size) return null;
  const of = (state: string) => [...best.values()].filter((a) => a.state === state);
  const login = of("login").length, out = of("cooldown").length, next = of("cooldown").map((a) => a.until).filter(Boolean).sort()[0];
  const back = next ? clock(next, new Date(now)) : "";
  return { ok: of("ok").length, note: [
    login ? L(`${login} to sign in`, `${login} 个要登录`) : "",
    out ? (back ? (out === 1 ? L(`1 back at ${back}`, `1 个 ${back} 恢复`) : L(`${out} out of quota, back from ${back}`, `${out} 个额度用完，最早 ${back} 恢复`)) : L(`${out} out of quota`, `${out} 个额度用完`)) : "",
  ].filter(Boolean).join(L(", ", "，")) };
}
/** Discord's state, or the step it waits for. No view: the primary is too old to report it. */
const discordShort = (v: DiscordView | undefined) => {
  if (!v) return L("Update first", "要先更新");
  if (v.state === "connected") return v.rules.guilds.some((g) => g.channels.length) ? L("Connected", "已连接") : v.guilds?.length ? L("Pick channels", "要选频道") : L("Invite the bot", "要邀请 Bot");
  return { connecting: L("Connecting…", "连接中…"), setup: L("Needs the bot token", "要填 Bot 令牌"), error: L("Can’t connect", "连接失败"), off: L("Off", "未开启") }[v.state] ?? L("Off", "未开启");
};

/** Reads the settings as a page of them opens, and when the app is in front again: another device may have changed them. */
function read(d: Desk) {
  d.settings.load();
  effect(() => { if (lifecycle() === "active") untracked(d.settings.load); });
}

/** What each section is set to now; nothing until it is known. Only from what the app has: the list asks for nothing. */
function states(d: Desk) {
  const view = d.settings.view, notify = notifyModel(d.push, view, d.settings.save);
  const accounts = () => { // as on their page: only what the order of use may take
    const all = d.settings.hostAccounts(), order = view()?.effective.clis ?? ["claude", "codex"];
    return accountsLine(all.filter((a) => order.includes(a.cli))) ?? (all.length ? { ok: 0, note: "" } : null);
  };
  const say: Partial<Record<Id, () => string | undefined>> = {
    notify: notify.short,
    permissions: () => autonomyLabel(view()?.effective.autonomy ?? ""),
    commands: () => { const n = BUILTIN_COMMANDS().length + savedCommands(view()).length; return view() ? L(`${n}`, `${n} 条`) : undefined; },
    mcp: () => { const n = mcpServers(view()?.current.mcp_servers).length; return !view() ? undefined : n ? L(`${n} ${n === 1 ? "server" : "servers"}`, `${n} 个服务`) : L("No servers", "没有服务"); },
    claude: () => { const a = accounts(); return a ? L(`${a.ok} usable`, `${a.ok} 个可用`) : undefined; },
    slack: () => (view() ? slackShort(view()!.effective.slack) ?? L("Update first", "要先更新") : undefined),
    discord: () => (view() ? discordShort(view()!.effective.discord) : undefined),
    general: () => L(themeTitle(themePref()), `${themeTitle(themePref())}，${LANGS.find((l) => l.id === lang())?.label}`), // no room for both in English
    storage: () => (view() ? L(`${mediaDaysOf(view())} days`, `${mediaDaysOf(view())} 天`) : undefined),
    version: () => (fleetLine(d.hub)?.busy ? L("Updating…", "正在更新…") : revLine(d.hub.status()?.hosts)),
    account: () => hostText(d.hub.cfg.url),
  };
  return { accounts, of: (id: Id) => say[id]?.() };
}

// ---------------------------------------------------------------- a phone's index

/** One of the two things worth a look before the rest, its answer large. */
function Tile(props: { id: Id; desk: Desk; say: string; foot?: string; warn?: boolean; children?: JSX.Element }) {
  return (
    <View role="button" testID={`settings-section-${props.id}`} accessibilityLabel={props.say} onPress={() => props.desk.open(to(props.id))} activeStyle={{ opacity: 0.8 }} focusStyle={focusRing()}
      style={{ flex: 1, minWidth: 0, minHeight: 106, justifyContent: "space-between", paddingVertical: 12, paddingHorizontal: 16, borderRadius: corner.card, borderCurve: "continuous", ...raise() }}>
      <H style={{ justifyContent: "space-between" }}><T t="subh" c={colors.muted} lines={1} fit style={{ flexShrink: 1 }}>{titleOf(props.id)}</T><View style={{ marginRight: -4, opacity: 0.7 }}><Icon name="chevron" size={16} weight={2.4} tint={colors.muted} /></View></H>
      <H gap={5} style={{ minHeight: 40, alignItems: "baseline" }}>{props.children}</H>
      <T t="foot" w={props.warn ? 500 : 400} c={props.warn ? colors.warn : colors.muted} lines={1}>{props.foot ?? " "}</T>
    </View>
  );
}

export function SettingsPage(props: { desk: Desk }) {
  const d = props.desk, s = states(d);
  read(d);
  readEmail();
  const level = () => d.settings.view()?.effective.autonomy ?? "";
  const row = (id: Id) => <Row testID={`settings-section-${id}`} icon={SECTIONS()[id][1]} title={titleOf(id)} trail={s.of(id)} label={[titleOf(id), s.of(id)].filter(Boolean).join(L(", ", "，"))} go onPress={() => d.open(to(id))} />;
  return (
    <Screen testID="phone-settings" title={L("Settings", "设置")} gap={20}>
      <Problem testID="settings-note" text={d.settings.error()} again={d.settings.view() ? undefined : d.settings.load} />
      <Group>
        <Row testID="settings-section-account" minHeight={78} go onPress={() => d.open(to("account"))} label={[titleOf("account"), email(d) || hostText(d.hub.cfg.url), connLabel(d.hub.conn())].join(L(", ", "，"))}
          title={<T t="title2" lines={1}>{email(d) || hostText(d.hub.cfg.url)}</T>}
          sub={<H gap={7}><Indicator status={connStatus(d.hub.conn())} /><T testID="settings-conn" t="subh" c={colors.muted} lines={1}>{connLabel(d.hub.conn())}</T></H>} />
      </Group>
      <H gap={12} style={{ alignItems: "stretch" }}>
        <Tile desk={d} id="permissions" say={[titleOf("permissions"), autonomyLabel(level()), LEVEL_SHORT()[level()]].filter(Boolean).join(L(", ", "，"))} foot={LEVEL_SHORT()[level()]}>
          <T t="title" lines={1} fit style={{ lineHeight: 40, flexShrink: 1 }}>{autonomyLabel(level())}</T>
        </Tile>
        <Tile desk={d} id="claude" say={[titleOf("claude"), s.of("claude"), s.accounts()?.note].filter(Boolean).join(L(", ", "，"))} foot={s.accounts()?.note} warn>
          <If when={s.accounts()}>{(a) => <><T w={700} num style={{ fontSize: 38, lineHeight: 40, letterSpacing: -1 }}>{String(a().ok)}</T><T t="subh" c={colors.muted} lines={1} style={{ flexShrink: 1 }}>{L("usable", "个可用")}</T></>}</If>
        </Tile>
      </H>
      <Group title={L("Tools", "工具")}>{row("commands")}{row("mcp")}{row("slack")}{row("discord")}</Group>
      <Group title={L("System", "系统")}>{row("notify")}{row("general")}{row("storage")}{row("version")}</Group>
    </Screen>
  );
}

// ---------------------------------------------------------------- a window's list

export function SettingsList(props: { desk: Desk }) {
  const d = props.desk, s = states(d);
  d.settings.load();
  const query = signal("");
  const found = () => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean);
    return GROUPS.map((g) => g.filter((id) => words.every((w) => `${titleOf(id)} ${id} ${SECTIONS()[id][2]}`.toLowerCase().includes(w)))).filter((g) => g.length);
  };
  return (
    <ListColumn testID="settings-list" title={L("Settings", "设置")} width={dense() ? 272 : undefined}>
      <SearchField testID="settings-search" value={query()} onChange={query.set} onClear={() => query.set("")} onSubmit={() => { const id = found()[0]?.[0]; if (id) d.pick(to(id)); }}
        placeholder={L("Search settings", "搜索设置")} clearLabel={L("Clear search", "清除搜索")} style={{ marginHorizontal: 2 }} />
      <Each of={found()} key={(g) => g[0]}>
        {(g) => (
          <ListGroup>
            <Each of={g()} key={(id) => id}>
              {(id) => <ListRow testID={`settings-tab-${id()}`} icon={SECTIONS()[id()][1]} title={titleOf(id())} trail={s.of(id())} label={[titleOf(id()), s.of(id())].filter(Boolean).join(L(", ", "，"))}
                selected={d.selected(to(id())) || (id() === "account" && d.selected(to("general")))} onPress={() => d.pick(to(id()))} />}
            </Each>
          </ListGroup>
        )}
      </Each>
      <If when={!found().length}><T testID="settings-search-empty" t="subh" c={colors.muted} style={{ paddingHorizontal: 10 }}>{L("No settings match", "没有匹配的设置")}</T></If>
    </ListColumn>
  );
}
export const firstSetting = (): Route => to("notify");

// ---------------------------------------------------------------- one section

export function SettingPage(props: { desk: Desk; section: Id }) {
  const d = props.desk, id = props.section;
  read(d);
  const own = { settings: d.settings }, team = { hub: d.hub, ...own, Wrap };
  const body = () => {
    switch (id) {
      case "notify": return <NotifySettings desk={d} />;
      case "permissions": return <PermissionSettings desk={d} />;
      case "commands": return <Wrap title="" hint={L("Type / in the message box to use one. Built-in commands perform an action; ones you add send a message to Noob.", "在输入框里输入 / 选用。内置指令执行操作，你添加的指令把一段话发给 Noob。")}><CommandRows {...own} /></Wrap>;
      case "mcp": return <>
        <Wrap title={L("MCP servers", "MCP 服务")} hint={MCP_HINT()}><McpRows {...own} /></Wrap>
        <Wrap title={L("Keys", "密钥")} hint={SECRETS_HINT()}><SecretRows {...own} /></Wrap>
      </>;
      case "claude": return <AccountRows {...own} />;
      case "slack": return <SlackSettings {...team} />;
      case "discord": return <DiscordSettings {...own} Wrap={Wrap} />;
      case "general": return <Appearance />;
      case "storage": return <StorageSettings desk={d} />;
      case "version": return <VersionSettings desk={d} />;
      case "account": return <AccountSettings desk={d} />;
    }
  };
  return (
    <Screen testID={d.wide() ? `settings-${id}` : `phone-settings-${id}`} title={titleOf(id)} head="small" width={620} gap={d.wide() ? 24 : 18}
      actions={id === "claude" ? <BarButton icon="plus" label={L("Add account", "添加账号")} testID="account-new" disabled={!d.settings.secrets()} onPress={() => d.settings.addAccount.set(true)} /> : d.wide() ? <BarButton testID="ask-here" primary icon="compose" text={L("Hand over a job", "交代一件事")} label={L("Hand over a job", "交代一件事")} onPress={() => d.ask()} /> : undefined}>
      <Problem testID="settings-note" text={d.settings.error()} again={d.settings.view() ? undefined : d.settings.load} />
      {body()}
    </Screen>
  );
}
