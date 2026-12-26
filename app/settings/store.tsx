// The hub's settings as the pages edit them: loading, saving, and what a save answered.
import { cleanup, signal, openUrl } from "nsh";
import { type SettingsView, settingsShown } from "../hub";
import { L } from "../i18n";
import { type Hub } from "../look";
import { invalidatedOAuthServers } from "../mcp-servers";
import { createSettingsToast } from "../settings-toast";

/** The team's settings, shared by the settings page and the pages it pushes on phones. */
export function createSettings(hub: Hub) {
  const view = signal<SettingsView | null>(null);
  const error = signal("");
  const toast = createSettingsToast();
  const saving = signal(0);
  let writes = Promise.resolve();
  let revision = 0;
  let confirmed: SettingsView | null = null;
  const pending: { patch: Record<string, unknown> }[] = [];
  function merge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
    const result = { ...base };
    for (const [key, value] of Object.entries(patch)) {
      const previous = result[key];
      result[key] = value && typeof value === "object" && !Array.isArray(value)
        ? merge(previous && typeof previous === "object" && !Array.isArray(previous) ? previous as Record<string, unknown> : {}, value as Record<string, unknown>)
        : value;
    }
    return result;
  }
  function refresh() {
    if (!confirmed) return;
    const current = pending.reduce((state, item) => merge(state, item.patch), confirmed.current);
    view.set(settingsShown({ ...confirmed, current }));
  }
  let loading: Promise<boolean> | null = null;
  /** Reads them again; false when that failed (`error` says why). A list is saved whole, so an edit of one waits for this:
   *  made on what was read earlier, it would delete what another device has added since. */
  const load = (): Promise<boolean> => {
    error.set("");
    const started = revision;
    return loading ??= hub.settings()
      .then((v) => {
        if (started === revision && !saving()) {
          const prev = confirmed;
          confirmed = v;
          try {
            refresh();
          } catch (e) {
            confirmed = prev;
            throw e;
          }
        }
        return true;
      })
      .catch((e) => {
        if (started === revision && !saving()) error.set(String((e as { message?: unknown })?.message ?? e));
        return false;
      })
      .finally(() => {
        loading = null;
      });
  };
  /** `quiet`: the page says itself what was saved. */
  async function save(patch: Record<string, unknown>, quiet = false) {
    revision++;
    error.set("");
    toast.dismiss();
    saving.update((n) => n + 1);
    const item = { patch };
    pending.push(item);
    refresh();
    try {
      const request = writes.then(() => hub.settings(patch));
      writes = request.then(() => {}, () => {});
      const saved = await request;
      if ("mcp_servers" in patch) {
        const removed = invalidatedOAuthServers(confirmed?.current.mcp_servers, saved.current.mcp_servers);
        if (removed.length) oauth.update((rows) => rows?.filter((r) => !removed.includes(r.name)) ?? null);
      }
      confirmed = saved;
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      pending.splice(pending.indexOf(item), 1);
      refresh();
      saving.update((n) => n - 1);
      if (!quiet && !saving() && !error()) {
        toast.show(L("Saved", "已保存"));
      }
    }
  }
  // the command being added in 常用指令 (kept here: the settings page may be laid out again while typing)
  /** The command editor: `editing` is undefined when closed, "" for a new command, else the name being edited. */
  const commandDraft = { name: signal(""), text: signal(""), editing: signal<string | undefined>(undefined), note: signal("") };
  /** The MCP server editor: `editing` as for commands. */
  const mcpDraft = { editing: signal<string | undefined>(undefined), name: signal(""), type: signal<"stdio" | "http">("stdio"), command: signal(""), env: signal(""), url: signal(""), headers: signal(""), note: signal("") };
  /** The team's shared keys (names only: values never come back to the app) and the key editor. */
  const secrets = signal<{ name: string; updated: string }[] | null>(null);
  const loadSecrets = async () => {
    const r = await hub.api("GET", "/api/secrets");
    if (r.ok && Array.isArray(r.data.secrets)) secrets.set(r.data.secrets as { name: string; updated: string }[]);
  };
  const putSecret = async (name: string, value: string | null) => {
    saving.update((n) => n + 1);
    const r = await hub.api("PUT", "/api/secrets", { name, value });
    saving.update((n) => n - 1);
    if (r.ok && Array.isArray(r.data.secrets)) { secrets.set(r.data.secrets as { name: string; updated: string }[]); toast.show(L("Saved", "已保存")); return true; }
    error.set(String(r.data.error ?? L(`Couldn’t save the key (${r.status})`, `密钥保存失败（${r.status}）`)));
    return false;
  };
  /** The stored values of AI-account credentials (keys, tokens, hosts), for the account editor; other secrets never come back. */
  const revealSecrets = async (names: string[]): Promise<Record<string, string>> => {
    if (!names.length) return {};
    const r = await hub.api("POST", "/api/secrets/reveal", { names }).catch(() => null);
    return r?.ok && r.data.values && typeof r.data.values === "object" ? (r.data.values as Record<string, string>) : {};
  };
  /** Every online machine's AI accounts as it last reported them (state, cooldown, which one is in use). */
  const hostAccounts = () => (hub.status()?.hosts ?? []).flatMap((h) => (h.accounts ?? []).map((a) => ({ ...a, host: h.host })));
  const secretDraft = { editing: signal<string | undefined>(undefined), name: signal(""), value: signal(""), note: signal("") };
  /** Remote MCP servers signed in once for every machine (the Worker keeps and renews the tokens; none come here). */
  const oauth = signal<{ name: string; signed_in: boolean; expires_at?: number; renewable: boolean }[] | null>(null);
  /** Owned by the MCP page. A late response after leaving it must not restart polling. */
  function watchOAuth() {
    const opened = new Set<string>();
    let left = false, until = 0, looking = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cleanup(() => { left = true; clearTimeout(timer); });
    const load = async () => {
      const r = await hub.api("GET", "/api/mcp-oauth");
      if (!left && r.ok && Array.isArray(r.data.servers)) oauth.set(r.data.servers as never);
    };
    void load();
    // Share one request every three seconds until sign-in finishes or the last link expires.
    const look = () => {
      if (left || looking || !opened.size) return;
      if (Date.now() >= until) { opened.clear(); return; }
      looking = true;
      timer = setTimeout(async () => {
        await load();
        looking = false;
        if (left) return;
        for (const o of oauth() ?? []) if (o.signed_in) opened.delete(o.name);
        look();
      }, 3000);
    };
    const signIn = async (name: string) => {
      error.set("");
      const r = await hub.api("POST", "/api/mcp-oauth/start", { name });
      if (left) return;
      if (!r.ok || typeof r.data.url !== "string") return error.set(String(r.data.error ?? L(`Couldn’t start signing in (${r.status})`, `无法开始登录（${r.status}）`)));
      const result = await openUrl(r.data.url).catch(() => ({ opened: false }));
      if (left) return;
      if (!result.opened) return error.set(L("Could not open the sign-in page", "无法打开登录页面"));
      toast.show(L("Finish signing in in the browser, then come back", "在浏览器里完成登录后回到这里"));
      opened.add(name);
      until = Date.now() + 600_000;
      look();
    };
    const signOut = async (name: string) => {
      error.set("");
      const r = await hub.api("DELETE", `/api/mcp-oauth?name=${encodeURIComponent(name)}`);
      if (left) return;
      if (!r.ok || !Array.isArray(r.data.servers)) return error.set(String(r.data.error ?? L(`Couldn’t sign out (${r.status})`, `退出登录失败（${r.status}）`)));
      opened.delete(name);
      oauth.set(r.data.servers as never);
      toast.show(L("Signed out", "已退出登录"));
    };
    return { signIn, signOut };
  }
  /** The account editor is asked for, from the bar of the AI accounts page. */
  const addAccount = signal(false);
  return { hub, addAccount, view, error, toast, saving, load, save, commandDraft, mcpDraft, secrets, loadSecrets, putSecret, revealSecrets, hostAccounts, secretDraft, oauth, watchOAuth };
}
export type Settings = ReturnType<typeof createSettings>;
