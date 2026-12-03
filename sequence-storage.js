const DIRECTORY = "pageshot-sequences";
const lockName = (name) => `${DIRECTORY}/${name}`;

export function createSequenceWorkspace() {
  return openWorkspace(crypto.randomUUID(), true);
}

export function holdSequenceWorkspace(name) {
  if (typeof name !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(name)) {
    throw new Error("一時ファイルの場所が正しくありません。");
  }
  return openWorkspace(name, false);
}

async function openWorkspace(name, create) {
  if (!navigator.storage?.getDirectory || !navigator.locks) {
    throw new Error("連続撮影用の一時ファイルを作成できません。このブラウザーのファイル保存機能を確認してください。");
  }
  const origin = await navigator.storage.getDirectory();
  const root = await origin.getDirectoryHandle(DIRECTORY, { create });
  // A closed browser can leave temporary data behind. Live captures, conversions
  // and downloads keep their workspace locked across extension pages.
  const removeUnused = (entry) => navigator.locks.request(lockName(entry), { ifAvailable: true }, async (lock) => {
    if (lock) await root.removeEntry(entry, { recursive: true }).catch((error) => {
      if (error.name !== "NotFoundError") throw error;
    });
  });
  if (create) {
    for await (const entry of root.keys()) await removeUnused(entry).catch(console.error);
  }

  let release, acquired;
  const keep = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { acquired = resolve; });
  const lease = navigator.locks.request(lockName(name), { mode: "shared" }, () => {
    acquired();
    return keep;
  });
  await Promise.race([ready, lease]);
  const writers = new Set();
  let directory;

  let disposal;
  function dispose() {
    disposal ??= (async () => {
      await Promise.allSettled([...writers].map((writer) => writer.abort()));
      release();
      await lease;
      if (directory) await removeUnused(name);
    })();
    return disposal;
  }

  async function read(handle, type) {
    const file = await handle.getFile();
    return type ? file.slice(0, file.size, type) : file;
  }
  try {
    directory = await root.getDirectoryHandle(name, { create });
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    name,
    async read(filename, type) { return read(await directory.getFileHandle(filename), type); },
    async open(filename, type) {
      const handle = await directory.getFileHandle(filename, { create: true });
      const writer = await handle.createWritable();
      writers.add(writer);
      return {
        write(data, position) {
          return writer.write(position === undefined ? data : { type: "write", position, data });
        },
        async finish() {
          await writer.close();
          writers.delete(writer);
          return read(handle, type);
        }
      };
    },
    remove: (filename) => directory.removeEntry(filename),
    dispose
  };
}
