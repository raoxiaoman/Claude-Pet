/*
 * Claude-Pet renderer — keeps the prototype's render / animation / reorder /
 * fade / autoDetectFrames logic, but the mock scenario engine is replaced by an
 * IPC-driven feed (window.claudePet.onState). The session store is owned by the
 * main process; the renderer just receives snapshots and paints cards + the pet.
 */
import workAtlas from "./assets/graphite-work-loop.webp?url";
import litAtlas from "./assets/graphite-lit-idle.png?url";
import graphiteRetinaAtlas from "./assets/graphite-retina-base.webp?url";
import { FRAME_H, FRAME_W, ROW, ROW_ANIM, STATE_LABEL } from "../shared/constants";
import type { ClaudePetBridge, PermissionDecision, PetAsset, SessionState, StatePayload } from "../shared/types";
import { graphiteDisplayRow, graphiteWorkFrame } from "./graphite-animation";
import { drawGraphiteBeams } from "./graphite-beams";

// ── shared constants (bundled directly; IPC still comes through the bridge) ──
const bridge: ClaudePetBridge | null = window.claudePet ?? null;
const WORKING = new Set(["working", "thinking", "juggling", "sweeping", "carrying"]);
const isPingpong = (r: number): boolean => ROW_ANIM[r]?.mode === "pingpong";

// ── DOM ──
const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;
const cardsEl = $("cards");
const petSprite = $("petSprite");
const widget = $("widget");
const petCount = $("petCount");
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// ── local card UI state + element bookkeeping ──
interface CardLocal {
  expanded: boolean;
  replying: boolean;
  truncatable: boolean;
}
type CardEl = HTMLDivElement & { _icon?: string };

// ── state (renderer-local mirror) ──
let cards: SessionState[] = []; // the main snapshot's cards (SessionState[])
let curPetRow: number = ROW.idle;
let widgetHovered = false; // whether the cursor is over the widget (drives collapse)
let dragging = false; // whether the pet is being dragged (don't collapse / disable click-through mid-drag)
const frameCounts: Record<number, number> = {}; // atlas row -> autoDetectFrames result
let idleAlpha: Uint8ClampedArray | null = null; // idle frame RGBA, for the per-pixel hover hit test
const cardLocal = new Map<string, CardLocal>(); // sessionId -> { expanded, replying, truncatable }

function iconFor(s: SessionState): string {
  if (s.pendingPermission) return "clock";
  if (s.state === "error") return "error";
  if (s.state === "attention") return "check";
  if (WORKING.has(s.state)) return "spinner";
  return "none";
}
function bodyFor(s: SessionState): string {
  if (s.pendingPermission)
    return `${s.pendingPermission.tool} · ${s.pendingPermission.cmd}`;
  return s.body || (s.state === "error" ? "发生错误。" : "");
}

const ICON_SVG: Record<string, string> = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  clock: '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

// ── keyed render + FLIP reorder ──
const els = new Map<string, CardEl>();
const lastCardState = new Map<string, string>(); // sessionId -> prev state, to detect transitions
let stayOpen = false; // a completion keeps the stack open until work resumes / manual collapse
let selectedSession: string | undefined;
let knownPending = new Set<string>();
let approvalPulseUntil = 0;
const approvalSeen = new Map<string, number>();
const sessionList = $("sessionList");
const approvalStrip = $<HTMLButtonElement>("approvalStrip");

