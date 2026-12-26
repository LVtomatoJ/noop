// The whole Worker (cloud/src/index.ts) running in this process over bun:sqlite: what a deployed hub answers, without
// Cloudflare. For tests, and `bun test/hub-local.ts <sqlite file> <port>` serves it (test/skills-e2e.sh).
import { Database } from "bun:sqlite";

const stub = { "cloudflare:workers": { DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} } }, "cloudflare:email": { EmailMessage: class {} }, "cloudflare:sockets": { connect: () => { throw new Error("no network here"); } } };
(globalThis as any).WebSocketRequestResponsePair ??= class {};

export const MACHINE = "machine-key";
export async function localHub(file = ":memory:", env: Record<string, string> = {}) {
  // each time: Bun 1.5 forgets it after a test file that used `mock.module`, and the next file gets this module as it is
  Bun.plugin({ name: "cloudflare", setup(b) { for (const [name, exports] of Object.entries(stub)) b.module(name, () => ({ exports, loader: "object" })); } });
  const workerModule = "../cloud/src/index"; // its Workers types are not this project's
  const { Hub } = await import(workerModule);
  const db = new Database(file, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  const conv = (v: unknown) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
  // Cloudflare hands BLOBs back as ArrayBuffer
  const back = (r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v]));
  const exec = (q: string, ...b: unknown[]) => {
    if (!b.length && q.trim().replace(/;\s*$/, "").includes(";")) { db.exec(q); return { toArray: () => [], one: () => ({}), rowsRead: 0, rowsWritten: 0 }; }
    const rows = db.query(q).all(...b.map(conv) as any[]).map(back);
    return { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const ctx = { storage: { sql: { exec, databaseSize: 0 }, transactionSync: (f: () => void) => db.transaction(f)(), setAlarm() {}, getAlarm: async () => null }, setWebSocketAutoResponse() {}, getWebSockets: () => [], getTags: () => [], waitUntil() {} };
  const hub = new Hub(ctx, { HUB_TOKEN: MACHINE, ...env });
  Object.assign(hub, { ctx, env: { HUB_TOKEN: MACHINE, ...env } }); // another test file may have stubbed DurableObject with an empty class
  const session: string = await hub.newSession("owner@example.com", "test");
  const call = async (token: string, path: string, init: { method?: string; body?: unknown } = {}, host = "h1") => {
    const r: Response = await hub.fetch(new Request(`http://hub${path}`, { method: init.method ?? (init.body ? "POST" : "GET"), body: init.body === undefined ? undefined : JSON.stringify(init.body), headers: { authorization: `Bearer ${token}`, "x-noop-host": host } }));
    return { status: r.status, json: await r.json().catch(() => ({})) as any };
  };
  return { hub, session, machine: call.bind(null, MACHINE), owner: call.bind(null, session), call };
}

if (import.meta.main) {
  const [file, port = "0"] = Bun.argv.slice(2);
  const h = await localHub(file);
  const srv = Bun.serve({ hostname: "127.0.0.1", port: Number(port), fetch: (req) => h.hub.fetch(req) });
  console.log(JSON.stringify({ url: `http://127.0.0.1:${srv.port}`, machine: MACHINE, session: h.session }));
}
