import { SEQUENCE_FRAME_LIMIT } from "./sequence.js";

// PageShot writes STORE archives with a 22-byte end record and no comment.
// Only read the directory into memory. Frame blobs refer to slices of the file.
export async function readSequenceZip(file) {
  const invalid = () => new Error("PageShotのコマ送りZIPを読み取れません。撮影時に保存したZIPを選んでください。");
  if (file.size < 22) throw invalid();
  const end = new DataView(await file.slice(-22).arrayBuffer());
  const offset = end.getUint32(16, true), length = end.getUint32(12, true);
  if (end.getUint32(0, true) !== 0x06054b50 || offset + length !== file.size - 22 || length > 16 * 1024 * 1024) throw invalid();
  const directory = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  const view = new DataView(directory.buffer), entries = new Map(), decoder = new TextDecoder();
  for (let p = 0; p < length;) {
    if (p + 46 > length || view.getUint32(p, true) !== 0x02014b50 || view.getUint16(p + 10, true) !== 0) throw invalid();
    const nameLength = view.getUint16(p + 28, true);
    const next = p + 46 + nameLength + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
    if (next > length) throw invalid();
    const name = decoder.decode(directory.subarray(p + 46, p + 46 + nameLength));
    // PageShot's local headers have identical names and no extra fields.
    const start = view.getUint32(p + 42, true) + 30 + nameLength;
    const size = view.getUint32(p + 20, true);
    if (start + size > offset || entries.has(name)) throw invalid();
    entries.set(name, file.slice(start, start + size, name.endsWith(".webp") ? "image/webp" : "image/png"));
    p = next;
  }
  const manifest = entries.get("manifest.json");
  if (!manifest || manifest.size > 8 * 1024 * 1024) throw invalid();
  const meta = JSON.parse(await manifest.text());
  if (meta.app !== "Korochin PageShot" || meta.schemaVersion !== 1 ||
      ![meta.width, meta.height].every(n => Number.isInteger(n) && n > 0 && n <= 1920) ||
      ![2, 5, 10, 30].includes(meta.fps) || !Number.isFinite(meta.durationActualMs) || meta.durationActualMs < 0 ||
      !Array.isArray(meta.frames) || !meta.frames.length || meta.frames.length !== meta.frameCount) throw invalid();
  let previous = -1, bytes = 0;
  const frames = meta.frames.map(({ file: name, elapsedMs }) => {
    const blob = entries.get(name);
    if (!blob || !/^frames\/frame-\d+-\d+ms\.(webp|png)$/.test(name) ||
        !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs < previous || elapsedMs > meta.durationActualMs + 1) throw invalid();
    previous = elapsedMs;
    bytes += blob.size;
    if (bytes > SEQUENCE_FRAME_LIMIT) throw invalid();
    return { blob, elapsedMs };
  });
  return { frames, meta };
}
