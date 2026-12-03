// Runs in the extension's isolated world. Keep the DOM reference here so a
// rerender or navigation cannot silently redirect later tiles to another pane.
export function selectScroller(mode = "scroll") {
  return new Promise((resolve) => {
    const sequence = mode === "sequence";
    const instruction = sequence
      ? "要素をクリックして連続撮影（↑↓で選択範囲を変更、Escでキャンセル）"
      : "スクロール枠をクリックして撮影（Escでキャンセル）";
    const overlay = document.createElement("div");
    overlay.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;cursor:crosshair!important";
    const shadow = overlay.attachShadow({ mode: "closed" });
    const outline = document.createElement("div");
    outline.style.cssText = "position:fixed;pointer-events:none;box-shadow:inset 0 0 0 3px #0078d4;background:#0078d415";
    const hint = document.createElement("div");
    hint.style.cssText = "position:fixed;top:8px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:6px;background:#17221d;color:white;font:14px sans-serif;pointer-events:none";
    hint.textContent = instruction;
    shadow.append(outline, hint);
    document.documentElement.append(overlay);

    const parent = el => el.assignedSlot || el.parentElement || el.getRootNode().host;
    let hovered, choices = [], choice = 0;
    function targetAt(x, y) {
      // A decorative layer or a custom scrollbar can be a sibling of the
      // scrollport. Keep the picker interactive while testing the layers below.
      for (let hit of document.elementsFromPoint(x, y)) {
        if (hit === overlay) continue;
        while (hit.shadowRoot) {
          const inner = hit.shadowRoot.elementsFromPoint(x, y).find(el => el.getRootNode() === hit.shadowRoot);
          if (!inner) break;
          hit = inner;
        }
        for (let el = hit; el; el = parent(el)) {
          if (sequence) {
            if (el instanceof HTMLElement && el.getClientRects().length) return el;
            continue;
          }
          if (el === document.scrollingElement) break;
          if (el instanceof HTMLIFrameElement) return el;
          if (!(el instanceof HTMLElement)) continue;
          const style = getComputedStyle(el);
          if ((el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(style.overflowY)) ||
              (el.scrollWidth > el.clientWidth && /^(auto|scroll|overlay)$/.test(style.overflowX))) return el;
        }
      }
      const root = document.scrollingElement;
      if (!sequence && root && (root.scrollHeight > root.clientHeight || root.scrollWidth > root.clientWidth)) return root;
    }
    function pointedTarget(event) {
      const el = targetAt(event.clientX, event.clientY);
      if (!sequence) return el;
      if (el !== hovered) {
        hovered = el;
        choices = [];
        choice = 0;
        for (let node = el; node; node = parent(node)) {
          if (node instanceof HTMLElement && node.getClientRects().length) choices.push(node);
        }
      }
      return choices[choice];
    }
    function finish(el) {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pagehide", cancel);
      overlay.remove();
      if (el) {
        if (sequence) globalThis.pageShotSequenceTarget = el;
        else globalThis.pageShotScrollTarget = el;
      }
      const enterFrame = !sequence && el instanceof HTMLIFrameElement;
      if (enterFrame) el.focus({ preventScroll: true });
      resolve(enterFrame ? "frame" : Boolean(el));
    }
    function cancel() { finish(null); }
    function onKey(event) {
      const changeChoice = sequence && choices.length && ["ArrowUp", "ArrowDown"].includes(event.key);
      if (event.key !== "Escape" && !changeChoice) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") cancel();
      else {
        choice = Math.max(0, Math.min(choices.length - 1, choice + (event.key === "ArrowUp" ? 1 : -1)));
        showTarget(choices[choice]);
      }
    }
    function showTarget(el) {
      const rect = !sequence && el === document.scrollingElement && el
        ? { left: 0, top: 0, width: el.clientWidth, height: el.clientHeight }
        : el?.getBoundingClientRect();
      hint.textContent = !sequence && el instanceof HTMLIFrameElement
        ? "埋め込み画面です。クリックして内側のスクロール枠を選択（Escでキャンセル）" : instruction;
      outline.hidden = !rect;
      if (rect) Object.assign(outline.style, {
        left: rect.left + "px", top: rect.top + "px", width: rect.width + "px", height: rect.height + "px"
      });
    }
    overlay.addEventListener("pointermove", event => showTarget(pointedTarget(event)));
    overlay.addEventListener("pointerdown", event => event.preventDefault());
    overlay.addEventListener("click", event => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const el = pointedTarget(event);
      if (el) finish(el);
      else hint.textContent = sequence ? instruction : "スクロールできる枠の内側をクリックしてください（Escでキャンセル）";
    });
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pagehide", cancel, { once: true });
    const timer = setTimeout(cancel, 60_000);
  });
}