function render(): void {
  const pending = cards.filter((s) => s.pendingPermission);
  const all = [...pending, ...cards.filter((s) => !s.pendingPermission)];
  const pendingKey = (s: SessionState): string => `${s.sessionId}:${s.pendingPermission?.id ?? ""}`;
  const incoming = pending.find((s) => !knownPending.has(pendingKey(s)));
  knownPending = new Set(pending.map(pendingKey));
  if (incoming && !isReplying()) selectedSession = incoming.sessionId;
  widget.classList.toggle("has-pending-approval", pending.length > 0);
  const selected = all.find((s) => s.sessionId === selectedSession) ?? all[0];
  selectedSession = selected?.sessionId;
  petCount.textContent = String(pending.length || all.length);
  petCount.hidden = !all.length;
  petCount.classList.toggle("has-approval", pending.length > 0);
  petCount.setAttribute("aria-label", pending.length ? `待审批 ${pending.length}` : `${all.length} 个会话`);
  approvalStrip.hidden = !pending.length;
  approvalStrip.textContent = `审批队列 · ${pending.length} 项`;
  approvalStrip.onclick = () => {
    selectedSession = pending[0]?.sessionId;
    render();
  };
  let justCompleted = false, workResumed = false;
  const keep = new Set(all.map((s) => s.sessionId));
  for (const id of lastCardState.keys()) if (!keep.has(id)) { lastCardState.delete(id); approvalSeen.delete(id); }
  for (const s of all) {
    const prev = lastCardState.get(s.sessionId);
    if (s.state === "attention" && prev !== "attention") justCompleted = true;
    if (WORKING.has(s.state) && !WORKING.has(prev ?? "")) workResumed = true;
    const approved = s.permissionAllowedAt ?? 0;
    if (prev && approved > (approvalSeen.get(s.sessionId) ?? 0)) approvalPulseUntil = performance.now() + 420;
    approvalSeen.set(s.sessionId, approved);
    lastCardState.set(s.sessionId, s.state);
  }
  if (workResumed) stayOpen = false;
  if (justCompleted) stayOpen = true;
  if (pinnedOpen()) widget.classList.remove("is-collapsed");
  else if (!widgetHovered) widget.classList.add("is-collapsed");
  // 保留按钮节点，状态推送时不打断键盘焦点。
  const rows = new Map(Array.from(sessionList.querySelectorAll<HTMLButtonElement>("button")).map((b) => [b.dataset.id, b]));
  for (const [id, b] of rows) if (!id || !keep.has(id)) b.remove();
  all.forEach((s, i) => {
    const b = rows.get(s.sessionId) ?? document.createElement("button");
    b.type = "button";
    b.dataset.id = s.sessionId;
    b.setAttribute("aria-pressed", String(s === selected));
    b.classList.toggle("has-approval", !!s.pendingPermission);
    b.textContent = `${s.pendingPermission ? "待审批" : s.state === "attention" ? "已完成" : STATE_LABEL[s.state] || "会话"} · ${s.title || "无标题"}`;
    b.title = s.body || s.title || "无标题";
    b.onclick = () => { selectedSession = s.sessionId; render(); };
    if (sessionList.children[i] !== b) sessionList.insertBefore(b, sessionList.children[i] ?? null);
  });
  els.forEach((el, id) => {
    if (!keep.has(id)) { el.remove(); els.delete(id); cardLocal.delete(id); }
    else el.hidden = id !== selectedSession;
  });
  if (selected) {
    let el = els.get(selected.sessionId);
    if (!el) {
      el = buildCard(selected.sessionId);
      els.set(selected.sessionId, el);
      cardsEl.append(el);
    }
    el.hidden = false;
    paintCard(el, selected, { latest: selected.state === "attention" });
  }
}

function updateFades(): void {
  cardsEl.classList.toggle("fade-top", cardsEl.scrollTop > 2);
}
cardsEl.addEventListener("scroll", updateFades);

function local(id: string): CardLocal {
  let l = cardLocal.get(id);
  if (!l) {
    l = { expanded: false, replying: false, truncatable: false };
    cardLocal.set(id, l);
  }
  return l;
}

