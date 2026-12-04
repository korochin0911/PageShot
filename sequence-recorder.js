import { SEQUENCE_OUTPUTS, fittedSize, nextFrameAt, sequenceOptions } from "./sequence.js";
import { ANIMATION_TYPES, generateAnimation } from "./sequence-animation.js";
import { createFramePipeline } from "./sequence-frame-pipeline.js";
import { createSequenceWorkspace, holdSequenceWorkspace } from "./sequence-storage.js";
import { writeZip } from "./zip.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let activeSession;
const archives = new Map();

export function stopSequence() {
  if (activeSession?.recording) activeSession.stopped = true;
}

export function cancelSequence() {
  activeSession?.controller.abort();
}

export async function releaseSequence(url) {
  const workspace = archives.get(url);
  if (!workspace) return;
  archives.delete(url);
  URL.revokeObjectURL(url);
  await workspace.dispose();
}

function registerOutput(file, workspace) {
  const url = URL.createObjectURL(file);
  archives.set(url, workspace);
  return url;
}

export async function openConvertedSequence(name, format) {
  if (!Object.hasOwn(ANIMATION_TYPES, format)) throw new Error("変換形式が無効です。");
  const workspace = await holdSequenceWorkspace(name);
  try {
    return registerOutput(await workspace.read("animation", ANIMATION_TYPES[format]), workspace);
  } catch (error) {
    await workspace.dispose().catch(console.error);
    throw error;
  }
}

async function report(state, message) {
  await chrome.runtime.sendMessage({ target: "sequence-status", status: { state, mode: "sequence", message } });
}

async function encode(canvas, format) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, `image/${format}`, 0.82));
  if (!blob || blob.type !== `image/${format}`) throw new Error(`${format.toUpperCase()}に変換できませんでした。`);
  return blob;
}

async function* contactSheets(frames, signal) {
  const cellWidth = 480, pictureHeight = 300, labelHeight = 28;
  for (let start = 0; start < frames.length; start += 10) {
    const batch = frames.slice(start, start + 10);
    const canvas = document.createElement("canvas");
    canvas.width = cellWidth * 2;
    canvas.height = Math.ceil(batch.length / 2) * (pictureHeight + labelHeight);
    const context = canvas.getContext("2d");
    context.fillStyle = "#f1f4f2";
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < batch.length; index++) {
      const frame = batch[index];
      const image = await createImageBitmap(frame.blob);
      try {
        signal.throwIfAborted();
        const x = (index % 2) * cellWidth, y = Math.floor(index / 2) * (pictureHeight + labelHeight);
        const size = fittedSize(image.width, image.height, cellWidth - 8, pictureHeight - 8);
        context.drawImage(image, x + (cellWidth - size.width) / 2, y + (pictureHeight - size.height) / 2, size.width, size.height);
        context.fillStyle = "#182e24";
        context.font = "16px sans-serif";
        context.fillText(`#${String(start + index + 1).padStart(4, "0")}   ${(frame.elapsedMs / 1000).toFixed(3)} s`, x + 10, y + pictureHeight + 19);
      } finally { image.close(); }
    }
    const blob = await encode(canvas, "webp");
    signal.throwIfAborted();
    yield { name: `sheets/sheet-${String(start / 10 + 1).padStart(3, "0")}.webp`, blob };
  }
}

async function* sequenceEntries(frames, options, size, durationActualMs, stopReason, startedAt, page, signal) {
  yield* frames;
  const sheetNames = [];
  for await (const sheet of contactSheets(frames, signal)) {
    sheetNames.push(sheet.name);
    yield sheet;
  }
  const metadata = {
    schemaVersion: 1, app: "Korochin PageShot", startedAt, page,
    ...options, width: size.width, height: size.height, durationActualMs, stopReason,
    frameCount: frames.length,
    timing: "elapsedMs is the actual sampling time after capture began, not a guaranteed source-frame presentation time. Identical frames are retained. No audio.",
    frames: frames.map(({ name, elapsedMs }) => ({ file: name, elapsedMs })),
    sheets: sheetNames
  };
  yield { name: "manifest.json", blob: JSON.stringify(metadata, null, 2) };
  yield { name: "README.txt", blob: "PageShot 連続撮影\nまず sheets/ の時刻付き一覧画像を見て、細部は frames/ の連番画像で確認してください。\nmanifest.json の elapsedMs は撮影開始から実際に画像を切り出した時刻です。10fps等は目標値で、負荷による間引き・同一画像の繰り返しがあり得ます。音声は含みません。\n" };
}

