// Helpers for Antigravity CLI (`agy`) headless stream-json protocol.
// Docs: https://antigravity.google/docs/cli/headless.md

export const AGY_DEFAULT_MODEL = "gemini-4-neon-high";
export const AGY_FAST_MODEL = "gemini-4-carbon-low";
export const AGY_FAST_FALLBACK_MODEL = "gemini-4-carbon-medium";

/** Encode one user prompt for `agy --input-format stream-json`. */
export function agyUserMessage(content: string): string {
  return JSON.stringify({ event: "user", message: { content } }) + "\n";
}

/** Session-only `--settings` JSON for headless `agy` runs (never written to user settings.json).
 *  Deny rules still win under `toolPermission: "always-proceed"`, mechanically enforcing Noop's hard gates. */
export function agySettingsJson(deny: string[], opts: { apiKey?: boolean; readOnly?: boolean } = {}): string {
  const settings: Record<string, unknown> = opts.readOnly
    ? {
        toolPermission: "request-review",
        artifactReviewPolicy: "always-proceed",
        permissions: {
          deny: ["command(*)", "write_file(*)", "read_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
        },
      }
    : {
        toolPermission: "always-proceed",
        allowNonWorkspaceAccess: true,
        artifactReviewPolicy: "always-proceed",
        ...(deny.length ? { permissions: { deny } } : {}),
      };
  if (opts.apiKey) settings.modelProvider = "gemini";
  return JSON.stringify(settings);
}

/** Model reported by `init` event, if set. */
export function agyInitModel(event: any): string | undefined {
  if (event?.event === "init" && typeof event.init?.model === "string" && event.init.model) return event.init.model;
  return undefined;
}

export type AgyToolStep = {
  id: string;
  state: string;
  name: string;
  input: any;
  isSubagent: boolean;
};

/** Tool or subagent step update from `step_update` event. */
export function agyToolStep(event: any): AgyToolStep | undefined {
  if (event?.event !== "step_update") return undefined;
  const u = event.step_update;
  if (!u || typeof u !== "object") return undefined;
  if (u.step_type === "tool" || u.tool_info || u.subagent_info) {
    const name = String(u.tool_name ?? u.tool_info?.name ?? (u.subagent_info ? "invoke_subagent" : "tool"));
    const isSubagent = !!u.subagent_info || /^(invoke_subagent|run_workflow|browser_subagent)$/.test(name);
    return {
      id: String(u.step_index ?? name),
      state: String(u.state ?? ""),
      name,
      input: u.tool_info?.parameters ?? {},
      isSubagent,
    };
  }
  return undefined;
}

/** Incremental assistant text from an `agent_response` step update. */
export function agyTextDelta(event: any): string | undefined {
  if (event?.event !== "step_update") return undefined;
  const u = event.step_update;
  if (u?.step_type === "agent_response" && typeof u.text_delta === "string") return u.text_delta;
  return undefined;
}

export type AgyResult = {
  ok: boolean;
  status: string;
  response: string;
  error?: string;
};

/** Terminal `result` event of one turn. */
export function agyResult(event: any): AgyResult | undefined {
  if (event?.event !== "result" || !event.result || typeof event.result !== "object") return undefined;
  const r = event.result;
  const status = String(r.status ?? "");
  const response = typeof r.response === "string" ? r.response : "";
  const rawErr = typeof r.error === "string" ? r.error.trim() : "";
  const ok = status === "SUCCESS" || status === "OK";
  const error = rawErr || (!ok && status === "ERROR" ? `agy turn failed (${r.finished_reason ?? "error"})` : undefined);
  return { ok, status, response, error };
}

/** A failed turn's reason, undefined when the turn succeeded or the event is not a result. */
export function agyError(event: any): string | undefined {
  const res = agyResult(event);
  return res && !res.ok ? res.error : undefined;
}

/** Batch-extract assistant text (and terminal errors for classify) from `agy --output-format stream-json` stdout. */
export function agyMessages(raw: string): string {
  const results: string[] = [];
  let deltas = "";
  let errors = "";
  for (const line of raw.split("\n")) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const d = agyTextDelta(e);
    if (d !== undefined) deltas += d;
    const r = agyResult(e);
    if (r) {
      if (r.response) results.push(r.response);
      if (!r.ok && r.error) errors += `ERROR: ${r.error}\n`;
    }
  }
  const text = results.length ? results.join("\n\n") : deltas;
  return errors ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${errors}` : text;
}