function buildCard(id: string): CardEl {
  const el = document.createElement("div") as CardEl;
  el.className = "card";
  el.innerHTML = `
      <div class="card__top">
        <div class="card__status"><span class="slot" aria-hidden="true"></span><span class="card__status-text"></span></div>
        <button type="button" class="card__close" title="关闭卡片" aria-label="关闭卡片">×</button>
      </div>
      <div class="card__title"></div>
      <div class="card__body-scroll"><div class="card__body"></div></div>
      <div class="card__actions">
        <button type="button" class="card__terminal">打开终端 <span aria-hidden="true">↗</span></button>
        <button type="button" class="card__expand" hidden aria-expanded="false">展开详情</button>
        <button type="button" class="card__replyBtn" hidden>回复</button>
      </div>
      <div class="card__permission" hidden>
        <button type="button" class="card__deny">拒绝</button>
        <button type="button" class="card__allow">允许本次</button>
      </div>
      <div class="card__feedback" role="status" hidden></div>
      <div class="reply"><input type="text" placeholder="回复" /><button class="reply__send">回复</button></div>`;
  el.querySelector<HTMLButtonElement>(".card__close")!.onclick = () => {
    els.delete(id);
    cardLocal.delete(id);
    el.classList.add("is-leaving");
    setTimeout(() => el.remove(), 200);
  };
  const toggleExpand = (): void => {
    const l = local(id);
    l.expanded = !l.expanded;
    render();
  };
  el.querySelector<HTMLButtonElement>(".card__expand")!.onclick = toggleExpand;
  const terminalButton = el.querySelector<HTMLButtonElement>(".card__terminal")!;
  terminalButton.onclick = async () => {
    terminalButton.disabled = true;
    try {
      await openSessionTerminal(id, el.querySelector<HTMLElement>(".card__feedback")!);
    } finally {
      terminalButton.disabled = false;
    }
  };
  const decide = (decision: PermissionDecision): void => {
    const request = cards.find((card) => card.sessionId === id)?.pendingPermission;
    if (request) bridge?.resolvePermission(request.id || id, decision);
  };
  el.querySelector<HTMLButtonElement>(".card__deny")!.onclick = () => decide("deny");
  el.querySelector<HTMLButtonElement>(".card__allow")!.onclick = () => decide("allow");
  el.querySelector<HTMLButtonElement>(".card__replyBtn")!.onclick = () => {
    local(id).replying = true;
    render();
    bridge?.setReplyFocus(true); // promote the window to key (so typing works)
    el.querySelector<HTMLInputElement>(".reply input")!.focus();
  };
  const send = (): void => {
    const s = cards.find((c) => c.sessionId === id);
    const msg = el.querySelector<HTMLInputElement>(".reply input")!.value;
    local(id).replying = false;
    bridge?.setReplyFocus(false);
    if (s && !s.pendingPermission && bridge) {
      bridge.sendReply({ sessionId: id, message: msg });
    }
    render();
  };
  el.querySelector<HTMLButtonElement>(".reply__send")!.onclick = send;
  const replyInput = el.querySelector<HTMLInputElement>(".reply input")!;
  const cancelReply = (): void => {
    local(id).replying = false;
    bridge?.setReplyFocus(false);
    // Dismiss a held Stop reply so the agent stops normally (no-op on a card
    // with nothing held). An empty message is treated as "dismiss" by main.
    bridge?.sendReply({ sessionId: id, message: "" });
    render();
  };
  replyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") send();
    else if (e.key === "Escape") cancelReply(); // intuitive close without sending
  });
  replyInput.addEventListener("blur", () => bridge?.setReplyFocus(false));
  return el;
}

function paintCard(el: CardEl, s: SessionState, { latest }: { latest: boolean }): void {
  const l = local(s.sessionId);
  el.querySelector<HTMLElement>(".card__title")!.textContent = s.title || "(无标题)";
  const body = el.querySelector<HTMLElement>(".card__body")!;
  const text = bodyFor(s);
  body.textContent = text;
  body.hidden = !text;
  el.classList.toggle("is-latest", latest);
  el.classList.toggle("needs-permission", !!s.pendingPermission);
  el.querySelector<HTMLElement>(".card__permission")!.hidden = !s.pendingPermission;
  el.querySelector<HTMLElement>(".card__close")!.hidden = !!s.pendingPermission;

  const slot = el.querySelector<HTMLElement>(".slot")!;
  const icon = iconFor(s);
  el.dataset.status = icon;
  el.querySelector<HTMLElement>(".card__status-text")!.textContent =
    s.pendingPermission ? "等待审批"
      : s.state === "error" ? "任务受阻"
      : s.state === "attention" ? "已完成"
      : s.state === "sleeping" ? "会话已结束"
      : STATE_LABEL[s.state] || "会话就绪";
  if (el._icon !== icon) {
    el._icon = icon;
    slot.innerHTML =
      icon === "none"
        ? ""
        : icon === "spinner"
          ? '<div class="icon icon--spinner"></div>'
          : icon === "check"
            ? `<div class="icon icon--check">${ICON_SVG.check}</div>`
            : icon === "clock"
              ? `<div class="icon icon--clock">${ICON_SVG.clock}</div>`
              : '<div class="icon icon--error">!</div>';
  }

  el.querySelector<HTMLButtonElement>(".card__replyBtn")!.hidden = l.replying;
  el.classList.toggle("is-replying", l.replying);
  el.classList.toggle("is-expanded", l.expanded);

  requestAnimationFrame(() => {
    const title = el.querySelector<HTMLElement>(".card__title")!;
    if (!l.expanded) l.truncatable = body.scrollHeight - body.clientHeight > 2 ||
      title.scrollHeight - title.clientHeight > 2;
    const ex = el.querySelector<HTMLButtonElement>(".card__expand")!;
    ex.hidden = !l.truncatable || l.replying;
    ex.textContent = l.expanded ? "收起详情" : "展开详情";
    ex.setAttribute("aria-expanded", String(l.expanded));
  });
}

