import { DEFAULT_SEQUENCE_OPTIONS, sequenceOptions } from "./sequence.js";
import { MAX_CAPTURE_DELAY_SECONDS } from "./capture.js";

const statusElement = document.querySelector("#status");
const buttons = [...document.querySelectorAll(".capture")];
const captureDelay = document.querySelector("#capture-delay");
const captureDelaySetting = document.querySelector("#capture-delay-setting");
const captureCancelButton = document.querySelector("#capture-cancel");
const sequenceStartButtons = [...document.querySelectorAll("[data-sequence-target]")];
const stopButton = document.querySelector("#sequence-stop");
const sequenceCancelButton = document.querySelector("#sequence-cancel");
const audioStartButton = document.querySelector("#audio-start");
const audioStopButton = document.querySelector("#audio-stop");
const audioElapsed = document.querySelector("#audio-elapsed");
const settings = [...document.querySelectorAll(".sequence-settings select")];
captureDelay.max = MAX_CAPTURE_DELAY_SECONDS;
let currentStatus;

function updateElapsed() {
  if (currentStatus?.mode !== "audio" || currentStatus.state !== "recording") return;
  const seconds = Math.max(0, Math.floor((Date.now() - currentStatus.startedAt) / 1000));
  audioElapsed.textContent = `録音中 ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
setInterval(updateElapsed, 1000);

function showStatus(status) {
  if (!status) return;
  currentStatus = status;
  statusElement.textContent = status.message;
  statusElement.classList.toggle("error", status.state === "error");
  const busy = ["capturing", "preparing", "selecting", "countdown", "recording", "packaging"].includes(status.state);
  [...buttons, ...settings, captureDelay].forEach((item) => { item.disabled = busy; });
  const waitingForCapture = status.state === "countdown" && status.operation === "capture-delay";
  captureDelaySetting.hidden = waitingForCapture;
  captureCancelButton.hidden = !waitingForCapture;
  stopButton.hidden = status.mode !== "sequence" || status.state !== "recording";
  sequenceCancelButton.hidden = status.mode !== "sequence" || !["countdown", "recording", "packaging"].includes(status.state);
  audioStopButton.hidden = status.mode !== "audio" || status.state !== "recording";
  audioElapsed.hidden = audioStopButton.hidden;
  updateElapsed();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.captureStatus) showStatus(changes.captureStatus.newValue);
});

for (const button of buttons.filter((item) => !item.dataset.sequenceTarget && item !== audioStartButton)) {
  button.addEventListener("click", async () => {
    const copiesTitle = button.dataset.action === "copy-title";
    if (!copiesTitle && !captureDelay.reportValidity()) return;
    const delaySeconds = copiesTitle ? 0 : captureDelay.valueAsNumber;
    showStatus({
      state: delaySeconds > 0 ? "preparing" : "capturing",
      message: copiesTitle ? "ページタイトルを取得しています…" : delaySeconds > 0 ? "撮影タイマーを準備しています…" : "撮影しています…"
    });
    try {
      const request = chrome.runtime.sendMessage(copiesTitle ? { type: "copy-title" } : {
        type: "capture", mode: button.dataset.mode, destination: button.dataset.destination, delaySeconds
      });
      if (copiesTitle || (delaySeconds === 0 && (button.dataset.destination === "clipboard" || button.dataset.mode === "element"))) {
        // Element selection and clipboard access both need focus on the page.
        request.catch(() => {});
        window.close();
        return;
      }
      const result = await request;
      if (!result?.ok) showStatus({ state: "error", message: result?.error || "撮影を開始できませんでした。" });
      else if (delaySeconds > 0) window.close();
    } catch (error) {
      showStatus({ state: "error", message: `拡張を再読み込みして再試行してください。\n${error.message}` });
    } finally {
      showStatus(currentStatus);
    }
  });
}

captureCancelButton.addEventListener("click", async () => {
  captureCancelButton.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "capture-cancel" });
  } catch (error) { showStatus({ state: "error", message: error.message }); }
  finally { captureCancelButton.disabled = false; }
});

function selectedOptions() {
  return sequenceOptions({
    seconds: Number(document.querySelector("#sequence-seconds").value),
    fps: Number(document.querySelector("#sequence-fps").value),
    format: document.querySelector("#sequence-format").value,
    maxWidth: Number(document.querySelector("#sequence-width").value)
  });
}

for (const setting of settings) {
  setting.addEventListener("change", () => {
    chrome.storage.local.set({ sequenceOptions: selectedOptions() }).catch((error) => showStatus({ state: "error", message: error.message }));
  });
}

for (const button of sequenceStartButtons) {
  button.addEventListener("click", async () => {
    try {
      const options = selectedOptions();
      const captureElement = button.dataset.sequenceTarget === "element";
      showStatus({ state: "preparing", message: "連続撮影を準備しています…" });
      await chrome.storage.local.set({ sequenceOptions: options });
      // The picker needs focus on the page, and recording outlives the popup.
      chrome.runtime.sendMessage({ type: "sequence-start", options, captureElement }).catch(() => {});
      window.close();
    } catch (error) { showStatus({ state: "error", message: error.message }); }
  });
}

audioStartButton.addEventListener("click", async () => {
  showStatus({ state: "preparing", mode: "audio", message: "音声録音を準備しています…" });
  try {
    const result = await chrome.runtime.sendMessage({ type: "audio-start" });
    if (!result?.ok) throw new Error(result?.error || "音声録音を開始できませんでした。");
  } catch (error) { showStatus({ state: "error", message: error.message }); }
});

audioStopButton.addEventListener("click", async () => {
  audioStopButton.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "audio-stop" });
    if (!result?.ok) throw new Error(result?.error || "録音を停止できませんでした。");
  } catch (error) { showStatus({ state: "error", message: error.message }); }
  finally { audioStopButton.disabled = false; }
});

for (const [button, type, fallback] of [
  [stopButton, "sequence-stop", "停止できませんでした。"],
  [sequenceCancelButton, "sequence-cancel", "キャンセルできませんでした。"]
]) {
  button.addEventListener("click", async () => {
    stopButton.disabled = sequenceCancelButton.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type });
      if (!result?.ok) throw new Error(result?.error || fallback);
    } catch (error) { showStatus({ state: "error", message: error.message }); }
    finally { stopButton.disabled = sequenceCancelButton.disabled = false; }
  });
}

document.querySelector("#shortcuts").addEventListener("click", () => {
  const scheme = /Edg\//.test(navigator.userAgent) ? "edge" : "chrome";
  chrome.tabs.create({ url: `${scheme}://extensions/shortcuts` }).catch((error) => {
    showStatus({ state: "error", message: error.message });
  });
});

try {
  const [commands, stored, preferences] = await Promise.all([
    chrome.commands.getAll(), chrome.storage.session.get("captureStatus"), chrome.storage.local.get("sequenceOptions")
  ]);
  let options;
  try { options = sequenceOptions(preferences.sequenceOptions); }
  catch { options = DEFAULT_SEQUENCE_OPTIONS; }
  document.querySelector("#sequence-seconds").value = options.seconds;
  document.querySelector("#sequence-fps").value = options.fps;
  document.querySelector("#sequence-format").value = options.format;
  document.querySelector("#sequence-width").value = options.maxWidth;
  for (const command of ["capture-viewport", "copy-viewport", "capture-fullpage", "copy-fullpage", "copy-title", "capture-sequence"]) {
    document.querySelector(`#${command}-key`).textContent = commands.find((item) => item.name === command)?.shortcut || "未設定";
  }
  if (!currentStatus) showStatus(stored.captureStatus);
} catch (error) {
  showStatus({ state: "error", message: error.message });
}
