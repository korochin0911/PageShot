// Runs in the extension's isolated world. Keep the DOM reference here so a
// rerender or navigation cannot silently redirect later tiles to another pane.
function selectScroller() {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;cursor:crosshair!important";
    const shadow = overlay.attachShadow({ mode: "closed" });
    const outline = document.createElement("div");
    outline.style.cssText = "position:fixed;pointer-events:none;box-shadow:inset 0 0 0 3px #0078d4;background:#0078d415";
    const hint = document.createElement("div");
    hint.style.cssText = "position:fixed;top:8px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:6px;background:#17221d;color:white;font:14px sans-serif;pointer-events:none";
    hint.textContent = "スクロール枠をクリックして撮影（Escでキャンセル）";
    shadow.append(outline, hint);
    document.documentElement.append(overlay);

    function scrollerAt(x, y) {
      overlay.style.setProperty("pointer-events", "none", "important");
      let hit = document.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit || inner.getRootNode() !== hit.shadowRoot) break;
        hit = inner;
      }
      overlay.style.removeProperty("pointer-events");
      for (let el = hit; el && el !== document.scrollingElement; el = el.parentElement || el.getRootNode().host) {
        if (!(el instanceof HTMLElement)) continue;
        const style = getComputedStyle(el);
        if ((el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(style.overflowY)) ||
            (el.scrollWidth > el.clientWidth && /^(auto|scroll|overlay)$/.test(style.overflowX))) return el;
      }
    }
    function finish(el) {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pagehide", cancel);
      overlay.remove();
      if (el) globalThis.pageShotScrollTarget = el;
      resolve(Boolean(el));
    }
    function cancel() { finish(null); }
    function onKey(event) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    }
    overlay.addEventListener("pointermove", event => {
      const rect = scrollerAt(event.clientX, event.clientY)?.getBoundingClientRect();
      outline.hidden = !rect;
      if (rect) Object.assign(outline.style, {
        left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px"
      });
    });
    overlay.addEventListener("pointerdown", event => event.preventDefault());
    overlay.addEventListener("click", event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const el = scrollerAt(event.clientX, event.clientY);
      if (el) finish(el);
      else hint.textContent = "スクロールできる枠の内側をクリックしてください（Escでキャンセル）";
    });
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pagehide", cancel, { once: true });
    const timer = setTimeout(cancel, 60_000);
  });
}

// Coordinates and offsets are in CSS pixels. Keep the original position before
// scrolling, including negative scrollLeft values on right-to-left pages.
async function measureScroller(position) {
  const el = globalThis.pageShotScrollTarget;
  if (!el?.isConnected) return { error: "撮影対象のスクロール枠が見つかりません。" };
  const rtl = getComputedStyle(el).direction === "rtl";
  const maxX = el.scrollWidth - el.clientWidth;
  if (position) {
    el.scrollTo({ left: rtl ? position.x - maxX : position.x, top: position.y, behavior: "instant" });
    // Background tabs can suspend animation frames. Fail promptly if the tab
    // is hidden instead of holding the capture lock until it is shown again.
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (document.hidden) return { error: "撮影対象のタブを表示して再試行してください。" };
  const rect = el.getBoundingClientRect();
  const left = rect.left + el.clientLeft;
  const top = rect.top + el.clientTop;
  const bounds = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (let p = el.parentElement || el.getRootNode().host; p; p = p.parentElement || p.getRootNode().host) {
    const style = getComputedStyle(p);
    const box = p.getBoundingClientRect();
    if (p === document.documentElement) continue;
    if (style.overflowX !== "visible") {
      bounds.left = Math.max(bounds.left, box.left + p.clientLeft);
      bounds.right = Math.min(bounds.right, box.left + p.clientLeft + p.clientWidth);
    }
    if (style.overflowY !== "visible") {
      bounds.top = Math.max(bounds.top, box.top + p.clientTop);
      bounds.bottom = Math.min(bounds.bottom, box.top + p.clientTop + p.clientHeight);
    }
  }
  if (left < bounds.left - 1 || top < bounds.top - 1 ||
      left + el.clientWidth > bounds.right + 1 || top + el.clientHeight > bounds.bottom + 1 ||
      Math.abs(rect.width - el.offsetWidth) > 1 || Math.abs(rect.height - el.offsetHeight) > 1) {
    return { error: "スクロール枠の表示部分全体が画面内に収まるようにして再試行してください。" };
  }
  return {
    left, top, x: rtl ? maxX + el.scrollLeft : el.scrollLeft, y: el.scrollTop,
    scrollLeft: el.scrollLeft, scrollTop: el.scrollTop,
    width: el.scrollWidth, height: el.scrollHeight, clientWidth: el.clientWidth, clientHeight: el.clientHeight,
    pageX: window.scrollX, pageY: window.scrollY
  };
}

function releaseScroller(original) {
  const el = globalThis.pageShotScrollTarget;
  delete globalThis.pageShotScrollTarget;
  if (original && el?.isConnected) {
    el.scrollTo({ left: original.scrollLeft, top: original.scrollTop, behavior: "instant" });
  }
}

async function captureScrollerTile(api, target, measure, size, x, y, rowHeight) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const view = await measure({ x, y });
    if (view.width !== size.width || view.height !== size.height) return null;
    const width = Math.min(view.clientWidth, size.width - x);
    const height = Math.min(view.clientHeight, rowHeight);
    if (width <= 0 || height <= 0 || x < view.x - 1 || y < view.y - 1 ||
        x + width > view.x + view.clientWidth + 1 || y + height > view.y + view.clientHeight + 1) {
      continue;
    }
    // The panel is already visible. Extending the capture surface can cause
    // a responsive dashboard to resize its panel during the screenshot.
    const zoom = await api.tabs.getZoom(target.tabId);
    const { data } = await api.debugger.sendCommand(target, "Page.captureScreenshot", {
      format: "png", fromSurface: true, captureBeyondViewport: false,
      clip: {
        x: (view.pageX + view.left + x - view.x) * zoom, y: (view.pageY + view.top + y - view.y) * zoom,
        width: width * zoom, height: height * zoom, scale: 1 / zoom
      }
    });
    if (!data) throw new Error("スクロール枠の画像を取得できませんでした。");
    const after = await measure(null);
    if (after.width !== size.width || after.height !== size.height) return null;
    if (["x", "y", "left", "top", "pageX", "pageY", "clientWidth", "clientHeight"]
      .some(key => Math.abs(after[key] - view[key]) > 1)) continue;
    return {
      x, y, width, height, sourceX: 0, sourceY: 0, viewportWidth: width, viewportHeight: height,
      dataUrl: "data:image/png;base64," + data
    };
  }
  throw new Error("スクロール枠の位置が安定せず撮影できませんでした。画面の読み込みやアニメーションが終わってから再試行してください。");
}

