import { expect, test } from "bun:test";
import { loginSpawn } from "../src/accounts";

test("codex device login runs without a script wrapper on every platform", () => {
  const cmd = ["codex", "login", "--device-auth"];
  for (const platform of ["darwin", "linux", "win32"]) expect(loginSpawn("codex", cmd, platform, true)).toEqual({ argv: cmd, pty: false });
});

test("claude setup-token gets a real pseudo-terminal on macOS instead of BSD script", () => {
  const cmd = ["claude", "setup-token"];
  expect(loginSpawn("claude", cmd, "darwin", true)).toEqual({ argv: cmd, pty: true });
  expect(loginSpawn("claude", cmd, "linux", true)).toEqual({ argv: ["script", "-qfec", "'claude' 'setup-token'", "/dev/null"], pty: false });
  expect(loginSpawn("claude", cmd, "win32", false)).toEqual({ argv: cmd, pty: false });
});

test.skipIf(process.platform !== "darwin")("a piped child under the macOS plan is not wrapped in script (no tcgetattr exit 1)", async () => {
  const { argv } = loginSpawn("codex", ["sh", "-c", "echo https://example.test/device ABCD-12345"], "darwin");
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const [out, err] = [await new Response(proc.stdout).text(), await new Response(proc.stderr).text()];
  expect(await proc.exited).toBe(0);
  expect(err).not.toContain("tcgetattr");
  expect(out).toContain("ABCD-12345");
});

test.skipIf(process.platform === "win32")("the pty plan gives the child a terminal and accepts typed input", async () => {
  let out = "";
  const proc = Bun.spawn(["sh", "-c", "test -t 0 && echo TTY; read x; echo got:$x"], {
    terminal: { cols: 500, rows: 50, data: (_t, d) => { out += new TextDecoder().decode(d); } },
  });
  proc.terminal!.write("abc\r");
  expect(await proc.exited).toBe(0);
  expect(out).toContain("TTY");
  expect(out).toContain("got:abc");
});

test("login commands never receive Claude prompt settings", async () => {
  const { loginArgv, accountEnv } = await import("../src/accounts");
  for (const auth of ["oauth", "api", undefined] as const) {
    expect(loginArgv({ cli: "claude", name: "default", dir: "", default: true, auth })).toEqual(["claude", "setup-token"]);
    const codex = { cli: "codex", name: "default", dir: "", default: true, auth } as const;
    expect(loginArgv(codex)).toEqual(["codex", "login", "--device-auth"]);
    expect(accountEnv(codex)).toEqual({});
  }
});

test("a login code is typed first and Enter is pressed in a separate later write", async () => {
  const { typeLoginCode } = await import("../src/accounts");
  const writes: string[] = [];
  typeLoginCode((s) => writes.push(s), "  abc#def \n", 20);
  expect(writes).toEqual(["abc#def"]);
  await Bun.sleep(60);
  expect(writes).toEqual(["abc#def", "\r"]);
});

test("startLogin sends the sign-in link with kind login and its L- id", async () => {
  const { spyOn } = await import("bun:test");
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { startLogin } = await import("../src/accounts");
  const { HOME_DIR, P } = await import("../src/core");
  const notifications = await import("../src/notify");
  const dir = join(HOME_DIR, "accounts"), stateFile = join(dir, "state.json");
  mkdirSync(dir, { recursive: true });
  mkdirSync(P("journal"), { recursive: true });
  const prev = existsSync(stateFile) ? readFileSync(stateFile) : undefined;
  const calls: { text: string; opts?: any }[] = [];
  let finish!: (code: number) => void;
  let notified!: () => void;
  const gotLink = new Promise<void>((r) => { notified = r; });
  const notifySpy = spyOn(notifications, "notify").mockImplementation(async (text, _cfg, opts) => {
    calls.push({ text, opts });
    if (opts?.kind === "login") notified();
    return ["hub"];
  });
  const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
    const out = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("Open https://auth.example.test/device and enter ABCD-1234\n")); c.close(); },
    });
    const err = new ReadableStream({ start(c) { c.close(); } });
    const exited = new Promise<number>((r) => { finish = r; });
    return { stdout: out, stderr: err, exited, kill() {} } as unknown as ReturnType<typeof Bun.spawn>;
  });
  try {
    writeFileSync(stateFile, JSON.stringify({ seq: 0, accounts: {} }));
    await startLogin({ cli: "codex", name: "default", dir: "", default: true }, { host: { name: "studio" } } as any);
    await gotLink;
    expect(calls[0].text).toContain("https://auth.example.test/device");
    expect(calls[0].opts).toEqual({ kind: "login", ref: "L-0001" });
    finish(0);
    await Bun.sleep(20);
  } finally {
    finish?.(0);
    notifySpy.mockRestore();
    spawnSpy.mockRestore();
    if (prev) writeFileSync(stateFile, prev);
    else rmSync(stateFile, { force: true });
  }
});
