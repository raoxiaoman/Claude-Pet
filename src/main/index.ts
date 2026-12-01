/**
 * App entry — the main glue. Boots the pet window, initializes the module stubs
 * (assets / server / state / permission / hooks), wires IPC, and (Phase 0)
 * replays a mock scenario so the renderer is visible without Claude Code.
 *
 * Electron-runtime code lives ONLY here and in window.ts. Everything imported
 * below (state, permission, assets, server, hooks-install) is electron-free and
 * unit-tested with `node --test`.
 */
import { app, ipcMain, shell, Menu, BrowserWindow } from "electron";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as C from "../shared/constants";
import * as win from "./window";
import * as assets from "./assets";
import * as state from "./state";
import * as permission from "./permission";
import * as server from "./server";
import * as hooksInstall from "./hooks-install";
import * as updateCheck from "./update-check";
import { focusClaudeTerminal } from "./terminal-focus";
import { SCENARIOS } from "./mock-scenarios";
import type { PetAsset, PermissionDecision, StatePayload, WirePayload } from "../shared/types";

// Update channel — poll the GitHub Releases API and surface a newer release in
// the pet UI (install/upgrade itself is the `curl | bash` one-liner). Best-effort
// and strictly additive: failures never touch the hook/permission/session paths.
const UPDATE_REPO = "amsminn/Claude-Pet";
const UPDATE_POLL_MS = 6 * 60 * 60 * 1000; // 6h
// Same `curl | bash` one-liner the README documents — always pulls the latest
// release, replaces /Applications/Claude-Pet.app (no quarantine), and relaunches.
const UPDATE_INSTALL_URL = `https://raw.githubusercontent.com/${UPDATE_REPO}/main/scripts/install.sh`;

// Hook wiring is opt-out via env so a headless/demo launch can run without
// touching ~/.claude/settings.json (Phase 0 mock playback). Default = install.
const HOOKS_DISABLED =
  /^(0|false|no)$/i.test(process.env.CLAUDE_PET_HOOKS || "") ||
  /^(1|true|yes)$/i.test(process.env.CLAUDE_PET_NO_HOOKS || "");

// ── module instances (electron-free cores) ───────────────────────────────
const store = state.createStore();
const bridge = permission.createBridge();

// permission request id -> sessionId, so a UI decision can advance the right
// session even when the wire id (perm request) differs from the session id.
const permSession = new Map<string, string>();

// "대화 모드" (opt-in, default OFF): when on, the Stop hook is held so a free-text
// reply can be injected as the agent's continuation. sessionId -> held reply id.
let replyMode = false;
const replySession = new Map<string, string>();
const REPLY_TIMEOUT_MS = 3 * 60 * 1000; // auto-continue (stop) if no reply in 3min

let petWindow: BrowserWindow | null = null;
let httpServer: Awaited<ReturnType<typeof server.startServer>> | null = null;
let hooksInstalled = false; // true once installHooks has registered our hooks
let petAsset: PetAsset | null = null; // resolved sprite descriptor or null (renderer falls back to 🐾)
let mockTimers: NodeJS.Timeout[] = [];
let updateUrl: string | null = null; // latest release page (runUpdater fallback if Terminal launch fails)
let updateTimer: NodeJS.Timeout | null = null;

/**
 * Push the current snapshot (+ resolved pet asset) to the renderer.
 */
function pushState(): void {
  if (!petWindow || petWindow.isDestroyed()) return;
  const snap: StatePayload = state.snapshot(store);
  snap.petAsset = petAsset; // {spritesheetUrl, frameW, frameH, atlas} | null
  petWindow.webContents.send(C.IPC.STATE, snap);
}

/**
 * Resolve a pet sprite to hand the renderer. Discovers ~/.codex/pets and loads
 * the first; null => renderer uses the 🐾 fallback (build-plan exit allows no
 * asset conversion). Never throws.
 */
function resolvePetAsset(): void {
  try {
    const pets = assets.discoverPets();
    if (pets.length) petAsset = assets.loadPet(pets[0].slug);
  } catch {
    petAsset = null;
  }
}

/**
 * Wire renderer -> main IPC.
 */
