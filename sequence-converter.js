import { generateAnimation } from "./sequence-animation.js";
import { readSequenceZip } from "./sequence-import.js";
import { createSequenceWorkspace } from "./sequence-storage.js";

const form = document.querySelector("#convert");
const archive = document.querySelector("#archive");
const output = document.querySelector("#output");
const status = document.querySelector("#status");
const save = document.querySelector("#save");
let workspace, saving = false;

function clearResult() {
  if (workspace) void workspace.dispose().catch(console.error);
  workspace = undefined;
  save.hidden = true;
}
form.addEventListener("change", () => {
  clearResult();
  status.textContent = "「変換する」を押してください。";
});
window.addEventListener("pagehide", () => { if (!saving) clearResult(); });

save.addEventListener("click", async () => {
  if (!workspace || saving) return;
  saving = save.disabled = true;
  for (const input of form.elements) input.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "sequence-save-converted", workspace: workspace.name, format: output.value, sourceName: archive.files[0].name
    });
    if (!response?.ok) throw new Error(response?.error || "変換したファイルを保存できませんでした。");
    status.textContent = "変換したファイルの保存を開始しました。";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    saving = save.disabled = false;
    for (const input of form.elements) input.disabled = false;
  }
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  clearResult();
  for (const input of form.elements) input.disabled = true;
  status.textContent = "ZIPを読み込んでいます…";
  try {
    const file = archive.files[0];
    const { frames, meta } = await readSequenceZip(file);
    workspace = await createSequenceWorkspace();
    await generateAnimation(output.value, frames, meta, workspace, (done, total) => {
      status.textContent = `変換中　${done} / ${total} コマ`;
    });
    save.hidden = false;
    status.textContent = `${frames.length}コマを変換しました。`;
  } catch (error) {
    clearResult();
    status.textContent = `変換できませんでした。\n${error.message || error}`;
  } finally {
    for (const input of form.elements) input.disabled = false;
  }
});
