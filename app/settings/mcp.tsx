// The MCP servers shared by every machine.
import { signal, View } from "nsh";
import { L } from "../i18n";
import { canSignIn, mcpServers, type McpServer, joinCommand, formatPairs, mcpVars, parsePairs, splitCommand, mcpProblem, looksSecret } from "../mcp-servers";
import { Field, TextArea } from "../parts";
import { Button, colors, Row, Segmented, Switch, T, touch } from "../ui";
import { Editor } from "./editor";
import { priv } from "./parts";
import type { Settings } from "./store";

/** A short token may have no recognizable prefix. A credential field still needs a reference. */
function literal(s: McpServer) {
  const sensitive = /(?:^|[-_])(?:authorization|password|secret|token|api[-_]?key)$/i;
  const reference = (v: string) => /^(?:[a-z]+\s+)?\$\{[a-z_]\w*\}$/i.test(v);
  const arg = (s.args ?? []).some((v, i, args) => {
    const [name, ...value] = v.split("=");
    return (sensitive.test(name) || name === "--key") && !reference(value.length ? value.join("=") : args[i + 1] ?? "");
  });
  // A long executable path can look like an opaque token. Still check it for known key prefixes.
  const command = s.command ?? "";
  const path = /^(?:\/|\.{1,2}\/|~\/|[a-z]:[\\/])/i.test(command);
  return arg || looksSecret(path ? "run " + command : command) ||
    Object.entries(s.env ?? s.headers ?? {}).some(([k, v]) => sensitive.test(k) && !!v && !reference(v)) ||
    !!(s.url && (/^https?:\/\/[^/]*@/.test(s.url) || /[?&](?:token|access_token|key|api[_-]?key)=(?!\$\{)[^&]+/i.test(s.url)));
}

export function McpRows(props: { settings: Settings }) {
  const st = props.settings, d = st.mcpDraft;
  const list = () => mcpServers(st.view()?.current.mcp_servers);
  const open = (s?: McpServer) => {
    d.name.set(s?.name ?? ""); d.type.set(s?.type ?? "stdio");
    d.command.set(s?.command ? joinCommand([s.command, ...(s.args ?? [])]) : "");
    d.env.set(formatPairs(s?.env)); d.url.set(s?.url ?? ""); d.headers.set(formatPairs(s?.headers, ": ")); d.note.set("");
    d.editing.set(s?.name ?? "");
  };
  const toggle = async (name: string, enabled: boolean) => {
    if (!st.saving() && (await st.load())) await st.save({ mcp_servers: list().map((s) => s.name === name ? { ...s, enabled } : s) });
  };
  const missing = (s: McpServer) => st.secrets() ? mcpVars(s).filter((v) => !st.secrets()!.some((k) => k.name === v)) : [];
  const auth = st.watchOAuth();
  const signedIn = (name: string) => st.oauth()?.some((o) => o.name === name && o.signed_in);
  const busy = signal("");
  const authorize = async (name: string) => {
    if (busy() || st.saving()) return;
    busy.set(name);
    try {
      if (signedIn(name)) await auth.signOut(name);
      else await auth.signIn(name);
    } finally { busy.set(""); }
  };
  return (
    <>
      <If when={!list().length}><Row title={st.view() ? L("No MCP servers yet", "还没有 MCP 服务") : L("Loading…", "读取中…")} /></If>
      <Each of={list()} key={(s) => s.name}>
        {(s) => (
          <View testID={`mcp-row-${s().name}`}>
            <Row testID={`mcp-edit-${s().name}`} icon="plug" title={s().name} go label={L(`Edit MCP server ${s().name}`, `编辑 MCP 服务 ${s().name}`)}
              onPress={() => open(s())} sub={s().type === "http" ? `HTTP · ${priv(s().url!)}` : joinCommand([s().command ?? "", ...(s().args ?? [])])}
              below={<If when={missing(s()).length}><T t="foot" c={colors.warn} testID={`mcp-missing-${s().name}`}>
                {L(`Set on each machine or add to Keys: ${missing(s()).join(", ")}`, `在各机器上设置，或添加到「密钥」：${missing(s()).join("、")}`)}
              </T></If>} />
            <Row title={s().enabled ? L("Enabled", "已开启") : L("Off", "未开启")}
              sub={canSignIn(s()) && signedIn(s().name) ? <T t="foot" c={colors.muted} testID={`mcp-oauth-state-${s().name}`}>{L("Signed in for every machine", "已登录，所有机器共用")}</T> : undefined}
              end={<>
                <If when={canSignIn(s()) && st.oauth()}>
                  <Button label={signedIn(s().name) ? L("Sign out", "退出") : L("Sign in", "登录")} size={touch ? "md" : "sm"}
                    testID={`mcp-${signedIn(s().name) ? "signout" : "signin"}-${s().name}`}
                    disabled={!!busy() || !!st.saving()} loading={busy() === s().name} onPress={() => void authorize(s().name)} />
                </If>
                <Switch testID={`mcp-enabled-${s().name}`} label={s().name} checked={s().enabled !== false} disabled={!!st.saving()} onChange={(on) => void toggle(s().name, on)} />
              </>} />
          </View>
        )}
      </Each>
      <Row testID="mcp-new" icon="plus" title={L("Add MCP server", "添加 MCP 服务")} onPress={() => open()} disabled={!st.view()} />
      <McpEditor settings={st} />
    </>
  );
}

function McpEditor(props: { settings: Settings }) {
  const st = props.settings, d = st.mcpDraft;
  const isNew = () => d.editing() === "";
  const http = () => d.type() === "http";
  const draft = (enabled = true): McpServer => {
    const name = d.name().trim();
    if (http()) return { name, enabled, type: "http", url: d.url().trim(), headers: parsePairs(d.headers(), ":") };
    const [command = "", ...args] = splitCommand(d.command());
    return { name, enabled, type: "stdio", command, args, env: parsePairs(d.env()) };
  };
  const problem = (s: McpServer, list: McpServer[]) => {
    const p = mcpProblem(s, list.filter((o) => o.name !== d.editing()));
    if (p?.code === "name") return L("Start with a letter or digit. Use up to 40 letters, digits, - or _.", "请以字母或数字开头，只用字母、数字、- 和 _，最多 40 个字符。");
    if (p?.code === "duplicate") return L(`“${s.name}” already exists`, `已经有「${s.name}」了`);
    if (p?.code === "command") return L("Enter the command that starts the server.", "填写启动服务的命令。");
    if (p?.code === "url") return L("Enter a server address starting with https:// or http://.", "请填写以 https:// 或 http:// 开头的服务地址。");
    const lines = (http() ? d.headers() : d.env()).split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.some((line) => line.indexOf(http() ? ":" : "=") < 1)) return http()
      ? L("Use Name: value for each header.", "每个请求头写成 Name: value。") : L("Use KEY=value for each variable.", "每个变量写成 KEY=value。");
    if (p || literal(s)) return L("Add the key under Keys and use ${NAME} here.", "请先在「密钥」里添加密钥，这里写 ${NAME}。");
    return "";
  };
  const save = async (remove = false) => {
    if (!(await st.load())) { d.note.set(st.error()); return false; }
    const list = mcpServers(st.view()?.current.mcp_servers);
    const i = list.findIndex((o) => o.name === d.editing());
    if (!isNew() && i < 0) { d.note.set(L("This server was removed.", "这个服务已被删除。")); return false; }
    if (remove) list.splice(i, 1);
    else {
      const s = draft(list[i]?.enabled), bad = problem(s, list);
      if (bad) { d.note.set(bad); return false; }
      if (i < 0) list.push(s);
      else list[i] = s;
    }
    await st.save({ mcp_servers: list });
    d.note.set(st.error());
    return !st.error();
  };
  const edit = (f: (v: string) => void) => (v: string) => { f(v); d.note.set(""); };
  return (
    <Editor settings={st} id="mcp" open={d.editing() !== undefined} close={() => d.editing.set(undefined)} note={d.note()}
      title={isNew() ? L("Add MCP server", "添加 MCP 服务") : L("Edit MCP server", "编辑 MCP 服务")}
      ready={!!d.name().trim() && !!(http() ? d.url() : d.command()).trim()} action={isNew() ? L("Add", "添加") : L("Save", "保存")} save={() => save()}
      remove={isNew() ? undefined : { question: L(`Delete ${d.editing()} from every machine?`, `从所有机器删除 ${d.editing()}？`), run: () => save(true) }}>
      {() => <>
        <Field label={L("Name", "名称")} value={d.name()} onChange={edit(d.name.set)} placeholder="github" testID="mcp-name" autoFocus={isNew()} />
        <Segmented label={L("Connection", "连接方式")} fill value={d.type()} onChange={(v) => { d.type.set(v); d.note.set(""); }}
          options={[{ value: "stdio", label: L("Command (stdio)", "本地命令（stdio）") }, { value: "http", label: L("Remote (HTTP)", "远程（HTTP）") }] as const} />
        <If when={http()} else={<>
          <Field label={L("Command", "命令")} value={d.command()} onChange={edit(d.command.set)} placeholder="npx -y @modelcontextprotocol/server-github" testID="mcp-command"
            hint={L("Each machine needs this command installed.", "请在每台机器上安装这个命令。")} />
          <TextArea mono minHeight={88} label={L("Environment", "环境变量")} value={d.env()} onChange={edit(d.env.set)} placeholder={"GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}"}
            hint={L("One KEY=value per line. Use ${NAME} for keys.", "每行一个 KEY=value。密钥写成 ${NAME}。")} testID="mcp-env" />
        </>}>
          <Field label={L("Address", "地址")} value={d.url()} onChange={edit(d.url.set)} placeholder="https://mcp.example.com/mcp" testID="mcp-url" keyboardType="url" autoComplete="url" />
          <TextArea mono minHeight={88} label={L("Headers", "请求头")} value={d.headers()} onChange={edit(d.headers.set)} placeholder={"Authorization: Bearer ${EXAMPLE_TOKEN}"}
            hint={L("One Name: value per line. Use ${NAME} for keys.", "每行一个 Name: value。密钥写成 ${NAME}。")} testID="mcp-headers" />
        </If>
      </>}
    </Editor>
  );
}
