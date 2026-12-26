// The process that holds a browser for one command (own-browser.ts). It takes
// the daemon's requests over IPC and exits with its parent.

import { openBrowser } from "../browser.ts";
import { opTimeoutMs } from "../budget.ts";
import { createSerializer } from "../serialize.ts";
import type { DaemonRequest } from "./protocol.ts";
import { createHandler, dispatch } from "./server.ts";

process.on("disconnect", () => process.exit(0));

const opened = openBrowser().then((browser) => ({ browser, handle: createHandler(browser), serialize: createSerializer() }));

process.on("message", (req: DaemonRequest) => {
  void opened.then(({ browser, handle, serialize }) => {
    dispatch(req, {
      handle,
      serialize,
      timeoutMs: opTimeoutMs(),
      reply: (res) => process.send!(res),
      timedOut: handle.timedOut,
      cancelAction: handle.cancelAction,
      phase: () => browser.phase,
    });
  });
});
