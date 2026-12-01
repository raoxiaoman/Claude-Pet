import assert from "node:assert/strict";
import test from "node:test";
import { findKakuPane } from "../src/main/terminal-focus";

const processes = [
  "711 ttys002 Tue Dec  1 06:13:24 2026 /opt/homebrew/bin/claude",
  "722 ttys003 Tue Dec  1 06:37:08 2026 claude",
  "733 ??      Tue Dec  1 06:38:11 2026 claude",
].join("\n");
const sessions = [
  { sessionId: "one", pid: 711, procStart: "Tue Dec 1 06:13:24 2026", kind: "interactive", pidDomain: "darwin" },
  { sessionId: "two", pid: 722, procStart: "Tue Dec 1 06:37:08 2026", kind: "interactive", pidDomain: "darwin" },
];
const panes = [
  { pane_id: 15, tty_name: "/dev/ttys003" },
  { pane_id: 12, tty_name: "/dev/ttys002" },
];

test("从会话进程的 TTY 定位对应窗格，按给定顺序选择会话", () => {
  assert.equal(findKakuPane(["one"], sessions, processes, panes), 12);
  assert.equal(findKakuPane(["two", "one"], sessions, processes, panes), 15);
});

test("旧 PID、意外的进程类型或有歧义的窗格不会被错误激活", () => {
  assert.equal(findKakuPane(["one"], sessions, processes.replace("06:13:24", "06:13:25"), panes), undefined);
  assert.equal(findKakuPane(["one"], sessions, processes.replace("/opt/homebrew/bin/claude", "/bin/zsh"), panes), undefined);
  const ambiguous = [...panes, { pane_id: 33, tty_name: "/dev/ttys002" }];
  assert.equal(findKakuPane(["one"], sessions, processes, ambiguous), undefined);
});
