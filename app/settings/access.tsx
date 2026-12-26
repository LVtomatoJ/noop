// Which addresses may reach the hub.
import { signal, cleanup, View } from "nsh";
import { L } from "../i18n";
import { type Hub } from "../look";
import { Field, FormDialog, showAlert } from "../parts";
import { Badge, Button, colors, dense, Group, H, Icon, IconButton, Input, Para, Row, Spinner, T, V } from "../ui";
import { priv, privIn } from "./parts";

export const SECRETS_HINT = () => L(
  "Entered once here, used by every machine. Stored encrypted in your own cloud, never in the team's data; this app can replace or delete a key but never show it again. A machine's own environment variable is used when no key here has that name.",
  "在这里填一次，所有机器都能用。加密保存在你自己的云端，不进共享数据；客户端只能替换或删除，无法再查看。这里没有的名字，才使用机器自己的同名环境变量。",
);

const ALLOW_HINT = () => L(
  "With entries here, only these networks can open Noob (the app, the web page and the machines). After Save, the primary updates the server within a minute. A range such as 1.2.3.0/24 covers a whole network. Phones on mobile data often change IPv6 addresses, so add their /64.",
  "加上以后，只有这些网络能打开 Noob（客户端、网页和各台机器）。点保存后，主控机会在一分钟内更新线上。可以写网段，如 1.2.3.0/24；手机流量的 IPv6 地址常变，写它的 /64 网段。",
);

type AllowView = { entries: { value: string; mine: boolean }[]; on: boolean; ip: string; machines: string[]; pending: { value: string; at: number; error?: string } | null };
/** Loose shape check before an entry goes into the draft; the Worker parses it for real on Save. */
const ALLOW_ENTRY = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]*:[0-9a-f:.]*)(\/\d{1,3})?$/i;

