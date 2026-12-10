/**
 * Browser-side cache for local editor tabs, so they survive a page reload.
 *
 * Uses IndexedDB because file handles (File System Access API) can only be
 * stored there. Everything is best effort: if storage is unavailable
 * (private window, blocked site data) the app simply works without it.
 */

const DB_NAME = "rws-studio";
const STORE = "workspace";
const KEY = "local-tabs";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result?.result ?? result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Save the workspace snapshot (returns true when it was stored):
 * { tabs: [{ id, fileName, module, content, savedContent, handle }], activeId, simOpen }
 */
export async function saveWorkspace(snapshot) {
  try {
    await withStore("readwrite", (store) => store.put(snapshot, KEY));
    return true;
  } catch (err) {
    // A handle that can't be cloned should not cost the user their text.
    try {
      const plain = { ...snapshot, tabs: snapshot.tabs.map((t) => ({ ...t, handle: null })) };
      await withStore("readwrite", (store) => store.put(plain, KEY));
      return true;
    } catch {
      console.warn("Could not cache local files", err);
      return false;
    }
  }
}

/** Load the last snapshot, or null. */
export async function loadWorkspace() {
  try {
    return (await withStore("readonly", (store) => store.get(KEY))) || null;
  } catch {
    return null;
  }
}