function wireIpc(): void {
  ipcMain.handle(C.IPC.FOCUS_TERMINAL, (event, sessionId?: string) => {
    if (event.sender !== petWindow?.webContents) return "failed";
    if (sessionId !== undefined) {
      if (typeof sessionId !== "string" || !store.sessions.has(sessionId)) return "missing";
      return focusClaudeTerminal([sessionId]);
    }
    const active = C.WORKING_STATES;
    const priority = (session: StatePayload["cards"][number]): number =>
      session.pendingPermission ? 2 : active.includes(session.state) ? 1 : 0;
    const candidates = [...store.sessions.values()]
      .filter((session) => session.state !== "sleeping")
      .sort((a, b) => priority(b) - priority(a) || b.updatedAt - a.updatedAt)
      .map((session) => session.sessionId);
    return focusClaudeTerminal(candidates, true);
  });

  ipcMain.on(C.IPC.SET_INTERACTIVE, (_e, interactive) => {
    win.setInteractive(petWindow, !!interactive);
  });

  // Reply typing needs a key window. The pet is a non-activating panel created
  // with focusable:false (never steals focus at rest); promote it to focusable +
  // key only while a reply field is open, then drop back so it stays unobtrusive.
  ipcMain.on(C.IPC.SET_REPLY_FOCUS, (_e, on) => {
    win.setReplyFocus(petWindow, !!on);
  });

  // Drag the pet across monitors. Main repositions from the global cursor point
  // each tick so the window crosses monitor gaps and survives mixed HiDPI scales.
  ipcMain.on(C.IPC.DRAG_START, () => win.startDrag(petWindow));
  ipcMain.on(C.IPC.DRAG_MOVE, () => win.dragMove(petWindow));
  ipcMain.on(C.IPC.DRAG_END, () => win.endDrag());

  // Update toast "Update" button -> run the install one-liner in Terminal and
  // relaunch (keeps the quarantine-free path; no browser download).
  ipcMain.on(C.IPC.RUN_UPDATE, () => runUpdater());

  // Right-click the pet -> native menu (펫 닫기).
  ipcMain.on(C.IPC.SHOW_PET_MENU, () => {
    const menu = Menu.buildFromTemplate([{ label: "退出桌宠", click: () => app.quit() }]);
    menu.popup({ window: petWindow ?? undefined });
  });

  ipcMain.on(C.IPC.SEND_REPLY, (_e, payload = {}) => {
    const sessionId = payload && payload.sessionId;
    if (!sessionId) return;
    // 대화 모드: if a Stop reply is held for this session, settle it — a non-empty
    // message becomes the agent's continuation (decision:block / reason); an empty
    // message (Esc / dismiss) settles no-decision so the agent stops normally.
    const replyId = replySession.get(sessionId);
    if (replyId) {
      replySession.delete(sessionId);
      const msg = String(payload.message ?? "").trim();
      if (msg) bridge.resolve(replyId, { message: msg });
      else bridge.cancel(replyId);
    }
    const s = store.sessions.get(sessionId);
    if (s) s.updatedAt = ++store.seq;
    pushState();
  });

  ipcMain.on(C.IPC.RESOLVE_PERMISSION, (_e, { id, decision, message } = {}) => {
    if (decision !== "allow" && decision !== "deny") return;
    const verdict: PermissionDecision = decision;

    // Settle the held HTTP request via the bridge. The bridge picks the right
    // wire envelope for the request form and settles the open /permission
    // response; an unknown id (e.g. a Phase 0 mock with no real request) is a
    // harmless null. NEVER synthesizes allow/deny outside this user decision.
    const current = permSession.get(id);
    if (!HOOKS_DISABLED && (!current || store.sessions.get(current)?.pendingPermission?.id !== id)) return;
    if (!bridge.resolve(id, { decision: verdict, message }) && !HOOKS_DISABLED) return;

    // Advance the matching session. The renderer sends the permission id
    // (pendingPermission.id), which we mapped to a sessionId at hold time; fall
    // back to treating the id itself as the sessionId for the Phase 0 mock
    // (where id === sessionId and no HTTP request was opened).
    const sessionId = permSession.get(id) || id;
    permSession.delete(id);
    state.resolvePermission(store, sessionId, verdict);
    pushState();

    // Phase 0 demo continuation only — real flows are driven by Claude Code's
    // follow-on /state events, so skip the canned tail when hooks are live.
    if (HOOKS_DISABLED) replayContinuation(sessionId, verdict);
  });
}

/**
 * Start the loopback server.
 *   /state       -> state.applyEvent -> push snapshot to the renderer.
 *   /permission  -> held open via the bridge; the card UI decides allow/deny and
 *                   IPC.RESOLVE_PERMISSION settles it. Until then the request
 *                   blocks; on app close / disconnect the server drains it to a
 *                   no-decision (native fallback, never a synthesized verdict).
 */
