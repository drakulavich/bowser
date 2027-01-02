// `console`: what the page wrote to its console since the last navigation.

import type { ConsoleMessage } from "../daemon/protocol.ts";
import { reply, withClient, type Command, type CommandContext } from "./context.ts";
import { UserError } from "../errors.ts";

// playwright-cli's levels, the most severe first; each includes the ones before it.
const LEVELS = ["error", "warning", "info", "debug"];

function levelOf({ type }: ConsoleMessage): string {
  if (type === "error" || type === "warning") return type;
  return type === "debug" || type === "trace" ? "debug" : "info";
}

export async function cmdConsole(ctx: CommandContext, minLevel = "info"): Promise<string> {
  if (!LEVELS.includes(minLevel)) throw new UserError(`usage: bowser console [min-level]: ${LEVELS.join(", ")} (got '${minLevel}')`);
  const { messages, dropped } = await withClient(ctx, (c) => c.request("console"));
  const shown = messages.filter((m) => LEVELS.indexOf(levelOf(m)) <= LEVELS.indexOf(minLevel));
  const count = (level: string) => messages.filter((m) => levelOf(m) === level).length;
  const [total, errors, warnings] = [messages.length, count("error"), count("warning")];
  const lines = [`Total messages: ${total} (Errors: ${errors}, Warnings: ${warnings})`];
  if (dropped) lines.push("Earlier messages were dropped");
  if (shown.length !== total) lines.push(`Returning ${shown.length} messages for level "${minLevel}"`);
  if (shown.length) lines.push("", ...shown.map((m) => `[${m.type.toUpperCase()}] ${m.text}`));
  return reply(ctx, { total, errors, warnings, messages: shown, ...(dropped && { dropped }) }, lines.join("\n"));
}

export const COMMANDS: Command[] = [
  {
    name: "console",
    summary: "Print the page's console messages since the last navigation; uncaught exceptions and failed requests are not among them",
    positional: [{ name: "min-level", required: false }],
    flags: [],
    run: (ctx, a) => cmdConsole(ctx, a.positional[0]),
  },
];
