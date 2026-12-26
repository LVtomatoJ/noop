// The Cloudflare hub pushes {"$status": …} to clients that ask for ?v=2; the primary's own server must too, or a client
// served straight from it (the phone on tailscale, an app pointed at :8787) would only see a card open or close when it
// reconnects — and the badge counts that dashboard.
import { expect, test } from "bun:test";
import { rmSync, unlinkSync } from "node:fs";
import { P, writeDoc } from "../src/core";
import type { Cfg } from "../src/core";
import { appendEvent, startServer, status } from "../src/server";
import { skillStore } from "../src/skills";
import { setTransport } from "../src/sync";

type Frame = Record<string, any>;

/** A socket that keeps every frame, so a test can wait for the one it wants without racing the 5 s push. */
async function connect(url: string) {
  const ws = new WebSocket(url);
  const frames: Frame[] = [];
  ws.onmessage = (m) => frames.push(JSON.parse(String(m.data)));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error(`cannot open ${url}`));
  });
  return {
    ws,
    frames,
    wait: async (ok: (f: Frame) => boolean) => {
      for (let i = 0; i < 400; i++) {
        const f = frames.find(ok);
        if (f) return f;
        await Bun.sleep(20);
      }
      throw new Error(`no matching frame; got ${JSON.stringify(frames)}`);
    },
  };
}

const start = () => startServer({ server: { host: "127.0.0.1", port: 0, token: "test" } } as Cfg, async () => {}, { statusPushMs: 40 })!;

test("a v=2 client is pushed the dashboard; a plain client only gets the feed", async () => {
  const server = start();
  const base = `ws://127.0.0.1:${server.port}/api/stream?token=test`;
  const watching = await connect(`${base}&v=2`);
  const plain = await connect(base);
  try {
    const first = await watching.wait((f) => !!f.$status);
    expect(Array.isArray(first.$status.decisions)).toBe(true);
    const ev = appendEvent({ from: "hub@test", kind: "notice", text: "dashboard push test" });
    expect((await plain.wait((f) => f.id === ev.id)).text).toBe("dashboard push test");
    expect((await watching.wait((f) => f.id === ev.id)).id).toBe(ev.id);
    expect(plain.frames.some((f) => f.$status)).toBe(false);
  } finally {
    watching.ws.close();
    plain.ws.close();
    server.stop(true);
  }
});

test("a watcher that joins while another is watching still gets the dashboard", async () => {
  const server = start();
  const base = `ws://127.0.0.1:${server.port}/api/stream?v=2&token=test`;
  const first = await connect(base);
  try {
    await first.wait((f) => !!f.$status);
    const late = await connect(base); // nothing changed on the hub: this frame must not wait for a change
    try {
      expect((await late.wait((f) => !!f.$status)).$status).toBeDefined();
    } finally {
      late.ws.close();
    }
  } finally {
    first.ws.close();
    server.stop(true);
  }
}, 15_000);

test("a card opening reaches a watching client without a reconnect", async () => {
  const server = start();
  const watching = await connect(`ws://127.0.0.1:${server.port}/api/stream?v=2&token=test`);
  try {
    await watching.wait((f) => !!f.$status);
    writeDoc(P("decisions", "open", "D-4242.md"), { id: "D-4242", kind: "decision", question: "Ship it?", created: "2026-01-01T00:00:00.000Z" }, "");
    const pushed = await watching.wait((f) => f.$status?.decisions?.some((d: Frame) => d.id === "D-4242"));
    expect(pushed.$status.decisions.find((d: Frame) => d.id === "D-4242")).toMatchObject({ held: false });
  } finally {
    unlinkSync(P("decisions", "open", "D-4242.md"));
    watching.ws.close();
    server.stop(true);
  }
}, 15_000); // one 5 s push interval has to pass

test("without a Worker the primary says how many skill changes wait, as the Worker does", async () => {
  setTransport(null);
  const server = start(), name = `status-${Date.now()}`;
  const watching = await connect(`ws://127.0.0.1:${server.port}/api/stream?v=2&token=test`);
  try {
    const { skills } = (await watching.wait((f) => !!f.$status)).$status;
    await skillStore("/api/skills/propose", { method: "POST", body: { name, files: [{ path: "SKILL.md", text: `---\nname: ${name}\ndescription: d\n---\nx\n` }], note: "n", evidence: ["T-1"] } });
    const now = { mode: skills.mode, pending: skills.pending + 1, rev: skills.rev + 1 };
    expect(((await (await fetch(`http://127.0.0.1:${server.port}/api/status?token=test`)).json()) as Frame).skills).toEqual(now);
    expect((await watching.wait((f) => f.$status?.skills.rev === now.rev)).$status.skills).toEqual(now);
  } finally {
    watching.ws.close();
    server.stop(true);
  }
}, 15_000);

test("a failure stays in the dashboard for three days, however much finished since", () => {
  const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const task = (dir: string, id: string, h: number) => writeDoc(P("tasks", dir, `${id}.md`), { id, title: id, finished: ago(h), claimed_by: "h1" }, "x\n\n## Run 2026-12-01 · h1 · claude\n**done** — did it\n");
  try {
    task("failed", "T-6100", 5); task("failed", "T-6101", 80);
    for (let i = 0; i < 25; i++) task("done", `T-62${10 + i}`, 1 + i / 100);
    const ids = status().recent.map((t) => t.id);
    expect(ids.filter((id) => /^T-61/.test(id))).toEqual(["T-6100"]);
    expect(ids.filter((id) => /^T-62/.test(id)).length).toBeLessThanOrEqual(20);
  } finally { for (const d of ["done", "failed"]) rmSync(P("tasks", d), { recursive: true, force: true }); }
});

test("an automation's failure leaves the dashboard once a later run went well, quiet or not", () => {
  const run = (dir: string, id: string, h: number, source: string, said = "did it") => writeDoc(P("tasks", dir, `${id}.md`),
    { id, title: id, source, finished: new Date(Date.now() - h * 3_600_000).toISOString(), claimed_by: "h1" }, `x\n\n## Run 2026-12-01 · h1 · claude\n**${dir}** — ${said}\n`);
  try {
    run("failed", "T-6301", 5, "routine:sweep"); run("done", "T-6302", 4, "approved:routine:sweep", "no change");
    run("failed", "T-6303", 3, "routine:sweep"); // it broke again since
    run("failed", "T-6304", 5, "routine:other"); run("done", "T-6305", 6, "routine:other"); // went well before, not after
    run("failed", "T-6306", 5, "owner");
    expect(status().recent.filter((t) => t.state === "failed").map((t) => t.id).sort()).toEqual(["T-6303", "T-6304", "T-6306"]);
  } finally { for (const d of ["done", "failed"]) rmSync(P("tasks", d), { recursive: true, force: true }); }
});