// Runs in the same isolated document as the picker. Return viewport-relative CSS pixels.
export function measureSequenceElement() {
  const el = globalThis.pageShotSequenceTarget;
  if (!el?.isConnected || el.ownerDocument !== document) return null;
  if (document.hidden || getComputedStyle(el).visibility !== "visible") return { width: 0, height: 0 };
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
  const viewportWidth = viewport && viewport.scale !== 1 ? viewport.width : innerWidth;
  const viewportHeight = viewport && viewport.scale !== 1 ? viewport.height : innerHeight;
  const rect = el.getBoundingClientRect();
  let left = Math.max(x, rect.left), top = Math.max(y, rect.top);
  let right = Math.min(x + (viewport?.width ?? viewportWidth), rect.right);
  let bottom = Math.min(y + (viewport?.height ?? viewportHeight), rect.bottom);
  const parent = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
  for (let node = parent(el); node && node !== document.documentElement; node = parent(node)) {
    const { overflowX, overflowY, display } = getComputedStyle(node);
    if (display === "contents" || display === "inline" || (overflowX === "visible" && overflowY === "visible")) continue;
    const box = node.getBoundingClientRect();
    const scaleX = node.offsetWidth ? box.width / node.offsetWidth : 1;
    const scaleY = node.offsetHeight ? box.height / node.offsetHeight : 1;
    if (overflowX !== "visible") {
      const edge = box.left + node.clientLeft * scaleX;
      left = Math.max(left, edge);
      right = Math.min(right, edge + node.clientWidth * scaleX);
    }
    if (overflowY !== "visible") {
      const edge = box.top + node.clientTop * scaleY;
      top = Math.max(top, edge);
      bottom = Math.min(bottom, edge + node.clientHeight * scaleY);
    }
  }
  return {
    left: left - x, top: top - y, width: Math.max(0, right - left), height: Math.max(0, bottom - top),
    viewportWidth, viewportHeight
  };
}

