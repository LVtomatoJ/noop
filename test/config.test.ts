// Workers in a cloud-backed fleet must forward events/media to cloud.url rather than a stale LAN server.url left in
// config.toml by initial setup, while still honoring an explicit machine-local override in config.local.toml.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR, P, loadConfig } from "../src/core";

const clean = () => {
  rmSync(P("config.toml"), { force: true });
  rmSync(P("config.local.toml"), { force: true });
  rmSync(join(HOME_DIR, "noop.toml"), { force: true });
};

afterEach(clean);

test("cloud.url overrides legacy server.url in shared config.toml", () => {
  mkdirSync(P(), { recursive: true });
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(join(HOME_DIR, "noop.toml"), `[cloud]\nurl = "https://hub.example.workers.dev"\n`);
  writeFileSync(P("config.toml"), `[server]\nurl = "http://old-primary:8787"\npublic_url = "http://old-primary:8787"\n`);
  const cfg = loadConfig();
  expect(cfg.server?.url).toBe("https://hub.example.workers.dev");
  expect(cfg.server?.public_url).toBe("https://hub.example.workers.dev");
});

test("config.local.toml can still pin server.url explicitly", () => {
  mkdirSync(P(), { recursive: true });
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(join(HOME_DIR, "noop.toml"), `[cloud]\nurl = "https://hub.example.workers.dev"\n`);
  writeFileSync(P("config.toml"), `[server]\nurl = "http://old-primary:8787"\n`);
  writeFileSync(P("config.local.toml"), `[server]\nurl = "http://127.0.0.1:9999"\n`);
  const cfg = loadConfig();
  expect(cfg.server?.url).toBe("http://127.0.0.1:9999");
  expect(cfg.server?.public_url).toBe("https://hub.example.workers.dev");
});

test("without cloud.url, config.toml server.url is preserved", () => {
  mkdirSync(P(), { recursive: true });
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(P("config.toml"), `[server]\nurl = "http://lan-primary:8787"\n`);
  const cfg = loadConfig();
  expect(cfg.server?.url).toBe("http://lan-primary:8787");
});