async function startLocalServer(): Promise<void> {
  httpServer = await server.startServer({
    onEvent: (payload: WirePayload) => {
      const sessionId = payload.session_id || payload.sessionId || payload.s || "unknown";
      const pendingId = store.sessions.get(sessionId)?.pendingPermission?.id;
      const session = state.applyEvent(store, payload);
      if (pendingId && session.pendingPermission?.id !== pendingId) {
        bridge.cancel(pendingId);
        permSession.delete(pendingId);
      }
      pushState();
    },
    onPermission: (payload: WirePayload, settle: (envelope: object | null) => void, onDisconnect: (fn: () => void) => void) => {
      const p = payload && typeof payload === "object" ? payload : {};
      const sessionId = p.sessionId || p.session_id || p.s || "unknown";

      // Coordinate ONE id across the three views of this request:
      //   - the bridge (settles the held HTTP response),
      //   - state.pendingPermission.id (what the renderer echoes back),
      //   - permSession (so RESOLVE_PERMISSION advances the right session).
      // Prefer a wire-supplied request id; otherwise the bridge mints one.
      const wireId = pickPermId(p);
      const id = bridge.hold({
        id: wireId,
        sessionId,
        form: "PermissionRequest", // interactive PermissionRequest hook (build-plan §0)
        settle,
        meta: p.perm && typeof p.perm === "object" ? p.perm : {},
      });
      permSession.set(id, sessionId);

      // Stamp the negotiated id onto the perm descriptor so state.pickPerm
      // surfaces it as pendingPermission.id and the renderer resolves THIS id.
      const perm = withPermId(p, id);
      state.applyEvent(store, perm);
      pushState();
      onDisconnect(() => {
        bridge.cancel(id);
        permSession.delete(id);
        const session = store.sessions.get(sessionId);
        if (session?.pendingPermission?.id !== id) return;
        session.pendingPermission = null;
        pushState();
      });
    },
    onReply: (payload: WirePayload, settle: (envelope: object | null) => void) => {
      const p = payload && typeof payload === "object" ? payload : {};
      const sessionId = p.sessionId || p.session_id || p.s || "unknown";
      // Safety net: if 대화 모드 is off (or a race), never hold — let it stop.
      if (!replyMode) {
        settle(null);
        return;
      }
      // The /state Stop hook already set the card to attention; hold the reply
      // channel so a card reply can be injected (or auto-continue on timeout).
      const id = bridge.hold({ sessionId, form: "Stop", settle, timeoutMs: REPLY_TIMEOUT_MS });
      replySession.set(sessionId, id);
      pushState();
    },
  });
}


/**
 * Extract a wire-supplied permission request id, if any, from a hook payload.
 */
function pickPermId(p: WirePayload): string | undefined {
  const raw = p.perm || p.permission || p.permissionRequest || {};
  const cand =
    p.id ||
    p.requestId ||
    p.request_id ||
    (raw && (raw.id || raw.requestId || raw.request_id));
  return typeof cand === "string" && cand ? cand : undefined;
}

/**
 * Return a shallow copy of the permission payload with `id` stamped onto its
 * perm descriptor, so state.applyEvent records pendingPermission.id === id.
 */
function withPermId(p: WirePayload, id: string): WirePayload {
  const rawPerm = p.perm && typeof p.perm === "object" ? p.perm : {};
  return { ...p, kind: "PermissionRequest", perm: { tool_name: p.tool_name, toolInput: p.tool_input, ...rawPerm, id } };
}

// ── Phase 0 mock playback ─────────────────────────────────────────────────
function clearMock(): void {
  mockTimers.forEach(clearTimeout);
  mockTimers = [];
}

/**
 * Replay a named mock scenario through the real store so the renderer paints.
 */
function replayScenario(key = "single"): void {
  clearMock();
  store.sessions.clear();
  store.seq = 0;
  const events = SCENARIOS[key] || SCENARIOS.single;
  if (key === "graphite") mockTimers.push(setTimeout(() => replayScenario(key), 14000));
  for (const ev of events) {
    mockTimers.push(
      setTimeout(() => {
        state.applyEvent(store, ev);
        pushState();
      }, ev.t)
    );
  }
}

/**
 * After a mock permission decision, schedule a short continuation so the demo
 * resolves visibly (Phase 0 only).
 */
function replayContinuation(sessionId: string, decision: PermissionDecision): void {
  const tail: WirePayload[] =
    decision === "allow"
      ? [
          { t: 200, kind: "PostToolUse", sessionId },
          { t: 1100, kind: "Stop", sessionId, body: "清理并重新构建完成，继续处理。" },
        ]
      : [{ t: 200, kind: "Stop", sessionId, body: "已跳过该命令，将尝试其他方法。" }];
  for (const ev of tail) {
    mockTimers.push(
      setTimeout(() => {
        state.applyEvent(store, ev);
        pushState();
      }, ev.t)
    );
  }
}