export function releaseSequenceElement() {
  delete globalThis.pageShotSequenceTarget;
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
  const root = el === document.scrollingElement;
  const left = root ? 0 : rect.left + el.clientLeft;
  const top = root ? 0 : rect.top + el.clientTop;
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
      (!root && (Math.abs(rect.width - el.offsetWidth) > 1 || Math.abs(rect.height - el.offsetHeight) > 1))) {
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

// Each document keeps its own selection. The parent supplies the frame's
// current content origin even when the child's document lives in another process.
function frameBounds() {
  const frame = globalThis.pageShotScrollTarget;
  if (!(frame instanceof HTMLIFrameElement) || !frame.isConnected) throw new Error("選択した埋め込み画面が閉じられました。");
  const rect = frame.getBoundingClientRect();
  if (Math.abs(rect.width - frame.offsetWidth) > 1 || Math.abs(rect.height - frame.offsetHeight) > 1) {
    throw new Error("拡大・縮小された埋め込み画面の撮影には対応していません。");
  }
  const style = getComputedStyle(frame);
  const left = rect.left + frame.clientLeft + parseFloat(style.paddingLeft);
  const top = rect.top + frame.clientTop + parseFloat(style.paddingTop);
  const bounds = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  for (let el = frame.parentElement || frame.getRootNode().host; el; el = el.parentElement || el.getRootNode().host) {
    if (el === document.documentElement) break;
    const box = el.getBoundingClientRect(), css = getComputedStyle(el);
    if (css.overflowX !== "visible") {
      bounds.left = Math.max(bounds.left, box.left + el.clientLeft);
      bounds.right = Math.min(bounds.right, box.left + el.clientLeft + el.clientWidth);
    }
    if (css.overflowY !== "visible") {
      bounds.top = Math.max(bounds.top, box.top + el.clientTop);
      bounds.bottom = Math.min(bounds.bottom, box.top + el.clientTop + el.clientHeight);
    }
  }
  return { left, top, bounds, pageX: scrollX, pageY: scrollY };
}

async function pickerWorld(api, session, frameId) {
  const send = (method, params) => api.debugger.sendCommand(session, method, params);
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId, worldName: "PageShot scroll picker" });
  async function call(func, args = [], returnByValue = true) {
    const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
      executionContextId, functionDeclaration: func.toString(), arguments: args.map(value => ({ value })),
      returnByValue, awaitPromise: true
    });
    if (exceptionDetails) throw new Error(result?.description || "撮影対象の画面が変更されました。再試行してください。");
    return returnByValue ? result.value : result.objectId;
  }
  async function child() {
    const objectId = await call(function selectedFrame() { return globalThis.pageShotScrollTarget; }, [], false);
    let node;
    try { ({ node } = await send("DOM.describeNode", { objectId })); }
    finally { await send("Runtime.releaseObject", { objectId }); }
    if (!node.frameId) throw new Error("埋め込み画面を取得できませんでした。読み込み後に再試行してください。");
    if (node.contentDocument) return pickerWorld(api, session, node.frameId);
    // Out-of-process iframes have their own debugger session (Chrome 125+).
    let onEvent, timer;
    const attached = new Promise(resolve => {
      onEvent = (source, method, params) => {
        if (source.tabId === session.tabId && source.sessionId === session.sessionId &&
            method === "Target.attachedToTarget" && params.targetInfo.targetId === node.frameId) resolve(params.sessionId);
      };
      api.debugger.onEvent.addListener(onEvent);
      timer = setTimeout(() => resolve(null), 3000);
    });
    let sessionId;
    try {
      await send("Target.setAutoAttach", {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }]
      });
      sessionId = await attached;
    } finally {
      clearTimeout(timer);
      api.debugger.onEvent.removeListener(onEvent);
    }
    if (!sessionId) throw new Error("埋め込み画面に接続できませんでした。Chrome / Edge 125以降で再試行してください。");
    return pickerWorld(api, { tabId: session.tabId, sessionId }, node.frameId);
  }
  return { call, child };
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
  const parents = [];
  let world, original;
  const measure = async position => {
    const view = await world.call(measureScroller, [position]);
    if (!view || view.error) throw new Error(view?.error || "スクロール枠の位置を取得できませんでした。");
    for (let i = parents.length - 1; i >= 0; i--) {
      const frame = await parents[i].call(frameBounds);
      view.left += frame.left;
      view.top += frame.top;
      view.pageX = frame.pageX;
      view.pageY = frame.pageY;
      if (view.left < frame.bounds.left - 1 || view.top < frame.bounds.top - 1 ||
          view.left + view.clientWidth > frame.bounds.right + 1 || view.top + view.clientHeight > frame.bounds.bottom + 1) {
        throw new Error("スクロール枠の表示部分全体が画面内に収まるようにして再試行してください。");
      }
    }
    return view;
  };
  try {
    const { frameTree } = await api.debugger.sendCommand(target, "Page.getFrameTree");
    world = await pickerWorld(api, target, frameTree.frame.id);
    let selection = await world.call(selectScroller);
    while (selection === "frame") {
      const child = await world.child();
      parents.push(world);
      world = child;
      selection = await world.call(selectScroller);
    }
    if (selection === false) return null;
    if (selection !== true) throw new Error("スクロール枠を選択できませんでした。");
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
      if (world) {
        await world.call(releaseScroller, [original ?? null]).catch(error => {
          if (!/context.*(destroyed|not found)|Cannot find context|not attached|Session with given id not found|No tab with given id/i.test(String(error))) throw error;
        });
      }
    } finally {
      await Promise.allSettled(parents.map(parent => parent.call(releaseScroller, [null])));
      await api.debugger.detach(target).catch(error => {
        if (!/not attached|No tab with given id|No target with given id/i.test(String(error))) throw error;
      });
    }
  }
}