// ── pet sprite animation ──
// Playback modes follow the asset spec (docs/02 §4.3): idle=pingpong,
// running/waiting/review=loop, waving/jumping=once→idle, failed=hold(last frame).
// Hover plays a one-shot wave (greeting once, then settles back to idle), not an
// endless loop.
const petEl = $("pet");
const terminalNotice = $("terminalNotice");
let terminalTapPending = false;
let terminalNoticeTimer: ReturnType<typeof setTimeout> | undefined;

async function openSessionTerminal(id: string | undefined, feedback: HTMLElement): Promise<void> {
  const result = await (bridge?.focusTerminal(id) ?? Promise.resolve("unsupported")).catch(() => "failed");
  feedback.hidden = result === "opened";
  feedback.textContent = result === "missing" ? "没有找到仍在运行的对应终端。"
    : result === "unsupported" ? "当前支持在 Kaku 中打开会话。"
    : result === "failed" ? "终端暂时无法切换，请重试。" : "";
  if (feedback === terminalNotice) {
    clearTimeout(terminalNoticeTimer);
    if (!feedback.hidden) terminalNoticeTimer = setTimeout(() => { feedback.hidden = true; }, 3500);
  }
}
const HOVER_ROW = ROW.waving;
let graphite = false;
let graphiteRetinaReady = false;
const graphiteRetinaRows: Readonly<Record<number, number>> = {
  [ROW.idle]: 0,
  [ROW["running-right"]]: 1,
  [ROW["running-left"]]: 2,
  [ROW.failed]: 3,
};
let dragRow: number | null = null;
let lastScreenX = 0;
const eyeLayer = document.createElement("div");
eyeLayer.style.cssText = "position:absolute;inset:0;pointer-events:none;background-repeat:no-repeat;opacity:0;transition:opacity 450ms";
eyeLayer.style.backgroundImage = `url("${litAtlas}")`;
eyeLayer.style.backgroundSize = `${6 * FRAME_W}px ${FRAME_H}px`;
petSprite.append(eyeLayer);
const workLayer = document.createElement("div");
workLayer.style.cssText = "position:absolute;left:-64px;top:0;width:320px;height:208px;pointer-events:none;background-repeat:no-repeat";
workLayer.style.backgroundImage = `url("${workAtlas}")`;
workLayer.style.backgroundSize = `1280px ${9 * FRAME_H}px`;
workLayer.hidden = true;
const beamLayer = document.createElement("canvas");
beamLayer.width = 640;
beamLayer.height = FRAME_H * 2;
beamLayer.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
beamLayer.hidden = true;
const beamContext = beamLayer.getContext("2d");
workLayer.append(beamLayer);
petSprite.append(workLayer);
let workElapsed = 0;
let wasShowingWork = false;
let shownWorkFrame = -1;

let hoverShot = false; // cursor is over the pet's VISIBLE pixels -> one-shot wave

// Per-pixel hit test: sample the idle sprite's alpha so the wave only fires over
// the pet's actual pixels, not the transparent margins of its bounding box.
function isOverPet(clientX: number, clientY: number): boolean {
  if (!idleAlpha) return true; // before the sprite decodes: fall back to the box
  const rect = petEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return true;
  const fx = Math.floor(((clientX - rect.left) / rect.width) * FRAME_W);
  const fy = Math.floor(((clientY - rect.top) / rect.height) * FRAME_H);
  if (fx < 0 || fx >= FRAME_W || fy < 0 || fy >= FRAME_H) return false;
  return idleAlpha[(fy * FRAME_W + fx) * 4 + 3] > 16;
}
petEl.addEventListener("pointermove", (e) => {
  if (!dragging) hoverShot = isOverPet(e.clientX, e.clientY);
});
petEl.addEventListener("pointerleave", () => (hoverShot = false));
// Right-click the pet -> native "펫 关闭" menu (Codex parity).
petEl.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  bridge?.showPetMenu();
});

