import { execFile } from "node:child_process";
import { access, readFile, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { TerminalFocusResult } from "../shared/types";

const exec = promisify(execFile);
const kakuApps = ["/Applications/Kaku.app", join(homedir(), "Applications", "Kaku.app")];
const sessionDirectory = join(homedir(), ".claude", "sessions");
const runOptions = { timeout: 1500, maxBuffer: 1024 * 1024 };

interface RegistryEntry {
  pid?: number;
  sessionId?: string;
  procStart?: string;
  kind?: string;
  pidDomain?: string;
  updatedAt?: number;
}

interface KakuPane {
  pane_id?: number;
  tty_name?: string;
}

export function findKakuPane(
  candidates: readonly string[],
  sessions: readonly RegistryEntry[],
  processList: string,
  panes: readonly KakuPane[]
): number | undefined {
  const processes = new Map<number, { tty: string; started: string }>();
  for (const line of processList.split("\n")) {
    const row = line.trim().match(/^(\d+)\s+(ttys\d+)\s+(.+?\b\d{4})\s+(.+)$/);
    if (row && basename(row[4]) === "claude") {
      processes.set(Number(row[1]), { tty: `/dev/${row[2]}`, started: row[3].replace(/\s+/g, " ") });
    }
  }
  for (const id of candidates) {
    const matchingPanes = new Set<number>();
    for (const session of sessions) {
      if (session.sessionId !== id || session.kind !== "interactive" || session.pidDomain !== "darwin") continue;
      if (typeof session.pid !== "number" || typeof session.procStart !== "string") continue;
      // PID 会复用。启动时间和终端必须同时匹配，才能跳转到现有窗口。
      const process = processes.get(session.pid);
      if (process?.started !== session.procStart.trim().replace(/\s+/g, " ")) continue;
      for (const pane of panes) {
        if (pane.tty_name === process.tty && typeof pane.pane_id === "number" &&
            Number.isSafeInteger(pane.pane_id) && pane.pane_id >= 0) matchingPanes.add(pane.pane_id);
      }
    }
    if (matchingPanes.size === 1) return matchingPanes.values().next().value;
  }
}

export async function focusClaudeTerminal(candidates: readonly string[], includeUnseen = false): Promise<TerminalFocusResult> {
  const apps = await Promise.all(kakuApps.map(async (app) => {
    const cli = join(app, "Contents", "MacOS", "kaku");
    return access(cli, constants.X_OK).then(() => ({ app, cli }), () => null);
  }));
  const kaku = apps.find((app) => app !== null);
  if (!kaku) return "unsupported";
  try {
    const files = (await readdir(sessionDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^\d+\.json$/.test(entry.name));
    const sessions: RegistryEntry[] = [];
    for (const file of files) {
      try {
        const record = JSON.parse(await readFile(join(sessionDirectory, file.name), "utf8"));
        if (record?.pid === Number(file.name.slice(0, -5))) sessions.push(record);
      } catch {
        // 会话退出时登记文件可能已被移除。
      }
    }
    const ids = new Set(candidates);
    if (includeUnseen) {
      sessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      for (const session of sessions) if (typeof session.sessionId === "string") ids.add(session.sessionId);
    }
    if (!sessions.some((session) => session.sessionId && ids.has(session.sessionId))) return "missing";
    const [{ stdout: processes }, { stdout: paneList }] = await Promise.all([
      exec("/bin/ps", ["-axo", "pid=,tty=,lstart=,comm="], {
        ...runOptions, env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      }),
      exec(kaku.cli, ["cli", "list", "--format", "json"], runOptions),
    ]);
    const panes = JSON.parse(paneList);
    if (!Array.isArray(panes)) return "failed";
    const paneId = findKakuPane([...ids], sessions, processes, panes);
    if (paneId === undefined) return "missing";
    await exec(kaku.cli, ["cli", "activate-pane", "--pane-id", String(paneId)], runOptions);
    await exec("/usr/bin/open", ["-a", kaku.app], runOptions);
    return "opened";
  } catch {
    return "failed";
  }
}
