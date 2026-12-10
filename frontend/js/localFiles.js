/**
 * Local RAPID files on the user's computer (no robot needed).
 *
 * Uses the File System Access API when the browser supports it (Chrome, Edge),
 * so files can be saved back in place. Other browsers fall back to a plain file
 * input for opening and a download for saving.
 */

export const RAPID_EXTENSIONS = [".mod", ".modx", ".sys", ".sysx", ".prg"];

const supportsFsAccess = typeof window !== "undefined" && "showOpenFilePicker" in window;

/** MODULE name declared in the source, or the file name without extension. */
export function moduleNameFor(fileName, content) {
  const match = /^\s*MODULE\s+([A-Za-z_][A-Za-z0-9_]*)/im.exec(content || "");
  if (match) {
    return match[1];
  }
  return fileName.replace(/\.[^.]+$/, "") || "Module";
}

async function readFile(file, handle = null) {
  return { name: file.name, content: await file.text(), handle };
}

/** Let the user pick one or more files. Returns [{ name, content, handle }]. */
export async function pickLocalFiles() {
  if (supportsFsAccess) {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: "RAPID modules", accept: { "text/plain": RAPID_EXTENSIONS } }],
        excludeAcceptAllOption: false,
      });
      return Promise.all(handles.map(async (h) => readFile(await h.getFile(), h)));
    } catch (err) {
      if (err?.name === "AbortError") {
        return [];
      }
      // Fall through to the classic input (e.g. picker blocked in an iframe).
    }
  }

  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = RAPID_EXTENSIONS.join(",") + ",.txt";
    input.addEventListener("change", async () => {
      resolve(await Promise.all(Array.from(input.files || []).map((f) => readFile(f))));
    });
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}

/** Read files dropped onto the page. Returns [{ name, content, handle }]. */
export async function readDroppedFiles(dataTransfer) {
  // DataTransfer is emptied once the drop handler yields, so grab everything now.
  const files = Array.from(dataTransfer.files || []);
  const items = Array.from(dataTransfer.items || []).filter((i) => i.kind === "file");
  const handlePromises = items.map((i) => (i.getAsFileSystemHandle ? i.getAsFileSystemHandle().catch(() => null) : null));
  const handles = await Promise.all(handlePromises);
  return Promise.all(files.map(async (file, k) => {
    const h = handles[k];
    return h?.kind === "file" ? readFile(await h.getFile(), h) : readFile(file);
  }));
}

/**
 * Re-read a previously granted FileSystemFileHandle from disk.
 * When `request` is false, never prompts the user (safe during page load).
 */
export async function readLocalHandle(handle, { request = false } = {}) {
  if (!handle?.getFile) {
    return { ok: false, reason: "no-handle" };
  }
  try {
    if (handle.queryPermission) {
      let perm = await handle.queryPermission({ mode: "read" });
      if (perm !== "granted") {
        if (!request || !handle.requestPermission) {
          return { ok: false, reason: "permission" };
        }
        perm = await handle.requestPermission({ mode: "read" });
        if (perm !== "granted") {
          return { ok: false, reason: "permission" };
        }
      }
    }
    const file = await handle.getFile();
    return { ok: true, name: file.name, content: await file.text() };
  } catch (err) {
    return {
      ok: false,
      reason: err?.name === "NotAllowedError" ? "permission" : "error",
      error: err?.message || String(err),
    };
  }
}

/**
 * Save content for a local tab. Writes back to the original file when we have
 * a writable handle, otherwise asks for a location or downloads the file.
 * Returns { ok, handle, name, method } or { ok: false, cancelled }.
 */
export async function saveLocalFile({ name, content, handle }) {
  try {
    if (handle?.createWritable) {
      if (handle.requestPermission && (await handle.requestPermission({ mode: "readwrite" })) !== "granted") {
        return { ok: false, cancelled: true };
      }
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return { ok: true, handle, name: handle.name, method: "saved" };
    }
    if ("showSaveFilePicker" in window) {
      const newHandle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: "RAPID module", accept: { "text/plain": RAPID_EXTENSIONS } }],
      });
      return saveLocalFile({ name, content, handle: newHandle });
    }
  } catch (err) {
    if (err?.name === "AbortError") {
      return { ok: false, cancelled: true };
    }
    return { ok: false, error: err?.message || String(err) };
  }

  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { ok: true, handle: null, name, method: "downloaded" };
}
