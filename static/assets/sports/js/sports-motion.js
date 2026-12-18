// For same-origin HLS (native or hls.js). Keep one tiny comparison in memory.
export function watchMotion(video, onFrozen) {
  const noop = () => {};
  const doc = video?.ownerDocument || globalThis.document;
  if (
    !doc?.createElement ||
    !video?.addEventListener ||
    typeof onFrozen !== "function"
  )
    return noop;
  let context;
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = 32;
    canvas.height = 18;
    context = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    return noop;
  }
  if (!context?.getImageData || !context.drawImage) return noop;

  let reference,
    lastTime,
    samples = 0,
    stopped = false;
  function reset() {
    reference = lastTime = undefined;
    samples = 0;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    doc.removeEventListener?.("visibilitychange", reset);
    for (const event of events) video.removeEventListener?.(event, reset);
    reset();
  }
  function sample() {
    const time = video.currentTime;
    if (
      stopped ||
      doc.hidden ||
      video.paused ||
      video.ended ||
      video.seeking ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight ||
      !Number.isFinite(time)
    )
      return reset();
    if (time <= lastTime || time - lastTime > 6) {
      reset();
      lastTime = time;
      return;
    }
    lastTime = time;
    let frame;
    try {
      const src = video.currentSrc || video.src;
      if (!src || !doc.location?.origin) return reset();
      const url = new URL(src, doc.location.href);
      if (
        url.origin !== doc.location.origin ||
        (url.protocol !== "blob:" && !/\.m3u8$/i.test(url.pathname))
      )
        return reset();
      context.drawImage(video, 0, 0, 32, 18);
      frame = context.getImageData(0, 0, 32, 18).data;
    } catch {
      return stop(); // Protected or tainted video.
    }
    let difference = 0,
      changed = 0;
    if (reference) {
      for (let i = 0; i < frame.length; i += 4) {
        const delta = Math.max(
          ...[0, 1, 2].map((c) => Math.abs(frame[i + c] - reference[i + c])),
        );
        difference += delta;
        if (delta > 12) changed++;
      }
    }
    if (!reference || difference > 2 * 32 * 18 || changed > 6) {
      reference = frame;
      samples = 0;
    } else if (++samples >= 6) {
      stop();
      onFrozen();
    }
  }
  const events = ["pause", "seeking", "emptied", "waiting"];
  for (const event of events) video.addEventListener(event, reset);
  doc.addEventListener?.("visibilitychange", reset);
  const timer = setInterval(sample, 2000);
  return stop;
}
