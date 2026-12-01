import { GIFEncoder, applyPalette, quantize } from "./vendor/gifenc/gifenc.js";
import { ArrayBufferTarget, Muxer } from "./vendor/mp4-muxer/mp4-muxer.js";

const MAX_BYTES = 128 * 1024 * 1024;
function checkSize(bytes) {
  if (bytes > MAX_BYTES) throw new Error("変換結果が128 MiBを超えました。撮影時間または最大幅を小さくしてください。");
}

// Boundaries are rounded cumulatively. Independent rounding of 30 GIF
// delays per second would lose a tenth of a second every second.
export function frameTimeline(frames, endMs, unitsPerMs, minimum = 1) {
  let start = 0;
  return frames.map((frame, i) => {
    const end = Math.max(start + minimum, Math.round((frames[i + 1]?.elapsedMs ?? endMs) * unitsPerMs));
    const entry = { start, duration: end - start };
    start = end;
    return entry;
  });
}

function setUint24(bytes, offset, value) {
  bytes[offset] = value;
  bytes[offset + 1] = value >>> 8;
  bytes[offset + 2] = value >>> 16;
}

function riffChunk(tag, parts) {
  const payload = new Blob(parts);
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, payload.size, true);
  return new Blob([tag, length, payload, new Uint8Array(payload.size % 2)]);
}

async function webpFrame(blob, width, height, duration) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const tags = new TextDecoder();
  const parts = [];
  let hasImage = false, alpha = false;
  for (let p = 12; p + 8 <= bytes.length;) {
    const tag = tags.decode(bytes.subarray(p, p + 4));
    const length = view.getUint32(p + 4, true);
    const end = p + 8 + length + length % 2;
    if (end > bytes.length) throw new Error("WebP画像が破損しています。");
    if (["ALPH", "VP8 ", "VP8L"].includes(tag)) {
      parts.push(blob.slice(p, end));
      if (tag !== "ALPH") hasImage = true;
      if (tag === "ALPH" || (tag === "VP8L" && (bytes[p + 12] & 16))) alpha = true;
    }
    p = end;
  }
  if (!hasImage) throw new Error("連番WebPの画像データを読み取れません。");
  const header = new Uint8Array(16);
  setUint24(header, 6, width - 1);
  setUint24(header, 9, height - 1);
  setUint24(header, 12, duration);
  header[15] = 2; // Replace the previous full frame.
  return { chunk: riffChunk("ANMF", [header, ...parts]), alpha };
}

async function mp4Encoder(canvas, fps) {
  if (!globalThis.VideoEncoder) throw new Error("このブラウザではMP4を生成できません。");
  const { width, height } = canvas;
  const level = width * height > 1920 * 1088 ? "33" : "2a";
  const base = { width, height, framerate: fps, latencyMode: "realtime",
    bitrate: Math.max(300_000, Math.min(18_000_000, Math.round(width * height * fps * 0.16))) };
  let config;
  for (const candidate of [
    { ...base, codec: "avc1.4200" + level, avc: { format: "avc" } },
    { ...base, codec: "vp09.00.51.08" }
  ]) {
    if ((await VideoEncoder.isConfigSupported(candidate)).supported) { config = candidate; break; }
  }
  if (!config) throw new Error("この環境ではH.264またはVP9のMP4エンコーダーを利用できません。");
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({ target, video: { codec: config.avc ? "avc" : "vp9", width, height }, fastStart: "in-memory" });
  let error, bytes = 0, lastKey = -Infinity;
  const durations = new Map();
  const encoder = new VideoEncoder({
    output(chunk, meta) {
      try {
        bytes += chunk.byteLength;
        checkSize(bytes);
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        muxer.addVideoChunkRaw(data, chunk.type, chunk.timestamp, durations.get(chunk.timestamp), meta);
        durations.delete(chunk.timestamp);
      } catch (cause) { error = cause; }
    },
    error(cause) { error = cause; }
  });
  try { encoder.configure(config); }
  catch (cause) { if (encoder.state !== "closed") encoder.close(); throw cause; }
  return {
    async add({ start, duration }) {
      if (error) throw error;
      const frame = new VideoFrame(canvas, { timestamp: start, duration });
      const keyFrame = start - lastKey >= 2_000_000;
      if (keyFrame) lastKey = start;
      durations.set(start, duration);
      try { encoder.encode(frame, { keyFrame }); } finally { frame.close(); }
      if (encoder.encodeQueueSize >= 8) await encoder.flush();
    },
    async finish() {
      if (error) throw error;
      await encoder.flush();
      if (error) throw error;
      if (durations.size) throw new Error("一部のコマをMP4に変換できませんでした。");
      muxer.finalize();
      return new Blob([target.buffer], { type: "video/mp4" });
    },
    close() { if (encoder.state !== "closed") encoder.close(); }
  };
}

export async function generateAnimation(format, frames, { width, height, fps, durationActualMs }, progress, signal) {
  if (!frames.length || !["gif", "animated-webp", "mp4"].includes(format)) throw new Error("変換形式または連番画像が無効です。");
  const canvas = document.createElement("canvas");
  const isMp4 = format === "mp4", isGif = format === "gif";
  canvas.width = width + (isMp4 ? width % 2 : 0);
  canvas.height = height + (isMp4 ? height % 2 : 0);
  const context = canvas.getContext("2d", { alpha: false, willReadFrequently: isGif });
  const timeline = frameTimeline(frames, durationActualMs, isMp4 ? 1000 : isGif ? 0.1 : 1, isGif ? 2 : 1);
  const gif = isGif ? GIFEncoder() : null;
  const mp4 = isMp4 ? await mp4Encoder(canvas, fps) : null;
  const chunks = [];
  let hasAlpha = false, bytes = 0;
  try {
    for (let i = 0; i < frames.length; i++) {
      signal?.throwIfAborted();
      const { blob } = frames[i];
      const image = await createImageBitmap(blob);
      try {
        signal?.throwIfAborted();
        if (image.width !== width || image.height !== height) throw new Error("連番画像の寸法が一致しません。");
        if (mp4 || gif || blob.type !== "image/webp") context.drawImage(image, 0, 0);
      } finally { image.close(); }
      if (mp4) await mp4.add(timeline[i]);
      else if (gif) {
        const { data } = context.getImageData(0, 0, width, height);
        const palette = quantize(data, 256);
        gif.writeFrame(applyPalette(data, palette), width, height, { palette, delay: timeline[i].duration * 10, repeat: 0 });
        checkSize(gif.bytesView().length);
      } else {
        const webp = blob.type === "image/webp" ? blob : await new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.82));
        if (webp?.type !== "image/webp") throw new Error("WebP画像に変換できませんでした。");
        const frame = await webpFrame(webp, width, height, timeline[i].duration);
        hasAlpha ||= frame.alpha;
        chunks.push(frame.chunk);
        bytes += frame.chunk.size;
        checkSize(bytes);
      }
      if (progress) await progress(i + 1, frames.length);
    }
    signal?.throwIfAborted();
    if (mp4) return await mp4.finish();
    if (gif) { gif.finish(); return new Blob([gif.bytesView()], { type: "image/gif" }); }
    const vp8x = new Uint8Array(10);
    vp8x[0] = hasAlpha ? 0x12 : 0x02;
    setUint24(vp8x, 4, width - 1);
    setUint24(vp8x, 7, height - 1);
    const riff = riffChunk("RIFF", ["WEBP", riffChunk("VP8X", [vp8x]), riffChunk("ANIM", [new Uint8Array(6)]), ...chunks]);
    return new Blob([riff], { type: "image/webp" });
  } finally { mp4?.close(); }
}
