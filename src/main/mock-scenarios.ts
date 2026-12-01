/**
 * Phase 0 mock scenarios — replayed by main so the renderer shows cards + pet
 * animation WITHOUT Claude Code wired up. Each event mirrors a Claude Code hook
 * payload shape consumed by state.applyEvent:
 *   { t:ms, kind:<hook event>, sessionId, title?, body?, perm? }
 *
 * `kind` maps 1:1 to EVENT_TO_STATE (src/shared/constants.js). This is a dev
 * harness only — removed once real hooks drive /state in Phase 1.
 */
import type { WirePayload } from "../shared/types";

const SCENARIOS: Record<string, WirePayload[]> = {
  graphite: [
    { t: 0, kind: "SessionStart", sessionId: "graphite-preview" },
    { t: 6000, kind: "UserPromptSubmit", sessionId: "graphite-preview", title: "双剑启动演示" },
    { t: 12000, kind: "SessionEnd", sessionId: "graphite-preview" },
  ],
  // ① single task full cycle: thinking -> working(spinner) -> done(green-check)
  single: [
    { t: 0, kind: "SessionStart", sessionId: "A" },
    { t: 250, kind: "UserPromptSubmit", sessionId: "A", title: "查看 Longmemeval-s 分数" },
    { t: 800, kind: "PreToolUse", sessionId: "A" },
    { t: 1700, kind: "PostToolUse", sessionId: "A" },
    { t: 2500, kind: "PreToolUse", sessionId: "A" },
    { t: 3400, kind: "PostToolUse", sessionId: "A" },
    {
      t: 4300,
      kind: "Stop",
      sessionId: "A",
      body: "已核对旧版 answer/judge 和新版两条分数汇总路径，并整理了差异。",
    },
  ],

  // ② multi-session stack + overflow
  multi: [
    { t: 0, kind: "SessionStart", sessionId: "A" },
    { t: 150, kind: "UserPromptSubmit", sessionId: "A", title: "docs: promote techspec int…" },
    { t: 400, kind: "PreToolUse", sessionId: "A" },
    { t: 700, kind: "SessionStart", sessionId: "B" },
    { t: 850, kind: "UserPromptSubmit", sessionId: "B", title: "查看 Longmemeval-s 分数" },
    { t: 1100, kind: "PreToolUse", sessionId: "B" },
    { t: 1500, kind: "Stop", sessionId: "A", body: "반갑습니다. 작업 이어갈 것 있으면 바로 처리하겠습니다." },
    { t: 2000, kind: "SessionStart", sessionId: "C" },
    { t: 2150, kind: "UserPromptSubmit", sessionId: "C", title: "근데 conductive network 이거…" },
    { t: 2400, kind: "PreToolUse", sessionId: "C" },
    { t: 2900, kind: "SessionStart", sessionId: "D" },
    { t: 3050, kind: "UserPromptSubmit", sessionId: "D", title: "프로토타입 시나리오 띄우기" },
    { t: 3300, kind: "PreToolUse", sessionId: "D" },
    { t: 4000, kind: "Stop", sessionId: "B", body: "좋습니다. 필요한 거 있으면 바로 이어서 보겠습니다." },
    { t: 4900, kind: "Stop", sessionId: "C", body: "설명만 원하는 거라 코드 작업은 안 하고 개념만 짧게 정리할게요." },
    { t: 5800, kind: "Stop", sessionId: "D", body: "시나리오 4개를 띄웠습니다." },
  ],

  // ③ permission -> inline reply
  permission: [
    { t: 0, kind: "SessionStart", sessionId: "A" },
    { t: 250, kind: "UserPromptSubmit", sessionId: "A", title: "빌드 캐시 정리 후 재빌드" },
    { t: 700, kind: "PreToolUse", sessionId: "A" },
    {
      t: 1600,
      kind: "PermissionRequest",
      sessionId: "A",
      perm: { tool: "Bash", cmd: "rm -rf build/ && npm run build" },
    },
  ],

  // ④ error state
  error: [
    { t: 0, kind: "SessionStart", sessionId: "A" },
    { t: 250, kind: "UserPromptSubmit", sessionId: "A", title: "flaky 테스트 재현" },
    { t: 700, kind: "PreToolUse", sessionId: "A" },
    { t: 1500, kind: "PostToolUse", sessionId: "A" },
    { t: 2300, kind: "PreToolUse", sessionId: "A" },
    {
      t: 3100,
      kind: "PostToolUseFailure",
      sessionId: "A",
      body: "테스트 러너가 exit 1로 종료됨 — 스택트레이스 확인 필요.",
    },
  ],
};

export { SCENARIOS };
