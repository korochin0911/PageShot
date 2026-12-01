import { generateAnimation } from "./sequence-animation.js";
import { readSequenceZip } from "./sequence-import.js";
import { SEQUENCE_OUTPUTS } from "./sequence.js";

const form = document.querySelector("#convert");
const archive = document.querySelector("#archive");
const output = document.querySelector("#output");
const status = document.querySelector("#status");
const save = document.querySelector("#save");

function clearResult() {
  if (save.hasAttribute("href")) URL.revokeObjectURL(save.href);
  save.removeAttribute("href");
  save.hidden = true;
}
form.addEventListener("change", () => {
  clearResult();
  status.textContent = "「変換する」を押してください。";
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  clearResult();
  for (const input of form.elements) input.disabled = true;
  status.textContent = "ZIPを読み込んでいます…";
  try {
    const file = archive.files[0];
    const { frames, meta } = await readSequenceZip(file);
    const result = await generateAnimation(output.value, frames, meta, (done, total) => {
      status.textContent = `変換中　${done} / ${total} コマ`;
    });
    save.href = URL.createObjectURL(result);
    save.download = file.name.replace(/\.zip$/i, "") + "." + SEQUENCE_OUTPUTS[output.value].extension;
    save.hidden = false;
    status.textContent = `${frames.length}コマを変換しました。`;
  } catch (error) {
    status.textContent = `変換できませんでした。\n${error.message || error}`;
  } finally {
    for (const input of form.elements) input.disabled = false;
  }
});