async function captureScrollerTiles(api, target, measure, size) {
  const tiles = [];
  for (let y = 0; y < size.height;) {
    let rowHeight = size.height - y;
    for (let x = 0; x < size.width;) {
      const tile = await captureScrollerTile(api, target, measure, size, x, y, rowHeight);
      if (!tile) return null;
      tiles.push(tile);
      x += tile.width;
      rowHeight = tile.height;
    }
    y += rowHeight;
  }
  return tiles;
}

export async function captureScrollElement(api, tabId, imageProcessor) {
  const target = { tabId };
  await api.debugger.attach(target, "1.3");
  let documentId, original;
  const measure = async position => {
    const [injection] = await api.scripting.executeScript({
      target: { tabId, documentIds: [documentId] }, func: measureScroller, args: [position]
    });
    if (!injection?.result || injection.result.error) {
      throw new Error(injection?.result?.error || "スクロール枠の位置を取得できませんでした。");
    }
    return injection.result;
  };
  try {
    const [selection] = await api.scripting.executeScript({ target, func: selectScroller });
    if (selection?.result === false) return null;
    if (!selection?.result || !selection.documentId) throw new Error("スクロール枠を選択できませんでした。");
    documentId = selection.documentId;
    original = await measure(null);
    let size = original;
    for (let pass = 0; pass < 2; pass++) {
      if (pass > 0) size = await measure({ x: 0, y: 0 });
      if (size.clientWidth <= 0 || size.clientHeight <= 0) throw new Error("スクロール枠の表示サイズを取得できませんでした。");
      const tiles = await captureScrollerTiles(api, target, measure, size);
      if (tiles) return await imageProcessor.stitch(tiles, { width: size.width, height: size.height });
    }
    throw new Error("スクロール枠の内容の大きさが変化し続けています。読み込みが終わってから再試行してください。");
  } finally {
    try {
      if (documentId) {
        await api.scripting.executeScript({
          target: { tabId, documentIds: [documentId] }, func: releaseScroller, args: [original ?? null]
        }).catch(error => {
          // Navigation destroys both the isolated world and its scroll target.
          if (!/No document with id|No tab with id|No frame with id/i.test(String(error))) throw error;
        });
      }
    } finally {
      await api.debugger.detach(target).catch(error => {
        if (!/not attached|No tab with given id|No target with given id/i.test(String(error))) throw error;
      });
    }
  }
}
