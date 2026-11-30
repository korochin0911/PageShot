import test from "node:test";
import assert from "node:assert/strict";
import { createCaptureService } from "../capture.js";

function fixture({ selected = true, inFrame = false, failTile = 0, afterShot = () => ({}), verifyStitch } = {}) {
  const clips = [], statuses = [], copies = [], downloads = [];
  const original = {
    width: 135, height: 95, clientWidth: 100, clientHeight: 60,
    pageX: 10, pageY: 20, left: 12, top: 16, scrollLeft: 7, scrollTop: 9
  };
  let restored, detached = false, frameListener;
  let current = original;
  const api = {
    tabs: { getZoom: async () => 1.25 },
    debugger: {
      onEvent: {
        addListener: listener => { frameListener = listener; },
        removeListener: listener => { assert.equal(listener, frameListener); frameListener = null; }
      },
      attach: async () => {},
      detach: async () => { detached = true; },
      sendCommand: async (session, method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "original-document" } } };
        if (method === "DOM.describeNode") return { node: { frameId: "child" } };
        if (method === "Runtime.releaseObject") return {};
        if (method === "Target.setAutoAttach") {
          frameListener(session, "Target.attachedToTarget", { sessionId: "s1", targetInfo: { targetId: "child" } });
          return {};
        }
        if (method === "Page.createIsolatedWorld") {
          assert.equal(params.frameId, session.sessionId ? "child" : "original-document");
          return { executionContextId: 42 };
        }
        if (method === "Runtime.callFunctionOn") {
          assert.equal(params.executionContextId, 42);
          const name = params.functionDeclaration.match(/function (\w+)\(/)[1];
          if (name === "selectScroller") return { result: { value: inFrame && !session.sessionId ? "frame" : selected } };
          if (name === "selectedFrame") return { result: { objectId: "frame-owner" } };
          if (name === "frameBounds") return { result: { value: {
            left: 30, top: 50, pageX: 0, pageY: 100, bounds: { left: 0, top: 0, right: 800, bottom: 600 }
          } } };
          const position = params.arguments[0].value;
          if (name === "releaseScroller") {
            if (position) restored = position;
            return { result: {} };
          }
          assert.equal(name, "measureScroller");
          if (position) current = {
            ...current, x: Math.min(position.x, current.width - current.clientWidth),
            y: Math.min(position.y, current.height - current.clientHeight)
          };
          return { result: { value: { ...current } } };
        }
        const { clip, captureBeyondViewport } = params;
        assert.equal(method, "Page.captureScreenshot");
        assert.equal(captureBeyondViewport, false);
        clips.push(clip);
        if (clips.length === failTile) throw new Error("capture failed");
        current = { ...current, ...afterShot(clips.length, current) };
        return { data: String(clips.length) };
      }
    },
    downloads: { download: async options => { downloads.push(options); return 1; } }
  };
  const capture = createCaptureService(api, async status => statuses.push(status), Date.now,
    async png => copies.push(png), {
      stitch: async (tiles, size) => {
        if (verifyStitch) {
          verifyStitch(tiles, size);
          return "data:image/png;base64,STITCHED";
        }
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

test("a panel inside another site's frame is scrolled in the child and cropped on the parent page", async () => {
  const f = fixture({ inFrame: true });
  assert.equal((await f.run("download")).ok, true);
  assert.deepEqual(f.clips[0], { x: (30 + 12) * 1.25, y: (100 + 50 + 16) * 1.25,
    width: 125, height: 75, scale: 0.8 });
  assert.equal(f.restored.scrollLeft, f.original.scrollLeft);
  assert.equal(f.restored.scrollTop, f.original.scrollTop);
  assert.equal(f.detached, true);
});

test("a failed tile restores the original pane position and discards partial output", async () => {
  const f = fixture({ failTile: 2 });
  assert.equal((await f.run("clipboard")).ok, false);
  assert.deepEqual(f.restored, f.original);
  assert.equal(f.detached, true);
  assert.equal(f.copies.length, 0);
});

test("a transient panel shift discards the stale tile and uses its new origin", async () => {
  const f = fixture({
    afterShot: shot => shot === 2 ? { top: 28 } : {},
    verifyStitch: tiles => assert.deepEqual(tiles.map(t => t.dataUrl.split(",")[1]), ["1", "3", "4", "5"])
  });
  assert.equal((await f.run("download")).ok, true);
  assert.equal(f.clips[2].y - f.clips[1].y, 12 * 1.25);
  assert.deepEqual(f.restored, f.original);
});

test("a change in content height restarts the entire image with the new dimensions", async () => {
  const f = fixture({
    afterShot: shot => shot === 2 ? { height: 109, clientHeight: 50 } : {},
    verifyStitch: (tiles, size) => {
      assert.deepEqual(size, { width: 135, height: 109 });
      assert.deepEqual(tiles.map(t => [t.y, t.height]), [
        [0, 50], [0, 50], [50, 50], [50, 50], [100, 9], [100, 9]
      ]);
      assert.equal(tiles[0].dataUrl, "data:image/png;base64,3");
    }
  });
  assert.equal((await f.run("download")).ok, true);
  assert.deepEqual(f.restored, f.original);
});

test("a continuously moving panel stops after bounded retries without saving a partial PNG", async () => {
  const f = fixture({ afterShot: (_, current) => ({ left: current.left + 4 }) });
  const result = await f.run("download");
  assert.match(result.error, /スクロール枠の位置が安定せず/);
  assert.doesNotMatch(result.error, /開発者ツール/);
  assert.equal(f.clips.length, 3);
  assert.equal(f.downloads.length, 0);
  assert.deepEqual(f.restored, f.original);
  assert.equal(f.detached, true);
});

test("when the visible pane shrinks mid-row the next row starts at the shortest captured tile", async () => {
  const f = fixture({
    afterShot: shot => shot === 2 ? { clientHeight: 40 } : {},
    verifyStitch: (tiles, size) => {
      assert.deepEqual(size, { width: 135, height: 95 });
      assert.deepEqual(tiles.map(t => [t.x, t.y, t.height]), [
        [0, 0, 60], [100, 0, 40], [0, 40, 40], [100, 40, 40], [0, 80, 15], [100, 80, 15]
      ]);
    }
  });
  assert.equal((await f.run("download")).ok, true);
});
