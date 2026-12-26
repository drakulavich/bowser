/** Per-command timeout budget. Default 30s; override with BOWSER_OP_TIMEOUT_MS
 *  (set to 0 to disable). Guards a wedged WebKit call from hanging forever. */
export function opTimeoutMs(): number {
  return envMs("BOWSER_OP_TIMEOUT_MS", 30_000);
}

/** How long a daemon stays open with no command: 24 h; override with
 *  BOWSER_IDLE_TIMEOUT_MS (0 keeps it until `close`). */
export function idleTimeoutMs(): number {
  return envMs("BOWSER_IDLE_TIMEOUT_MS", 24 * 60 * 60 * 1000);
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
