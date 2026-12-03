import { filenameFor } from "./capture.js";
import { measureSequenceElement, releaseSequenceElement, selectScroller } from "./element-capture.js";
import { SEQUENCE_OUTPUTS, sequenceOptions } from "./sequence.js";

export function createSequenceService(api, publish, processImage) {
  let pendingCapture;

  async function cancelled() {
    await publish({ state: "cancelled", mode: "sequence", message: "連続撮影をキャンセルしました。" });
    return { ok: true, cancelled: true };
  }

  async function measureElement() {
    const target = pendingCapture?.elementTarget;
    if (!target || pendingCapture.cancelled) return null;
    // Target the document that owns the selection, even if the tab navigates.
    const [measurement] = await api.scripting.executeScript({
      target, func: measureSequenceElement, injectImmediately: true
    }).catch(() => []);
    return measurement?.result ?? null;
  }

  async function cancel() {
    if (!pendingCapture) return;
    // A file can arrive while the cancellation message is still in transit.
    pendingCapture.cancelled = true;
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

  async function run(input, requestedTab, captureElement = false) {
    let archiveUrl, downloadId, elementTarget;
    try {
      const options = sequenceOptions(input);
      const tab = requestedTab ?? (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0];
      if (!Number.isInteger(tab?.id) || tab.id < 0) throw new Error("撮影するタブが見つかりません。");
      if (captureElement) {
        await publish({ state: "selecting", mode: "sequence", message: "ページ内で連続撮影する要素をクリックしてください。" });
        const [selection] = await api.scripting.executeScript({
          target: { tabId: tab.id }, func: selectScroller, args: ["sequence"], injectImmediately: true
        });
        if (selection?.result === false) return await cancelled();
        if (selection?.result !== true || !selection.documentId) throw new Error("撮影する要素を選択できませんでした。");
        elementTarget = { tabId: tab.id, documentIds: [selection.documentId] };
      }
      await publish({ state: "preparing", mode: "sequence", message: "連続撮影を準備しています…" });
      // First create the receiver, then obtain and immediately consume the short-lived stream ID.
      await processImage("prepare-sequence", {});
      const streamId = await api.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      const capture = { cancelled: false, elementTarget };
      pendingCapture = capture;
      let result;
      try {
        result = await processImage("record-sequence", {
          streamId, options, captureElement, page: { title: tab.title ?? "", url: tab.url ?? "" }
        });
      } finally {
        pendingCapture = undefined;
      }
      archiveUrl = result.url;
      if (result.cancelled || capture.cancelled) {
        if (archiveUrl) await processImage("release-sequence", { url: archiveUrl }).catch(() => {});
        return await cancelled();
      }
      const output = SEQUENCE_OUTPUTS[options.format];
      const filename = filenameFor("sequence").replace(/\.png$/, "." + output.extension);
      downloadId = await api.downloads.download({ url: archiveUrl, filename, saveAs: false, conflictAction: "uniquify" });
      await api.storage.session.set({ [`sequenceDownload-${downloadId}`]: archiveUrl });
      // A small archive can finish before storage.set or the downloads listener runs.
      const [download] = await api.downloads.search({ id: downloadId });
      if (download && download.state !== "in_progress") await releaseDownload(downloadId);
      const ending = {
        "stream-ended": "\nタブの共有終了までの画像を保存しました。",
        "element-ended": "\n選択した要素がなくなるまでの画像を保存しました。"
      }[result.stopReason] ?? "";
      await publish({
        state: "started", mode: "sequence",
        message: `${result.frameCount}コマの${output.label}の保存を開始しました。${ending}\n${filename}`
      });
      return { ok: true, downloadId, filename };
    } catch (error) {
      // Do not revoke an in-progress download's URL; its completion listener owns it.
      if (archiveUrl && downloadId === undefined) {
        await processImage("release-sequence", { url: archiveUrl }).catch(() => {});
      }
      const message = `連続撮影できませんでした。通常のWebページで再試行してください。\n${error?.message || String(error)}`;
      await publish({ state: "error", mode: "sequence", message });
      return { ok: false, error: message };
    } finally {
      if (elementTarget) {
        await api.scripting.executeScript({ target: elementTarget, func: releaseSequenceElement, injectImmediately: true }).catch(() => {});
      }
    }
  }

  return { run, cancel, releaseDownload, measureElement };
}