// ── pet drag (move between dual monitors) ──
//    Pointer capture keeps move events flowing even when the cursor leaves the
//    pet. The main process tracks the window by the global cursor point, so it
//    crosses monitor boundaries and survives HiDPI scale differences.
let dragRAF = 0;
let pinnedByClick = false; // 终端不可用时可通过任务卡片继续查看结果。
let downX = 0,
  downY = 0,
  petMoved = false; // distinguishes a tap from a drag
petEl.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return; // left button only
  dragging = true;
  downX = lastScreenX = e.screenX;
  downY = e.screenY;
  dragRow = null;
  petMoved = false;
  try {
    petEl.setPointerCapture(e.pointerId);
  } catch {
    /* ignore */
  }
  e.preventDefault();
});
petEl.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  if (!petMoved) {
    if (Math.abs(e.screenX - downX) <= 4 && Math.abs(e.screenY - downY) <= 4) return;
    petMoved = true;
    bridge?.dragStart();
  }
  const dx = e.screenX - lastScreenX;
  if (petMoved && Math.abs(dx) >= 2) {
    dragRow = dx > 0 ? ROW["running-right"] : ROW["running-left"];
    lastScreenX = e.screenX;
  }
  if (dragRAF) return;
  dragRAF = requestAnimationFrame(() => {
    dragRAF = 0;
    bridge?.dragMove();
  });
});
function endPetDrag(e: PointerEvent): void {
  if (!dragging) return;
  dragging = false;
  dragRow = null;
  hoverShot = e.type !== "pointercancel" && isOverPet(e.clientX, e.clientY);
  if (dragRAF) {
    cancelAnimationFrame(dragRAF);
    dragRAF = 0;
  }
  try {
    petEl.releasePointerCapture(e.pointerId);
  } catch {
    /* ignore */
  }
  if (petMoved) bridge?.dragEnd();
  if (!petMoved && e.type !== "pointercancel") {
    if (!terminalTapPending && hoverShot) {
      terminalTapPending = true;
      void openSessionTerminal(undefined, terminalNotice).then(() => {
        pinnedByClick = !terminalNotice.hidden && cards.length > 0;
        render();
      }).finally(() => { terminalTapPending = false; });
    }
    return;
  }
  // After dropping a real drag, if the cursor is outside the widget, tidy up
  // (collapse + restore click-through).
  if (!widget.matches(":hover")) {
    if (bridge && !pinnedOpen()) bridge.setInteractive(false);
    if (!pinnedOpen()) widget.classList.add("is-collapsed");
  }
}
petEl.addEventListener("pointerup", endPetDrag);
petEl.addEventListener("pointercancel", endPetDrag);

let frame = 0,
  dir = 1,
  acc = 0,
  last = 0,
  prevTarget = -1, // last state/hover row, to re-arm one-shots on entry
  renderRow = -1, // the row actually being drawn (may differ once a clip settles)
  oncePlayed = false; // a "once" clip for the current target has finished