// ── hook lifecycle ─────────────────────────────────────────────────────────
/**
 * Register our http hooks in ~/.claude/settings.json so Claude Code POSTs
 * events to the just-bound loopback port. Idempotent (the installer strips its
 * prior entries and re-adds the current port), so running on every launch keeps
 * the registration converged to the live port. Opt out with CLAUDE_PET_HOOKS=0
 * / CLAUDE_PET_NO_HOOKS=1 (Phase 0 demo). Never throws.
 */
function setupHooks(): void {
  if (HOOKS_DISABLED || !httpServer) return;
  try {
    hooksInstall.installHooks({ port: httpServer.port, host: httpServer.host, reply: replyMode });
    hooksInstalled = true;
  } catch {
    hooksInstalled = false; // a broken settings.json must not block startup
  }
}

/**
 * Remove only our hooks on quit so an absent app never leaves Claude Code
 * POSTing to a dead port (build-plan Phase 1 "언인스톨"). Never throws.
 */
function teardownHooks(): void {
  if (!hooksInstalled) return;
  try {
    hooksInstall.uninstallHooks();
  } catch {
    /* best-effort cleanup */
  }
  hooksInstalled = false;
}

// ── update check ────────────────────────────────────────────────────────────
/**
 * Fetch the GitHub Releases list, run the pure `pickUpdate` core against the
 * running version, and — if a newer stable release exists — push it to the
 * renderer's update toast. Best-effort: any failure (offline, rate-limited,
 * malformed) is swallowed; the update path is never load-bearing.
 */
async function checkForUpdate(): Promise<void> {
  try {
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Claude-Pet" },
    });
    if (!res.ok) return;
    const releases = await res.json();
    const r = updateCheck.pickUpdate({ currentVersion: app.getVersion(), releases });
    if (!r.available || !r.url) return;
    updateUrl = r.url;
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send(C.IPC.UPDATE_AVAILABLE, {
        version: r.version,
        url: r.url,
        notes: r.notes ?? "",
      });
    }
  } catch {
    /* update checking is best-effort; never affects the session paths */
  }
}

/**
 * Start update polling — only for the packaged app (skip in `npm run dev` /
 * tests), opt-out via CLAUDE_PET_NO_UPDATE_CHECK=1.
 */
function maybeStartUpdateChecks(): void {
  if (!app.isPackaged) return;
  if (/^(1|true|yes)$/i.test(process.env.CLAUDE_PET_NO_UPDATE_CHECK || "")) return;
  void checkForUpdate();
  updateTimer = setInterval(() => void checkForUpdate(), UPDATE_POLL_MS);
}

/**
 * One-click update: drop a `.command` that runs the install one-liner, open it
 * in Terminal (visible progress; no Automation permission needed), then quit so
 * the installer can replace the running bundle and relaunch the fresh app. The
 * detached Terminal outlives us. On any failure, fall back to the release page.
 */
function runUpdater(): void {
  try {
    const script = path.join(os.tmpdir(), "claude-pet-update.command");
    fs.writeFileSync(
      script,
      `#!/bin/bash\nset -e\ncurl -fsSL ${UPDATE_INSTALL_URL} | bash\n`,
      { mode: 0o755 }
    );
    spawn("open", [script], { detached: true, stdio: "ignore" }).unref();
    // Brief beat so Terminal is up before we exit; the updater then swaps the
    // bundle with no instance running and relaunches it.
    setTimeout(() => app.quit(), 800);
  } catch {
    if (updateUrl) shell.openExternal(updateUrl); // best-effort fallback
  }
}

// ── lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(async () => {
  resolvePetAsset();
  wireIpc();
  await startLocalServer();
  setupHooks(); // register http hooks for the bound port (first run + every run)

  petWindow = win.createPetWindow();
  petWindow.webContents.once("did-finish-load", () => {
    pushState();
    maybeStartUpdateChecks(); // packaged-app only; surfaces a newer GitHub release
    // Phase 0: replay a mock so the renderer is visible WITHOUT Claude Code.
    // When hooks are live, real /state events drive the store instead.
    if (HOOKS_DISABLED && process.env.CLAUDE_PET_DEMO === "graphite") {
      replayScenario("graphite");
    }
    if (HOOKS_DISABLED && process.env.CLAUDE_PET_DEMO === "1") replayScenario("single");
  });
  petWindow.on("closed", () => {
    petWindow = null;
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      petWindow = win.createPetWindow();
    }
  });
});

// Pet is a background overlay: keep running with no windows on macOS, but exit
// elsewhere per platform convention.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async () => {
  clearMock();
  if (updateTimer) clearInterval(updateTimer);
  teardownHooks(); // uninstall our hooks so Claude Code stops POSTing
  if (httpServer) await httpServer.close();
});

// Exported for potential test harnesses / future scenario switcher.
export { replayScenario };
