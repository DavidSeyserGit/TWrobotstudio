/**
 * Local RAPID files on the user's computer (no robot needed).
 *
 * Uses the native desktop dialog bridge (`window.pywebview.api`) when running
 * inside RWS Studio's native window, the File System Access API in Chromium
 * browsers, and a file input / download fallback elsewhere.
 */

export const RAPID_EXTENSIONS = [".mod", ".modx", ".sys", ".sysx", ".prg"];

const supportsFsAccess = typeof window !== "undefined" && "showOpenFilePicker" in window;
const desktopApi = () => (typeof window !== "undefined" ? window.pywebview?.api || null : null);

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
  const native = desktopApi();
  if (native?.pick_rapid_files) {
    const picked = await native.pick_rapid_files();
    return (picked || []).map((item) => ({
      name: item.name,
      content: item.content,
      handle: { nativePath: item.nativePath, name: item.name },
    }));
  }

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
 * Re-read a previously granted FileSystemFileHandle (or native desktop path) from disk.
 * When `request` is false, never prompts the user (safe during page load).
 */
export async function readLocalHandle(handle, { request = false } = {}) {
  if (handle?.nativePath) {
    const native = desktopApi();
    if (!native?.read_local_file) {
      return { ok: false, reason: "no-handle" };
    }
    return native.read_local_file(handle.nativePath);
  }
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
 * a native path or writable handle, otherwise asks for a location or downloads.
 */
export async function saveLocalFile({ name, content, handle }) {
  const native = desktopApi();
  if (native?.save_rapid_file) {
    const res = await native.save_rapid_file(name, content, handle?.nativePath || "");
    if (!res?.ok) {
      return res || { ok: false, error: "Save failed" };
    }
    return {
      ok: true,
      handle: { nativePath: res.nativePath, name: res.name },
      name: res.name,
      method: "saved",
    };
  }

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

/** Save a binary Blob (such as a .irc5vc snapshot) via native Save dialog or browser download. */
export async function saveBinaryBlob(name, blob) {
  const native = desktopApi();
  if (native?.save_binary_base64) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return native.save_binary_base64(name, btoa(binary));
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { ok: true, name };
}
