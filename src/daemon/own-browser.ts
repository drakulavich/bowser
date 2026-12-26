// A browser inside the command's own process, for a command that needs no
// session. The process owns it, so it ends with the command, a SIGKILL
// included: there is no daemon to close and none to leave behind.

import { openBrowser } from "../browser.ts";
import { opTimeoutMs } from "../budget.ts";
import { createSerializer } from "../serialize.ts";
import { assertCanBrowse } from "./client.ts";
import type { DaemonConnection, DaemonResponse, DialogReport, RequestParams, ResultOf, Op } from "./protocol.ts";
import { createHandler, dispatch } from "./server.ts";

export async function openOwnBrowser(command?: string): Promise<DaemonConnection> {
  assertCanBrowse();
  const timeoutMs = opTimeoutMs();
  const start = Date.now();
  const browser = await openBrowser();
  const handle = createHandler(browser);
  const serialize = createSerializer();
  const reported: DialogReport[] = [];
  let report = false;
  let id = 0;
  return {
    request<O extends Op>(...params: RequestParams<O>): Promise<ResultOf<O>> {
      const [op, args = []] = params;
      return new Promise((resolve, reject) => {
        const reply = (res: DaemonResponse) => {
          if (res.dialogs) reported.push(...res.dialogs);
          if (res.ok) resolve(res.result);
          else reject(new Error(res.error));
        };
        dispatch(
          {
            id: ++id,
            op,
            args,
            ...(report && { report }),
            ...(command !== undefined && { cmd: command }),
            ...(timeoutMs > 0 && { budgetMs: timeoutMs - (Date.now() - start), budgetTotalMs: timeoutMs }),
          },
          { handle, serialize, timeoutMs, reply, timedOut: handle.timedOut, cancelAction: handle.cancelAction, phase: () => browser.phase },
        );
      });
    },
    dialogs: () => [...reported],
    reportDialogs: () => {
      report = true;
    },
    close: () => void browser.close(),
  };
}