function tick(now: number): void {
  const waiting = graphite && hasPending();
  const approvalNod = graphite && now < approvalPulseUntil && !dragging && !hasPending();
  const activityRow = waiting ? ROW.waiting : graphite ? graphiteDisplayRow(curPetRow) : curPetRow;
  const target = dragRow ?? (hoverShot && !graphite ? HOVER_ROW : approvalNod ? ROW.idle : activityRow);
  if (target !== prevTarget) {
    prevTarget = target; // entering a row re-arms its one-shot
    oncePlayed = false;
  }
  // A finished "once" clip settles back to idle (waving/jumping → idle); "hold"
  // (failed) keeps its last frame; loop/pingpong play continuously.
  const targetMode = (ROW_ANIM[target] || ROW_ANIM[ROW.idle]).mode;
  const r = targetMode === "once" && oncePlayed ? ROW.idle : target;
  if (r !== renderRow) {
    renderRow = r;
    frame = 0;
    dir = 1;
    acc = 0;
  }
  const a = ROW_ANIM[r] || ROW_ANIM[ROW.idle];
  const graphiteIdle = graphite && r === ROW.idle;
  const fc = graphiteIdle ? 6 : isPingpong(r) ? a.frames : Math.max(1, frameCounts[r] || a.frames);
  const elapsedSinceFrame = last ? now - last : 0;
  acc += elapsedSinceFrame;
  last = now;
  if (reducedMotion.matches) {
    frame = 0;
    dir = 1;
    acc = 0;
  } else if (acc >= (graphiteIdle ? 180 : a.ms)) {
    acc = 0;
    if (isPingpong(r)) {
      frame += dir;
      if (frame >= fc - 1 || frame <= 0) dir *= -1;
    } else if (a.mode === "once" || a.mode === "hold") {
      if (frame < fc - 1) frame++;
      else if (a.mode === "once") oncePlayed = true; // end reached → settle to idle next tick
      // "hold": stay on the last frame
    } else {
      frame = (frame + 1) % fc; // loop
    }
  }
  if (frame >= fc) frame = 0;
  eyeLayer.hidden = !graphiteIdle;
  const eyesLit = graphiteIdle && (waiting || hoverShot || approvalNod);
  eyeLayer.style.transitionDuration = reducedMotion.matches ? "0ms" : eyesLit ? "140ms" : "450ms";
  eyeLayer.style.opacity = eyesLit ? "1" : "0";
  eyeLayer.style.backgroundPosition = `${-frame * FRAME_W}px 0`;
  const working = graphite && curPetRow === ROW.running;
  // 审批或拖动期间暂停循环，恢复时沿用同一轮任务的动画位置。
  if (!working && !waiting) workElapsed = 0;
  const showWork = working && !waiting && dragRow === null && !approvalNod;
  const nodProgress = approvalNod && !reducedMotion.matches ? Math.sin(Math.PI * (1 - (approvalPulseUntil - now) / 420)) : 0;
  petSprite.style.translate = nodProgress ? `0 ${Math.round(nodProgress * 3)}px` : "";
  workLayer.hidden = !showWork;
  if (showWork) {
    if (wasShowingWork) workElapsed += elapsedSinceFrame;
    const i = graphiteWorkFrame(workElapsed, reducedMotion.matches);
    if (i !== shownWorkFrame) {
      shownWorkFrame = i;
      workLayer.style.backgroundPosition = `${-(i % 4) * 320}px ${-Math.floor(i / 4) * FRAME_H}px`;
      beamLayer.hidden = !beamContext || !drawGraphiteBeams(beamContext, i);
    }
  }
  wasShowingWork = showWork;
  const retinaRow = graphiteRetinaRows[r];
  const useRetina = graphite && graphiteRetinaReady && retinaRow !== undefined && !showWork;
  petSprite.classList.toggle("uses-graphite-retina", useRetina);
  const visibleRow = useRetina ? retinaRow : r;
  petSprite.style.backgroundPosition = showWork ? "192px 0" : `${-frame * FRAME_W}px ${-visibleRow * FRAME_H}px`;
  requestAnimationFrame(tick);
}

// ── rest = collapsed (pet + count badge). hover expands the cards; leaving
//    collapses again. While a permission is pending or a reply is being typed,
//    leaving does NOT collapse and click-through stays on (avoid a visible but
//    un-clickable state). #widget hover toggles click-through (setInteractive).
function hasPending(): boolean {
  return cards.some((c) => c && c.pendingPermission);
}
function isReplying(): boolean {
  return [...cardLocal.values()].some((l) => l && l.replying);
}
function pinnedOpen(): boolean {
  return hasPending() || isReplying() || pinnedByClick || stayOpen;
}
widget.classList.add("is-collapsed"); // default rest state
widget.addEventListener("mouseenter", () => {
  widgetHovered = true;
  bridge?.setInteractive(true);
  widget.classList.remove("is-collapsed");
});
widget.addEventListener("mouseleave", () => {
  widgetHovered = false;
  if (bridge && !pinnedOpen() && !dragging) bridge.setInteractive(false);
  if (!pinnedOpen() && !dragging) widget.classList.add("is-collapsed");
});

