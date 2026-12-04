let canvas, context;
let encoding = Promise.resolve();

self.onmessage = ({ data }) => {
  encoding = encoding.then(() => encode(data));
};

async function encode({ id, bitmap, type }) {
  try {
    if (!canvas || canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      context = canvas.getContext("2d", { alpha: false });
    }
    context.drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type, quality: 0.82 });
    self.postMessage({ id, blob });
  } catch (error) {
    self.postMessage({ id, error: error.message || String(error) });
  } finally {
    bitmap.close();
  }
}
