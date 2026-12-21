// herdr-tab-rename: name Herdr tabs after the pi session name.
//
// Event-driven, no polling: renames the current pane's Herdr tab once when
// a session name is set or changed (`/name`, `pi.setSessionName()`, resume).
// Sessions without a name leave the tab label untouched.
//
// Requires running inside Herdr (HERDR_ENV=1) with HERDR_TAB_ID set.
// Off switch: HERDR_TAB_RENAME=0 in the environment.

import net from "node:net";

const SOCKET = process.env.HERDR_SOCKET_PATH;
const TAB_ID = process.env.HERDR_TAB_ID;
const ENDPOINT =
  process.platform === "win32" && SOCKET ? `\\\\.\\pipe\\${SOCKET}` : SOCKET;
const MAX_LABEL = 64;

function enabled(): boolean {
  return (
    process.env.HERDR_ENV === "1" &&
    !!SOCKET &&
    !!TAB_ID &&
    process.env.HERDR_TAB_RENAME !== "0"
  );
}

function renameTab(rawLabel: string | undefined): Promise<boolean> {
  const label = (rawLabel ?? "").trim().slice(0, MAX_LABEL);
  if (!enabled() || !label) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection(ENDPOINT!);
    const timeout = setTimeout(() => finish(false), 2000);
    timeout.unref?.();
    socket.on("error", () => finish(false));
    socket.on("end", () => finish(false));
    socket.on("connect", () =>
      socket.write(
        JSON.stringify({
          id: `herdr-tab-rename:${Date.now()}:${Math.random().toString(36).slice(2)}`,
          method: "tab.rename",
          params: { tab_id: TAB_ID, label },
        }) + "\n",
      ),
    );
    socket.on("data", () => finish(true));
  });
}

export default function (pi) {
  pi.on("session_start", async (_event, ctx) => {
    // TUI only; headless modes have no tab worth naming (same gate as the
    // official herdr pi integration).
    if (ctx?.mode !== "tui") {
      return;
    }
    let name: string | undefined;
    try {
      name = ctx?.sessionManager?.getSessionName?.();
    } catch {
      name = undefined;
    }
    await renameTab(name);
  });

  pi.on("session_info_changed", async (event) => {
    // Fires on `/name`; event.name is undefined when the name was cleared.
    await renameTab(event?.name);
  });
}