import { frameName, SEQUENCE_FRAME_LIMIT } from "./sequence.js";

const QUEUE_LIMIT = 4;

export function createFramePipeline(writer, format, fps, signal) {
  const type = `image/${format}`;
  const workers = [];
  const samples = [];
  let pending = 0, nextId = 0, totalBytes = 0, limitAt, failure;
  let writes = Promise.resolve();

  function stopWorkers() {
    for (const { worker, jobs } of workers.splice(0)) {
      worker.terminate();
      for (const resolve of jobs.values()) resolve({});
      jobs.clear();
    }
  }

  function fail(error) {
    failure ??= error;
    stopWorkers();
  }

  try {
    for (let index = 0; index < 2; index++) {
      const worker = new Worker(new URL("./sequence-encoder-worker.js", import.meta.url), { type: "module" });
      const jobs = new Map();
      worker.onmessage = ({ data }) => {
        const resolve = jobs.get(data.id);
        jobs.delete(data.id);
        resolve?.(data);
      };
      worker.onerror = (event) => fail(new Error(event.message || "画像の圧縮を開始できませんでした。"));
      worker.onmessageerror = () => fail(new Error("圧縮した画像を受け取れませんでした。"));
      workers.push({ worker, jobs });
    }
  } catch (error) {
    stopWorkers();
    throw error;
  }
  signal.addEventListener("abort", stopWorkers, { once: true });

  function submit(bitmap, elapsedMs) {
    const id = nextId++;
    const { worker, jobs } = workers[0].jobs.size <= workers[1].jobs.size ? workers[0] : workers[1];
    const encoded = new Promise((resolve) => {
      jobs.set(id, resolve);
      try {
        worker.postMessage({ id, bitmap, type }, [bitmap]);
      } catch (error) {
        bitmap.close();
        jobs.delete(id);
        resolve({ error: error.message || String(error) });
      }
    });

    pending++;
    // Compression can finish out of order. Write each frame in capture order,
    // with at most QUEUE_LIMIT frames waiting on compression or disk.
    writes = writes.then(async () => {
      if (signal.aborted || failure || limitAt !== undefined) return;
      const { blob, error } = await encoded;
      if (signal.aborted || failure) return;
      if (blob?.type !== type) throw new Error(error || `${format.toUpperCase()}に変換できませんでした。`);
      if (totalBytes + blob.size > SEQUENCE_FRAME_LIMIT) {
        limitAt = elapsedMs;
        stopWorkers();
        return;
      }
      await writer.write(blob);
      samples.push({ name: frameName(samples.length, elapsedMs, format), elapsedMs, offset: totalBytes, length: blob.size });
      totalBytes += blob.size;
      if (totalBytes === SEQUENCE_FRAME_LIMIT) {
        limitAt = elapsedMs + 1000 / fps;
        stopWorkers();
      }
    }).catch(fail).finally(() => { pending--; });
  }

  return {
    get full() { return pending >= QUEUE_LIMIT; },
    get done() { return failure !== undefined || limitAt !== undefined; },
    get count() { return nextId; },
    submit,
    async finish() {
      await writes;
      if (failure) throw failure;
      return { samples, limitAt };
    },
    async dispose() {
      signal.removeEventListener("abort", stopWorkers);
      stopWorkers();
      await writes;
    }
  };
}
