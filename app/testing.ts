// What the tests of the whole app share: a hub that answers, and where they start.
export const URL = "http://hub.test:8787";
// most tests start in the chat (the workbench is the first page otherwise) with the projects open in the sidebar
export const STORAGE = {
  "hub.url": URL, "hub.token": "tok", "hub.home": "chat", "hub.channelsOpen": "1",
  "hub.test.retryMs": "150", "hub.test.undoMs": "600",
};
export const ts = (min: number) => new Date(Date.now() - (60 - min) * 60000).toISOString();

export const events = [
  { id: "e1", ts: ts(1), from: "lead@mac", kind: "notice", text: "开始处理 `T-0007`，*很快*完成" },
  {
    id: "e2", ts: ts(2), from: "hub", kind: "decision", ref: "D-0001",
    text: "要不要升级依赖？建议：B", options: ["A: 不升级", "B: 升级", "C: 先评估"],
  },
  {
    id: "e3", ts: ts(3), from: "hub", kind: "proposals", ref: "P-0002",
    text: "待批准清单", options: ["1 写测试", "2 修文档", "all", "none"],
  },
  { id: "e4", ts: ts(4), from: "owner", kind: "owner", text: "P-0002 1" },
  { id: "e5", ts: ts(5), from: "hub", kind: "system", text: "⚙️ 设置已更新：{\"routines\":{}}" },
  { id: "e6", ts: ts(6), from: "dev@linux-box", kind: "notice", text: "T-0005 修好了，见 https://github.com/acme/app/pull/42" },
];
export const status = {
  tasks: { proposed: 1, inbox: 2, active: 1, blocked: 0, failed: 0, done: 9 },
  active: [{ id: "T-0007", title: "截图检查 gallery", agent: "dev", host: "linux-box" }],
  decisions: [{ id: "D-0001", kind: "decision", question: "要不要升级依赖？", held: true }],
  recent: [{ id: "T-0005", title: "修复登录页", agent: "dev", host: "linux-box", state: "done", finished: ts(30), updated: ts(30) }],
  hosts: [{
    host: "linux-box", caps: ["os:linux", "arch:x64", "cli:claude"], primary: true, seen: ts(59), busy: 1,
    stats: { loadRatio: 0.42, cores: 8, memFreePct: 40, diskFreeGB: 120, diskFreePct: 60 },
    os: "linux", arch: "x64", lan: "192.168.1.20", clis: ["claude"], accounts: [{ cli: "claude", name: "default", state: "ok" }],
    running: [{ id: "T-0007", title: "截图检查 gallery", agent: "dev", started: ts(50) }],
    recent: [{ id: "T-0005", title: "修复登录页", state: "done", finished: ts(30) }],
    rev: "c1cc0851234567890abcdef1234567890abcdef0", rev_url: "https://github.com/acme/noop/commit/c1cc0851234567890abcdef1234567890abcdef0",
  }],
};

export const prDecision = {
  id: "e7", ts: ts(7), from: "hub", kind: "decision", ref: "D-H0003",
  text: "合并 nsh #747 吗？按 D-H0002 的反馈改好了，见 `nsh#1` 和 other#3\n\n建议：*A*",
  options: ["A: squash 合并 https://github.com/acme/nsh/pull/747 — 进入发布", "B: 继续修改"],
};

export function hub(posts: { text: string; reply_to?: string }[], extra: unknown[] = []) {
  return {
    [`GET ${URL}/api/feed`]: { body: { events: [...events, ...extra] } },
    [`GET ${URL}/api/feed?*`]: { body: { events: [] } },
    [`GET ${URL}/api/status`]: { body: status },
    [`POST ${URL}/api/messages`]: (r: { body?: string | null }) => {
      const m = JSON.parse(r.body!);
      posts.push(m);
      return { body: { id: `o${posts.length}`, ts: new Date().toISOString(), from: "owner", kind: "owner", text: m.text, ref: m.reply_to, client_id: m.client_id, ...(m.channel ? { channel: m.channel } : {}) } };
    },
  };
}

export type Auth = { starts: unknown[]; verifies: unknown[]; logouts: number };
export function auth(log: Auth, opts: { start?: number; code?: string } = {}) {
  return {
    [`POST ${URL}/api/auth/start`]: (r: { body?: string | null }) => {
      log.starts.push(JSON.parse(r.body!));
      return opts.start ? { status: opts.start, body: { error: opts.start === 429 ? "请求太频繁" : "email not configured" } } : { body: { ok: true } };
    },
    [`POST ${URL}/api/auth/verify`]: (r: { body?: string | null }) => {
      const b = JSON.parse(r.body!);
      log.verifies.push(b);
      return b.code === (opts.code ?? "AB12CD34") ? { body: { session: "sess" } } : { status: 401, body: { error: "bad code" } };
    },
    [`POST ${URL}/api/auth/logout`]: () => {
      log.logouts++;
      return { body: { ok: true } };
    },
  };
}
export const newLog = (): Auth => ({ starts: [], verifies: [], logouts: 0 });

export const here = (f: string) => decodeURIComponent(new (globalThis as any).URL(`./${f}`, import.meta.url).pathname);
