import { ROW } from "../shared/constants";

const drawFrames = 4;
const drawFrameMs = 140;
const scanFrames = 24;
const scanMs = 800;
const heldFrame = drawFrames + scanFrames;
const drawMs = drawFrames * drawFrameMs;
const swingAndStow = [
  [heldFrame, 160],
  [29, 180], [30, 160],
  [heldFrame, 95],
  [31, 180], [32, 160],
  [heldFrame, 160],
  [3, 130], [2, 130], [1, 145], [0, 650],
] as const;
const cycleMs = drawMs + swingAndStow.reduce((sum, [, duration]) => sum + duration, 0);

export function graphiteWorkFrame(elapsed: number, reduceMotion = false): number {
  if (reduceMotion) return heldFrame;
  if (elapsed < drawMs) return Math.floor(elapsed / drawFrameMs);
  if (elapsed < drawMs + scanMs) {
    return drawFrames + Math.floor((elapsed - drawMs) * scanFrames / scanMs);
  }
  // 扫眼只插在第一次拔剑之后，后续播放完整的拔剑、挥砍与收剑循环。
  let time = (elapsed - scanMs) % cycleMs;
  if (time < drawMs) return Math.floor(time / drawFrameMs);
  time -= drawMs;
  for (const [frame, duration] of swingAndStow) {
    if (time < duration) return frame;
    time -= duration;
  }
  return 0;
}

export function graphiteDisplayRow(activityRow: number): number {
  if (activityRow === ROW.review || activityRow === ROW.waving || activityRow === ROW.waiting) {
    return ROW.idle;
  }
  return activityRow;
}
