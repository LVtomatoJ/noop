import { expect, test } from "bun:test";
import { startServer } from "../src/server";
import { localHub, MACHINE } from "./hub-local";

test("the Worker and local server reject malformed bodies and accept hyphenated cancellation IDs", async () => {
  const { hub, session } = await localHub();
  const server = startServer({ server: { host: "127.0.0.1", port: 0, token: "tok" } }, async () => {})!;
  try {
    const worker = (path: string, init: RequestInit, token = session): Promise<Response> =>
      hub.fetch(new Request("http://hub/api/" + path, { ...init, headers: { authorization: "Bearer " + token } }));
    const local = (path: string, init: RequestInit) =>
      fetch(new URL("/api/" + path, server.url), { ...init, headers: { authorization: "Bearer tok" } });
    for (const call of [worker, local]) {
      for (const path of ["settings", "events", "messages", "tasks/cancel"]) {
        for (const body of ["{", "null", "[]"]) {
          expect((await call(path, { method: path === "settings" ? "PUT" : "POST", body })).status).toBe(400);
        }
      }
      expect((await call("messages", { method: "POST", body: '{"text":42}' })).status).toBe(400);
      expect((await call("media", { method: "POST", body: "no form" })).status).toBe(400);
      const form = new FormData();
      form.set("file", "no file");
      expect((await call("media", { method: "POST", body: form })).status).toBe(400);
      const cancel = (id: string) => call("tasks/cancel", { method: "POST", body: JSON.stringify({ id }) });
      expect((await cancel("T-mac-0123")).status).toBe(200);
      expect((await cancel("T-mac-xyz")).status).toBe(400);
    }
    for (const path of ["guests/assign", "host/state", "host/import"]) {
      expect((await worker(path, { method: path === "host/state" ? "PUT" : "POST", body: "{" }, MACHINE)).status).toBe(400);
    }
  } finally { server.stop(true); }
});
