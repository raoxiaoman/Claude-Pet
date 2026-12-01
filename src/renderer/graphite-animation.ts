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

type Mount = readonly [x: number, y: number, angle: number];

// 坐标与 320 × 208 的工作帧对齐，角度沿对应握柄的发射轴。
const mounts: Readonly<Partial<Record<number, readonly Mount[]>>> = {
  29: [[192, 65.7, -133], [192, 115.4, -47]],
  30: [[123.2, 132.9, -168], [219.1, 115.8, -40]],
  31: [[124.6, 67.6, -53], [131.5, 105.3, -137]],
  32: [[177.7, 121.8, -150], [113.1, 119.1, -132]],
};
const bladeLength = 64; // 沿用定稿持剑画面的长度。

export function graphiteBladeSegments(frame: number) {
  return (mounts[frame] ?? []).map(([x, y, angle]) => {
    const radians = angle * Math.PI / 180;
    return { x, y, tipX: x + bladeLength * Math.cos(radians), tipY: y + bladeLength * Math.sin(radians) };
  });
}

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
