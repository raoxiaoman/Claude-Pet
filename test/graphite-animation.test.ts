import assert from "node:assert/strict";
import test from "node:test";
import * as state from "../src/main/state";
import { graphiteBladeSegments, graphiteDisplayRow, graphiteWorkFrame } from "../src/renderer/graphite-animation";
import { ROW } from "../src/shared/constants";

test("高达完成任务后回到正面待机，结果仍保留在卡片上", () => {
  const store = state.createStore();
  state.applyEvent(store, { kind: "UserPromptSubmit", sessionId: "a", title: "检查构建" });
  assert.equal(graphiteDisplayRow(state.snapshot(store).petRow), ROW.running);

  state.applyEvent(store, { kind: "Stop", sessionId: "a", body: "构建通过" });
  const snap = state.snapshot(store);
  assert.equal(snap.petRow, ROW.review);
  assert.equal(graphiteDisplayRow(snap.petRow), ROW.idle);
  assert.equal(snap.cards[0].body, "构建通过");
});

test("高达区分待输入、受阻和空闲", () => {
  assert.equal(graphiteDisplayRow(ROW.waving), ROW.idle);
  assert.equal(graphiteDisplayRow(ROW.failed), ROW.failed);
  assert.equal(graphiteDisplayRow(ROW.idle), ROW.idle);
});

test("工作开场扫眼一次，之后循环拔剑、双手挥砍并收剑", () => {
  assert.deepEqual([0, 140, 280, 420, 560, 1359, 1360].map((ms) => graphiteWorkFrame(ms)), [0, 1, 2, 3, 4, 27, 28]);
  assert.deepEqual([1520, 1700, 1955, 2135].map((ms) => graphiteWorkFrame(ms)), [29, 30, 31, 32]);
  assert.deepEqual([2455, 2585, 2715, 2860].map((ms) => graphiteWorkFrame(ms)), [3, 2, 1, 0]);
  assert.equal(graphiteWorkFrame(3650), 1);
  assert.equal(graphiteWorkFrame(4230), 29);
  for (let ms = 1360; ms < 9000; ms += 20) {
    const frame = graphiteWorkFrame(ms);
    assert(frame < 4 || frame >= 28, "后续循环不重复播放扫眼");
  }
});

test("减弱动态效果时保留静态持剑画面", () => {
  assert.equal(graphiteWorkFrame(0, true), 28);
  assert.equal(graphiteWorkFrame(1700, true), 28);
});

test("四个挥砍姿势都在握柄上显示两把相同长度的光剑", () => {
  assert.equal(graphiteBladeSegments(28).length, 0);
  for (const frame of [29, 30, 31, 32]) {
    const blades = graphiteBladeSegments(frame);
    assert.equal(blades.length, 2);
    for (const { x, y, tipX, tipY } of blades) {
      assert.ok(Math.abs(Math.hypot(tipX - x, tipY - y) - 64) < 0.01);
      assert.ok(tipX > 5 && tipX < 315 && tipY > 5 && tipY < 203);
    }
  }
});