/** The Worker's IP allow-list (HUB_ALLOW_IPS): edit the rows, then Save once. Nothing where the server has no such list. */
export function AllowIps(props: { hub: Hub }) {
  const view = signal<AllowView | null>(null), failed = signal(false);
  const draft = signal<string[] | null>(null); // null: no edits
  const busy = signal(false), note = signal("");
  const adding = signal(false), entry = signal(""), entryNote = signal("");
  let alive = true, polling = false;
  cleanup(() => { alive = false; });
  const load = async () => {
    const r = await props.hub.api("GET", "/api/allow-ips").catch(() => null);
    if (r?.ok && Array.isArray(r.data.entries)) view.set(r.data as unknown as AllowView);
    failed.set(!r?.ok && r?.status !== 404);
  };
  // after a save, look until the primary has set the secret (the Worker then reports the new list) or reports an error
  const watch = async () => {
    if (polling) return;
    polling = true;
    for (let i = 0; alive && i < 45 && view()?.pending && !view()!.pending!.error; i++) {
      await new Promise((ok) => setTimeout(ok, 4000));
      await load();
    }
    polling = false;
  };
  void load().then(() => { if (view()?.pending) void watch(); });
  const live = () => (view()?.entries ?? []).map((e) => e.value);
  const list = () => draft() ?? live();
  const mine = (v: string) => (view()?.entries ?? []).some((e) => e.value === v && e.mine);
  const dirty = () => draft() !== null && draft()!.join(",") !== live().join(",");
  const remove = (v: string) => { draft.set(list().filter((x) => x !== v)); note.set(""); };
  const openAdd = () => { entry.set(view()?.ip && !list().length ? view()!.ip : ""); entryNote.set(""); adding.set(true); };
  const add = () => {
    const v = entry().trim().toLowerCase();
    if (!ALLOW_ENTRY.test(v)) return entryNote.set(L("Enter an IPv4 or IPv6 address, optionally with /prefix", "请输入 IPv4 或 IPv6 地址，可带 /网段长度"));
    if (list().includes(v)) return entryNote.set(L(`${v} is already on the list`, `${v} 已经在名单里`));
    draft.set([...list(), v]); note.set(""); entry.set(""); entryNote.set(""); adding.set(false);
  };
  const save = async (force = false): Promise<void> => {
    busy.set(true); note.set("");
    const r = await props.hub.api("PUT", "/api/allow-ips", { entries: list(), force }).catch(() => null);
    busy.set(false);
    if (r?.ok) { view.set(r.data as unknown as AllowView); draft.set(null); void watch(); return; }
    const msg = String(r?.data.error ?? L(`Couldn’t save (${r?.status ?? "offline"})`, `保存失败（${r?.status ?? "离线"}）`));
    if (r?.data.code === "machines") {
      const a = await showAlert({
        title: L("Shut out a machine?", "要挡住机器吗？"), description: privIn(msg),
        actions: [{ id: "cancel", label: L("Cancel", "取消"), role: "cancel" }, { id: "save", label: L("Save anyway", "仍然保存"), role: "destructive" }],
      });
      if (a.action === "save") return save(true);
      return;
    }
    note.set(msg);
  };
  const pending = () => view()?.pending;
  const type = (v: string) => { entry.set(v); entryNote.set(""); };
  const useMine = () => <If when={view()?.ip && !list().includes(view()!.ip)}><Button testID="allow-use-mine" variant={dense() ? "secondary" : "ghost"} label={L("Use this device’s IP", "填入本机 IP")} disabled={busy()} onPress={() => type(view()!.ip)} /></If>;
  const wrong = () => <If when={entryNote()}><T testID="allow-entry-note" t="subh" c={colors.warn}>{entryNote()}</T></If>;
  return (
    <If when={view()} else={<If when={failed()}><Group title={L("IP allow-list", "IP 白名单")}><Row testID="allow-failed" title={L("Couldn’t load the list", "名单读取失败")} end={<Button size="sm" label={L("Try again", "重试")} onPress={() => void load()} />} /></Group></If>}>
      <View>{/* one child for the page's gaps: the closed dialog would take a second */}
      <Group testID="allow-ips" title={L("IP allow-list", "IP 白名单")} foot={ALLOW_HINT()}>
        <If when={!list().length}>
          <Row testID="allow-off" icon="globe" iconTint={colors.muted} title={L("Off", "未开启")} sub={L("Any network can open the sign-in page", "任何网络都能打开登录页")} />
        </If>
        <Each of={list()} key={(v) => v}>
          {(v) => (
            <Row testID={`allow-row-${v()}`} icon="lock" iconTint={colors.muted} title={<T t="row" num lines={1}>{priv(v())}</T>}
              end={<H gap={6}>
                <If when={mine(v())}><Badge label={L("This device", "本设备")} /></If>
                <IconButton testID={`allow-remove-${v()}`} icon="close" size="sm" label={L(`Remove ${priv(v())}`, `移除 ${priv(v())}`)} disabled={busy()} onPress={() => remove(v())} />
              </H>} />
          )}
        </Each>
        <If when={dense()} else={<Row testID="allow-add" icon="plus" title={L("Add an IP or range", "添加 IP 或网段")} disabled={busy()} onPress={openAdd} />}>
          <Para>
            <V gap={8}>
              <H gap={8}>
                <Input testID="allow-entry" autoComplete="off" accessibilityLabel={L("IP or range", "IP 或网段")} placeholder={L("IP or range", "IP 或网段")} value={entry()} onChange={type} onSubmit={add} style={{ flex: 1 }} />
                {useMine()}
                <Button testID="allow-confirm" label={L("Add", "添加")} disabled={busy() || !entry().trim()} onPress={add} />
              </H>
              {wrong()}
            </V>
          </Para>
        </If>
        <If when={pending()}>
          <Row testID="allow-pending" lead={pending()?.error ? <Icon name="warning" size={18} tint={colors.warn} /> : <Spinner size={16} tint={colors.muted} />} title={pending()?.error ? L("Not applied", "没有生效") : L("Applying…", "正在生效…")}
            sub={<T t="subh" c={pending()?.error ? colors.warn : colors.muted} select>{pending()?.error ? privIn(pending()!.error!) : L("Waiting for the primary to update the server", "等主控机更新线上")}</T>} />
        </If>
        <If when={dirty() || note()}>
          <Para>
            <V gap={10}>
              <If when={note()}><T testID="allow-note" t="subh" c={colors.warn} select>{privIn(note())}</T></If>
              <H gap={8}>
                <T t="subh" c={colors.muted} style={{ flex: 1 }}>{dirty() ? L("Not saved yet", "还没保存") : ""}</T>
                <Button testID="allow-discard" variant="ghost" label={L("Discard", "放弃修改")} disabled={busy() || !dirty()} onPress={() => { draft.set(null); note.set(""); }} />
                <Button testID="allow-save" variant="primary" label={L("Save", "保存")} loading={busy()} disabled={!dirty()} onPress={() => void save()} />
              </H>
            </V>
          </Para>
        </If>
      </Group>
      <FormDialog testID="allow-editor" open={adding()} onClose={() => adding.set(false)} title={L("Add an IP or range", "添加 IP 或网段")}
        subtitle={view()?.ip ? L(`This device’s IP: ${priv(view()!.ip)}`, `这台设备的 IP：${priv(view()!.ip)}`) : undefined}
        footer={<>
          {useMine()}
          <View style={{ flex: 1 }} />
          <Button testID="allow-cancel" variant="ghost" label={L("Cancel", "取消")} onPress={() => adding.set(false)} />
          <Button testID="allow-confirm" variant="primary" label={L("Add", "添加")} disabled={!entry().trim()} onPress={add} />
        </>}>
        <Field testID="allow-entry" autoFocus label={L("IP or range", "IP 或网段")} placeholder="203.0.113.7 · 203.0.113.0/24 · 2001:db8::/64" value={entry()} onChange={type} onSubmit={add}
          hint={L("It goes on the list. Nothing changes until you save.", "先加到名单里，点保存后才生效。")} />
        {wrong()}
      </FormDialog>
      </View>
    </If>
  );
}