export async function recordSequence(streamId, input, page, measureElement) {
  if (activeSession) throw new Error("連続撮影はすでに実行中です。");
  const options = sequenceOptions(input);
  const controller = new AbortController();
  const { signal } = controller;
  const session = { controller, recording: false, stopped: false };
  activeSession = session;
  let stream, video, readyTimer, workspace, outputUrl, pipeline;
  try {
    // Consume the stream ID immediately, before the countdown (IDs are short-lived).
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }
    });
    signal.throwIfAborted();
    const track = stream.getVideoTracks()[0];
    video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    document.body.append(video);
    await Promise.race([
      video.play(),
      new Promise((_, reject) => { readyTimer = setTimeout(() => reject(new Error("タブの映像を開始できませんでした。")), 8000); })
    ]);
    clearTimeout(readyTimer);
    workspace = await createSequenceWorkspace();
    const frameWriter = await workspace.open("frames");
    signal.throwIfAborted();
    const frameFormat = ["webp", "animated-webp"].includes(options.format) ? "webp" : "png";
    pipeline = createFramePipeline(frameWriter, frameFormat, options.fps, signal);
    for (let seconds = 2; seconds > 0; seconds--) {
      signal.throwIfAborted();
      await report("countdown", `${seconds}秒後に連続撮影を開始します。ページを操作できます。`);
      for (let tick = 0; tick < 10 && !signal.aborted; tick++) await wait(100);
    }
    signal.throwIfAborted();
    if (track.readyState === "ended") throw new Error("タブの共有が終了しました。");
    const canvas = new OffscreenCanvas(1, 1);
    let size, context, elementEnded = false;
    function prepareCanvas(width, height) {
      size = fittedSize(width, height, options.maxWidth);
      canvas.width = size.width;
      canvas.height = size.height;
      context = canvas.getContext("2d", { alpha: false });
    }
    if (!measureElement) prepareCanvas(video.videoWidth, video.videoHeight);
    let lastReport = -1, nextAt = 0, progress;
    session.recording = true;
    await report("recording", `連続撮影中：0 / ${options.seconds}秒`);
    const startedAt = new Date().toISOString(), start = performance.now();
    const durationMs = options.seconds * 1000;
    while (!session.stopped && !signal.aborted && !pipeline.done && track.readyState !== "ended") {
      const elapsed = performance.now() - start;
      if (elapsed >= durationMs) break;
      if (elapsed < nextAt) { await wait(Math.min(50, Math.ceil(nextAt - elapsed))); continue; }
      if (video.readyState < 2) { await wait(20); continue; }
      if (pipeline.full) { nextAt = nextFrameAt(elapsed, options.fps); continue; }
      let x = 0, y = 0, width = video.videoWidth, height = video.videoHeight;
      if (measureElement) {
        const region = await measureElement();
        signal.throwIfAborted();
        if (region === null) { elementEnded = true; break; }
        const sampledAt = performance.now() - start;
        if (session.stopped || pipeline.done || track.readyState === "ended" || sampledAt >= durationMs) break;
        if (region.width <= 0 || region.height <= 0) {
          nextAt = nextFrameAt(sampledAt, options.fps);
          continue;
        }
        // Tab capture centers the viewport inside the video when their aspect ratios differ.
        const scale = Math.min(video.videoWidth / region.viewportWidth, video.videoHeight / region.viewportHeight);
        x = (video.videoWidth - region.viewportWidth * scale) / 2 + region.left * scale;
        y = (video.videoHeight - region.viewportHeight * scale) / 2 + region.top * scale;
        width = region.width * scale;
        height = region.height * scale;
      }
      if (!size) prepareCanvas(width, height);
      // Keep all frames the same size when the source or selection resizes.
      const fit = fittedSize(width, height, size.width, size.height);
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, size.width, size.height);
      const elapsedMs = Math.round((performance.now() - start) * 1000) / 1000;
      context.drawImage(video, x, y, width, height, (size.width - fit.width) / 2, (size.height - fit.height) / 2, fit.width, fit.height);
      pipeline.submit(canvas.transferToImageBitmap(), elapsedMs);
      const second = Math.floor(elapsedMs / 1000);
      if (second !== lastReport) {
        lastReport = second;
        const message = `連続撮影中：${second} / ${options.seconds}秒（${pipeline.count}コマ）`;
        progress = report("recording", message).catch(console.error);
      }
      nextAt = nextFrameAt(performance.now() - start, options.fps);
    }
    session.recording = false;
    signal.throwIfAborted();
    const stoppedAt = performance.now() - start;
    const streamEnded = track.readyState === "ended";
    stream.getTracks().forEach((item) => item.stop());
    video.pause();
    video.srcObject = null;
    canvas.width = 0;
    const { samples, limitAt } = await pipeline.finish();
    await pipeline.dispose();
    pipeline = undefined;
    await progress;
    signal.throwIfAborted();
    const durationActualMs = Math.round(limitAt ?? stoppedAt);
    const stopReason = limitAt !== undefined ? "size-limit" : session.stopped ? "user"
      : streamEnded ? "stream-ended" : elementEnded ? "element-ended" : "duration";
    if (!samples.length) {
      throw new Error(measureElement ? "選択した要素の画像を取得できませんでした。要素を画面に表示して再試行してください。"
        : "画像を取得できませんでした。タブを表示して再試行してください。");
    }
    await report("packaging", `${stopReason === "size-limit" ? "連番画像が1GBの上限に達しました。\n" : ""}${samples.length}コマの${SEQUENCE_OUTPUTS[options.format].label}を作成しています…`);
    signal.throwIfAborted();
    const storedFrames = await frameWriter.finish();
    const frames = samples.map(({ name, elapsedMs, offset, length }) => ({
      name, elapsedMs, blob: storedFrames.slice(offset, offset + length, `image/${frameFormat}`)
    }));
    const metadata = { ...size, fps: options.fps, durationActualMs };
    let lastUpdate = performance.now();
    function reportConversion(done, total) {
      if (performance.now() - lastUpdate < 2000) return;
      lastUpdate = performance.now();
      return report("packaging", `${SEQUENCE_OUTPUTS[options.format].label}に変換中：${done} / ${total}コマ`);
    }
    let file;
    if (SEQUENCE_OUTPUTS[options.format].extension === "zip") {
      const output = await workspace.open("result.zip", "application/zip");
      await writeZip(sequenceEntries(frames, options, size, durationActualMs, stopReason, startedAt, page, signal), output.write, signal);
      file = await output.finish();
    } else {
      file = await generateAnimation(options.format, frames, metadata, workspace, reportConversion, signal);
    }
    await workspace.remove("frames");
    signal.throwIfAborted();
    outputUrl = registerOutput(file, workspace);
    return { url: outputUrl, frameCount: frames.length, stopReason };
  } catch (error) {
    if (signal.aborted) return { cancelled: true };
    throw error;
  } finally {
    clearTimeout(readyTimer);
    stream?.getTracks().forEach((track) => track.stop());
    if (video) { video.pause(); video.srcObject = null; video.remove(); }
    await pipeline?.dispose();
    if (workspace && !outputUrl) await workspace.dispose().catch(console.error);
    activeSession = undefined;
  }
}
