import { filenameFor } from "./capture.js";
import { measureSequenceElement, releaseSequenceElement, selectScroller } from "./element-capture.js";
import { SEQUENCE_OUTPUTS, sequenceOptions } from "./sequence.js";

const ACTIVE_CAPTURE = "activeSequence";

export function createSequenceService(api, publish, processImage) {
  let activeCapture, loadedCapture;

  async function currentCapture() {
    loadedCapture ??= api.storage.session.get(ACTIVE_CAPTURE).then((stored) => {
      activeCapture = stored[ACTIVE_CAPTURE];
    });
    await loadedCapture;
    return activeCapture;
  }

  async function clearCapture(capture) {
    if (capture?.elementTarget) {
      await api.scripting.executeScript({
        target: capture.elementTarget, func: releaseSequenceElement, injectImmediately: true
      }).catch(() => {});
    }
    if (capture && capture === activeCapture) {
      await api.storage.session.remove(ACTIVE_CAPTURE).finally(() => { activeCapture = undefined; });
    }
  }

  async function cancelled() {
    await publish({ state: "cancelled", mode: "sequence", message: "連続撮影をキャンセルしました。" });
    return { ok: true, cancelled: true };
  }

  async function measureElement() {
    const capture = await currentCapture();
    const target = capture?.elementTarget;
    if (!target || capture.cancelled) return null;
    // Target the document that owns the selection, even if the tab navigates.
    const [measurement] = await api.scripting.executeScript({
      target, func: measureSequenceElement, injectImmediately: true
    }).catch(() => []);
    return measurement?.result ?? null;
  }

  async function cancel() {
    const capture = await currentCapture();
    if (!capture || capture.saving) return;
    // A file can arrive while the cancellation message is still in transit.
    capture.cancelled = true;
    await processImage("cancel-sequence", {});
  }

  async function releaseDownload(id) {
    const key = `sequenceDownload-${id}`;
    const stored = await api.storage.session.get(key);
    if (stored[key]) {
      await processImage("release-sequence", { url: stored[key] });
      await api.storage.session.remove(key);
    }
  }

  async function download(archiveUrl, filename) {
    let downloadId;
    try {
      downloadId = await api.downloads.download({ url: archiveUrl, filename, saveAs: false, conflictAction: "uniquify" });
      await api.storage.session.set({ [`sequenceDownload-${downloadId}`]: archiveUrl });
      // A small archive can finish before storage.set or the downloads listener runs.
      const [item] = await api.downloads.search({ id: downloadId });
      if (item && item.state !== "in_progress") await releaseDownload(downloadId);
      return downloadId;
    } catch (error) {
      if (downloadId === undefined) await processImage("release-sequence", { url: archiveUrl }).catch(console.error);
      throw error;
    }
  }

  async function saveConverted(workspace, format, sourceName) {
    if (!Object.hasOwn(SEQUENCE_OUTPUTS, format) || SEQUENCE_OUTPUTS[format].extension === "zip") {
      throw new Error("変換形式が無効です。");
    }
    const baseName = String(sourceName ?? "").replace(/[\\/]/g, "_").replace(/\.zip$/i, "") || "pageshot-converted";
    const url = await processImage("open-converted-sequence", { workspace, format });
    const downloadId = await download(url, baseName + "." + SEQUENCE_OUTPUTS[format].extension);
    return { ok: true, downloadId };
  }

  async function run(input, requestedTab, captureElement = false) {
    if (await currentCapture()) return { ok: false, error: "連続撮影はすでに実行中です。" };
    let capture;
    try {
      const options = sequenceOptions(input);
      const tab = requestedTab ?? (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0];
      if (!Number.isInteger(tab?.id) || tab.id < 0) throw new Error("撮影するタブが見つかりません。");
      capture = { id: crypto.randomUUID(), format: options.format };
      if (captureElement) {
        await publish({ state: "selecting", mode: "sequence", message: "ページ内で連続撮影する要素をクリックしてください。" });
        const [selection] = await api.scripting.executeScript({
          target: { tabId: tab.id }, func: selectScroller, args: ["sequence"], injectImmediately: true
        });
        if (selection?.result === false) return await cancelled();
        if (selection?.result !== true || !selection.documentId) throw new Error("撮影する要素を選択できませんでした。");
        capture.elementTarget = { tabId: tab.id, documentIds: [selection.documentId] };
      }
      await publish({ state: "preparing", mode: "sequence", message: "連続撮影を準備しています…" });
      // First create the receiver, then obtain and immediately consume the short-lived stream ID.
      await processImage("prepare-sequence", {});
      await api.storage.session.set({ [ACTIVE_CAPTURE]: capture });
      activeCapture = capture;
      const streamId = await api.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      await processImage("record-sequence", {
        id: capture.id, streamId, options, captureElement, page: { title: tab.title ?? "", url: tab.url ?? "" }
      });
      return { ok: true };
    } catch (error) {
      await clearCapture(capture);
      return failure(error);
    }
  }

  async function save(id, result, error) {
    const capture = await currentCapture();
    if (!capture || capture.id !== id || capture.saving) return { ok: false, ignored: true };
    const archiveUrl = result?.url;
    capture.saving = true;
    try {
      if (result?.cancelled || capture.cancelled) {
        if (archiveUrl) await processImage("release-sequence", { url: archiveUrl }).catch(console.error);
        return await cancelled();
      }
      if (error) throw new Error(error);
      const output = SEQUENCE_OUTPUTS[capture.format];
      const filename = filenameFor("sequence").replace(/\.png$/, "." + output.extension);
      const downloadId = await download(archiveUrl, filename);
      const ending = {
        "stream-ended": "\nタブの共有終了までの画像を保存しました。",
        "element-ended": "\n選択した要素がなくなるまでの画像を保存しました。",
        "size-limit": "\n連番画像が1GBの上限に達したため、それまでのコマを保存します。"
      }[result.stopReason] ?? "";
      await publish({
        state: "started", mode: "sequence",
        message: `${result.frameCount}コマの${output.label}の保存を開始しました。${ending}\n${filename}`
      });
      return { ok: true, downloadId, filename };
    } catch (error) {
      return await failure(error);
    } finally {
      await clearCapture(capture);
    }
  }

  async function failure(error) {
    const message = `連続撮影できませんでした。\n${error?.message || String(error)}`;
    await publish({ state: "error", mode: "sequence", message });
    return { ok: false, error: message };
  }

  async function busy(hasOffscreen) {
    const capture = await currentCapture();
    if (!capture) return false;
    if (hasOffscreen && await processImage("get-sequence-id", {}) === capture.id) return true;
    await clearCapture(capture);
    return false;
  }

  return { run, save, saveConverted, cancel, releaseDownload, measureElement, busy };
}
