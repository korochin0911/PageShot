import test from "node:test";
import assert from "node:assert/strict";
import { createCaptureService } from "../capture.js";

function fixture({ selected = true, failTile = 0 } = {}) {
  const clips = [], statuses = [], copies = [], downloads = [];
  const original = {
    width: 135, height: 95, clientWidth: 100, clientHeight: 60,
    pageX: 10, pageY: 20, left: 12, top: 16, scrollLeft: 7, scrollTop: 9
  };
  let restored, detached = false;
  let current = original;
  const api = {
    tabs: { getZoom: async () => 1.25 },
    debugger: {
      attach: async () => {},
      detach: async () => { detached = true; },
      sendCommand: async (_, method, { clip }) => {
        assert.equal(method, "Page.captureScreenshot");
        clips.push(clip);
        if (clips.length === failTile) throw new Error("capture failed");
        return { data: String(clips.length) };
      }
    },
    scripting: { executeScript: async ({ target, func, args }) => {
      if (func.name === "selectScroller") return [{ result: selected, documentId: "original-document" }];
      assert.deepEqual(target, { tabId: 5, documentIds: ["original-document"] });
      if (func.name === "releaseScroller") {
        restored = args[0];
        return [{}];
      }
      const position = args[0];
      if (position) current = { ...original, x: Math.min(position.x, 35), y: Math.min(position.y, 35) };
      return [{ result: current }];
    } },
    downloads: { download: async options => { downloads.push(options); return 1; } }
  };
  const capture = createCaptureService(api, async status => statuses.push(status), Date.now,
    async png => copies.push(png), {
      stitch: async (tiles, size) => {
        assert.deepEqual(size, { width: 135, height: 95 });
        assert.deepEqual(tiles.map(t => [t.x, t.y, t.width, t.height]), [
          [0, 0, 100, 60], [100, 0, 35, 60], [0, 60, 100, 35], [100, 60, 35, 35]
        ]);
        return "data:image/png;base64,STITCHED";
      }
    });
  return {
    run: destination => capture("element", { id: 5, windowId: 1 }, destination),
    clips, statuses, copies, downloads, original, get restored() { return restored; }, get detached() { return detached; }
  };
}

for (const destination of ["download", "clipboard"]) {
  test("captures a clamped final row and column at 125% zoom for " + destination, async () => {
    const f = fixture();
    assert.equal((await f.run(destination)).ok, true);
    assert.deepEqual(f.clips.at(-1), { x: (22 + 65) * 1.25, y: (36 + 25) * 1.25, width: 43.75, height: 43.75, scale: 0.8 });
    assert.deepEqual(f.restored, f.original);
    assert.equal(f.detached, true);
    if (destination === "download") assert.match(f.downloads[0].filename, /screenshot-element-.*\.png$/);
    else assert.deepEqual(f.copies, ["data:image/png;base64,STITCHED"]);
  });
}

test("cancelling selection produces no output and releases the debugger", async () => {
  const f = fixture({ selected: false });
  assert.deepEqual(await f.run("download"), { ok: true, cancelled: true });
  assert.equal(f.statuses.at(-1).state, "cancelled");
  assert.equal(f.clips.length, 0);
  assert.equal(f.downloads.length, 0);
  assert.equal(f.detached, true);
});

test("a failed tile restores the original pane position and discards partial output", async () => {
  const f = fixture({ failTile: 2 });
  assert.equal((await f.run("clipboard")).ok, false);
  assert.deepEqual(f.restored, f.original);
  assert.equal(f.detached, true);
  assert.equal(f.copies.length, 0);
});
