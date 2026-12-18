import { test } from "node:test";
import assert from "node:assert/strict";
import { watchMotion } from "../static/assets/sports/js/sports-motion.js";

function setup(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ctx = {
    drawImage() {},
    getImageData: () => ({
      data: new Uint8ClampedArray(32 * 18 * 4).fill(ctx.level),
    }),
  };
  const doc = Object.assign(new EventTarget(), {
    location: new URL("https://test.local/sports"),
    createElement: () => ({ getContext: () => ctx }),
  });
  const video = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    readyState: 4,
    videoWidth: 640,
    videoHeight: 360,
    currentSrc: "/api/media/example.m3u8",
    currentTime: 0,
  });
  const frozen = t.mock.fn();
  const stop = watchMotion(video, frozen);
  t.after(stop);
  function step(level = 100, seconds = 2) {
    ctx.level = level;
    video.currentTime += seconds;
    t.mock.timers.tick(2000);
  }
  return { step, ctx, doc, video, stop, calls: () => frozen.mock.callCount() };
}

test("nearly identical samples for 12 seconds trigger one notification", (t) => {
  const { step, calls } = setup(t);
  for (let i = 0; i < 6; i++) step(100 + (i % 2));
  assert.equal(calls(), 0);
  step();
  assert.equal(calls(), 1);
  for (let i = 0; i < 10; i++) step();
  assert.equal(calls(), 1);
});

test("motion, stalled clocks and pauses reset the comparison", (t) => {
  const { step, video, doc, calls, stop } = setup(t);
  video.currentSrc = "blob:https://test.local/source";
  for (let i = 0; i < 15; i++) step(i * 4);
  for (let i = 0; i < 10; i++) step(100, 0);
  for (const field of ["paused", "seeking", "hidden"]) {
    const target = field === "hidden" ? doc : video;
    target[field] = true;
    step();
    target[field] = false;
    for (let i = 0; i < 6; i++) step();
  }
  stop();
  stop();
  step();
  assert.equal(calls(), 0);
});

test("unsupported, cross-origin and tainted video are ignored", (t) => {
  watchMotion(null, () => assert.fail())();
  const { step, ctx, video, calls } = setup(t);
  video.currentSrc = "https://elsewhere.test/stream.m3u8";
  for (let i = 0; i < 10; i++) step();
  video.currentSrc = "/stream.m3u8";
  ctx.getImageData = () => {
    throw new Error("tainted");
  };
  step();
  assert.equal(calls(), 0);
});