// ── manual collapse (⌄) — lives inside the pet now, so stop its pointer events
//    from starting a pet drag/tap ──
const collapseBtn = $("collapse");
collapseBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
collapseBtn.onclick = (e) => {
  e.stopPropagation();
  if (!widget.classList.contains("is-collapsed")) {
    stayOpen = false; // collapsing dismisses a shown completion result
    pinnedByClick = false;
  }
  widget.classList.toggle("is-collapsed");
};

// ── load the sprite (path from main) + 🐾 fallback + autoDetectFrames ──
function applyPetAsset(asset: PetAsset | null | undefined): void {
  const url = asset && asset.spritesheetUrl;
  graphite = asset?.meta.id === "sd-gundam-graphite";
  widget.classList.toggle("graphite-pet", graphite);
  if (graphite) {
    // Retina 图集沿用标准帧坐标，资源加载时可继续显示兼容图集。
    const retina = new Image();
    retina.onload = () => {
      petSprite.style.setProperty("--graphite-retina-url", `url("${graphiteRetinaAtlas}")`);
      graphiteRetinaReady = true;
    };
    retina.src = graphiteRetinaAtlas;
  }
  if (!url) {
    petSprite.classList.add("is-fallback");
    return;
  }
  petSprite.classList.remove("is-fallback");
  const img = new Image();
  img.onload = () => {
    petSprite.style.setProperty("--sprite-url", `url("${url}")`);
    try {
      detectFrames(img);
    } catch {
      /* fall back to per-row defaults when getImageData is unavailable */
    }
  };
  img.onerror = () => petSprite.classList.add("is-fallback");
  img.src = url;
  petSprite.style.setProperty("--sprite-url", `url("${url}")`);
}

// autoDetectFrames: scan the canvas for transparent cells to derive the real
// per-row frame count (prevents flicker on empty cells).
function detectFrames(image: HTMLImageElement): void {
  const cols = Math.round(image.naturalWidth / FRAME_W);
  const rows = Math.round(image.naturalHeight / FRAME_H);
  const cv = document.createElement("canvas");
  cv.width = image.naturalWidth;
  cv.height = image.naturalHeight;
  const cx = cv.getContext("2d", { willReadFrequently: true })!;
  cx.drawImage(image, 0, 0);
  // Idle frame (row 0, col 0) alpha — the silhouette used for the hover hit test.
  idleAlpha = cx.getImageData(0, 0, FRAME_W, FRAME_H).data;
  for (let r = 0; r < rows; r++) {
    let lastNonEmpty = 0;
    for (let c = 0; c < cols; c++) {
      const d = cx.getImageData(c * FRAME_W, r * FRAME_H, FRAME_W, FRAME_H).data;
      let opaque = 0;
      for (let i = 3; i < d.length; i += 28) {
        if (d[i] > 16 && ++opaque > 12) break;
      }
      if (opaque > 12) lastNonEmpty = c + 1;
    }
    frameCounts[r] = Math.max(1, lastNonEmpty);
  }
}

// ── IPC-driven: refresh cards / pet from the main snapshot ──
let petAssetApplied = false;
function onSnapshot(snap: StatePayload): void {
  if (!snap) return;
  if (snap.petAsset && !petAssetApplied) {
    applyPetAsset(snap.petAsset);
    petAssetApplied = true;
  } else if (!snap.petAsset && !petAssetApplied) {
    petSprite.classList.add("is-fallback");
    petAssetApplied = true;
  }
  cards = Array.isArray(snap.cards) ? snap.cards : [];
  if (typeof snap.petRow === "number") curPetRow = snap.petRow;
  render();
}

if (bridge && typeof bridge.onState === "function") {
  bridge.onState(onSnapshot);
} else {
  // Opened without a preload (static preview): show only the fallback pet.
  petSprite.classList.add("is-fallback");
}

// ── update toast: surface a newer GitHub release (install = `curl | bash`) ──
const updateToast = $("updateToast");
const updateVersion = $("updateVersion");
$("updateBtn").addEventListener("click", () => bridge?.runUpdate());
$("updateLater").addEventListener("click", () => (updateToast.hidden = true));
if (bridge && typeof bridge.onUpdateAvailable === "function") {
  bridge.onUpdateAvailable((info) => {
    updateVersion.textContent = info.version;
    updateToast.hidden = false;
  });
}

render();
requestAnimationFrame(tick);
