// Dumb, hard-coded gates for irreversible / outward-facing actions.
// These are enforced mechanically (Claude Code --disallowedTools), not left to model judgment.
// To run a gated action, an agent must go through `needs_decision`; after owner approval the
// follow-up task is created with `gate_override: <decision id>` and the approvable gates (APPROVABLE_GATES) are
// relaxed until the task ends, including runs after it parks on "waiting" (D-0075); a new needs_decision or a
// finished run clears it. A decision card does not record which action it approves, so everything else stays denied.
import type { Cfg } from "./core";
import { GH_REST_GATES } from "./github";

/** "Must ask" actions (policies/autonomy.md): an owner decision may approve these for one task. */
export const APPROVABLE_GATES = [
  "Bash(gh pr merge:*)",
  "Bash(gh pr review --approve:*)",
  "Bash(gh release create:*)",
  "Bash(gh repo edit:*)",
  "Bash(git push --force:*)",
  "Bash(git push -f:*)",
  "Bash(git push origin main:*)",
  "Bash(git push origin master:*)",
  "Bash(cargo publish:*)",
  "Bash(npm publish:*)",
  "Bash(bun publish:*)",
];

/** Never a legitimate outcome of a decision card: denied even under gate_override. */
export const ALWAYS_GATES = [
  "Bash(gh repo delete:*)",
  "Bash(gh secret:*)",
  "Bash(rm -rf /:*)",
  "Bash(rm -rf ~:*)",
  // Kill by pattern hits other tasks' processes on a shared machine. On macOS, pkill stops reading options at the
  // pattern, so `pkill -f "cargo build" -U jason` also matches "jason" and killed every running agent (T-J0030).
  // Agents kill their own processes by PID instead.
  "Bash(pkill:*)",
  "Bash(killall:*)",
];

export const DEFAULT_GATES = [...APPROVABLE_GATES, ...ALWAYS_GATES];

export function claudeDisallowed(cfg: Cfg, override = false): string[] {
  // `extra` is the owner's hard-block list and a card cannot say which entry it approved, so it stays denied.
  // REST-loop gates are quota etiquette and relax as before: an approved settings change may need one `gh api repos/...`.
  if (override) return [...ALWAYS_GATES, ...(cfg.gates?.extra ?? [])];
  return [...DEFAULT_GATES, ...(cfg.gates?.github_rest === false ? [] : GH_REST_GATES), ...(cfg.gates?.extra ?? [])];
}

const AGY_ACTION = /^(?:command|write_file|read_file|read_url|execute_url|download_url|mcp|unsandboxed)\(/;
const escRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Translate a Claude Code gate pattern (`Bash(cmd:*)`) into an Antigravity (`agy`) permission deny rule.
 *  Rules ending in `/` (e.g. `gh api repos/`, `rm -rf /`) use `regex:` so path arguments still match token-wise. */
export function toAgyDenyRule(rule: string): string | null {
  if (AGY_ACTION.test(rule)) return rule;
  const m = rule.match(/^Bash\((.+?)(?::\*)?\)$/);
  if (!m) return null;
  const prefix = m[1].trim();
  if (!prefix) return null;
  if (prefix.endsWith("/")) return `command(regex:${escRegex(prefix)}.*)`;
  return `command(${prefix})`;
}

/** Hard-gate deny list for Antigravity CLI (`--settings` `permissions.deny`). */
export function agyDenied(cfg: Cfg, override = false): string[] {
  return [...new Set(claudeDisallowed(cfg, override).map(toAgyDenyRule).filter((r): r is string => !!r))];
}
