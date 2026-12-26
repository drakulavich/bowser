// A browser for one command that needs no session, in a child process of its
// own: killing that process is the only thing that ends a page stuck in a loop.
// The child exits when the command does, a SIGKILL included, so there is
// nothing to close and nothing to leave behind.

import { opTimeoutMs } from "../budget.ts";
import { assertCanBrowse, CLIENT_MARGIN_MS } from "./client.ts";
import type { DaemonConnection, DaemonRequest, DaemonResponse, DialogReport, Op, RequestParams, ResultOf } from "./protocol.ts";

export function openOwnBrowser(command?: string): DaemonConnection {
  assertCanBrowse();
  const budget = opTimeoutMs();
  const start = Date.now();
  const pending = new Map<number, (res: DaemonResponse) => void>();
  const reported: DialogReport[] = [];
  let report = false;
  let nextId = 1;
  let exited = false;
  let why = "the browser process exited";
  const gone = (id: number): DaemonResponse => ({ id, ok: false, error: why });
  const child = Bun.spawn([process.execPath, Bun.fileURLToPath(new URL("./own-browser-main.ts", import.meta.url))], {
    // The live environment: Bun.spawn's default is the one this process started with.
    env: { ...process.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    ipc: (res: DaemonResponse) => pending.get(res.id)?.(res),
    onExit: () => {
      exited = true;
      clearTimeout(timer);
      for (const [id, settle] of pending) settle(gone(id));
    },
  });
  // The child times its own requests; this ends one that cannot, such as a stopped process.
  const timer = budget
    ? setTimeout(() => {
        why = `the browser did not answer within ${budget}ms`;
        child.kill("SIGKILL");
      }, budget + CLIENT_MARGIN_MS)
    : undefined;
  return {
    request<O extends Op>(...params: RequestParams<O>): Promise<ResultOf<O>> {
      const [op, args = []] = params;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const settle = (res: DaemonResponse) => {
          pending.delete(id);
          if (res.dialogs) reported.push(...res.dialogs);
          if (res.ok) resolve(res.result);
          else reject(new Error(res.error));
        };
        if (exited) {
          settle(gone(id));
          return;
        }
        pending.set(id, settle);
        const req: DaemonRequest = {
          id,
          op,
          args,
          ...(report && { report }),
          ...(command !== undefined && { cmd: command }),
          ...(budget > 0 && { budgetMs: budget - (Date.now() - start), budgetTotalMs: budget }),
        };
        child.send(req);
      });
    },
    dialogs: () => [...reported],
    reportDialogs: () => {
      report = true;
    },
    close: () => child.kill("SIGKILL"),
  };
}
