// SPDX-License-Identifier: GPL-2.0-only
/**
 * js/pending-generation.js
 * Persists pending AI deck generation materials and instructions across Stripe Checkout redirects.
 */

const DB_NAME = 'spaiq_flashcards_db';
const DB_VERSION = 1;
const STORE_NAME = 'pending_generations';
const PENDING_KEY = 'active_pending_generation';
const PENDING_STORAGE_FLAG = 'spaiq_has_pending_generation';

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB não suportado neste navegador'));
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = (e) => {
      const db = e.target.result;
      db.onversionchange = () => {
        try { db.close(); } catch (_) {}
      };
      resolve(db);
    };
    request.onerror = (e) => reject(e.target.error);
  });
}

/**
 * Packages File/Blob entries natively for IndexedDB without eager ArrayBuffer copies
 * @param {File[]} fileList
 * @returns {Promise<Array<{ name: string, type: string, lastModified: number, size: number, blob: Blob }>>}
 */
async function serializeFiles(fileList) {
  const serialized = [];
  if (!fileList || !Array.isArray(fileList)) return serialized;

  for (const file of fileList) {
    if (!file) continue;
    try {
      const mime = file.type || 'application/octet-stream';
      const blob = file instanceof Blob ? file : new Blob([file], { type: mime });
      serialized.push({
        name: file.name || 'material',
        type: mime,
        lastModified: file.lastModified || Date.now(),
        size: file.size || blob.size,
        blob
      });
    } catch (e) {
      console.warn('[PendingGen] Erro ao serializar arquivo:', file?.name, e);
    }
  }
  return serialized;
}

/**
 * Reconstructs native File objects from stored Blobs (or legacy ArrayBuffers)
 * @param {Array<{ name: string, type: string, lastModified: number, blob?: Blob, buffer?: ArrayBuffer }>} serializedList
 * @returns {File[]}
 */
function deserializeFiles(serializedList) {
  if (!Array.isArray(serializedList)) return [];
  return serializedList
    .filter(item => item && (item.blob || item.buffer))
    .map(item => {
      const mime = item.type || 'application/octet-stream';
      const blob = item.blob instanceof Blob ? item.blob : new Blob([item.buffer], { type: mime });
      return new File([blob], item.name || 'material', {
        type: mime,
        lastModified: item.lastModified || Date.now()
      });
    });
}

/**
 * Saves pending generation state to IndexedDB and localStorage flag
 * @param {Object} data
 * @param {'2.1'|'2.2'} [data.mode='2.1']
 * @param {File[]} [data.files=[]]
 * @param {string} [data.prompt='']
 * @param {string} [data.language='Inglês']
 * @param {string} [data.customLanguage='']
 * @returns {Promise<boolean>}
 */
export async function savePendingGeneration(data) {
  let db = null;
  try {
    db = await openDatabase();
    const serializedFiles = await serializeFiles(data.files || []);
    const record = {
      id: PENDING_KEY,
      mode: data.mode || '2.1',
      prompt: data.prompt || '',
      language: data.language || 'Inglês',
      customLanguage: data.customLanguage || '',
      files: serializedFiles,
      timestamp: Date.now()
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(tx.error || e.target.error);
      tx.onabort = (e) => reject(tx.error || e.target.error || new Error('IndexedDB transaction aborted'));
      store.put(record);
    });

    try {
      localStorage.setItem(PENDING_STORAGE_FLAG, 'true');
      localStorage.setItem('spaiq_pending_gen_mode', data.mode || '2.1');
    } catch (e) {}

    return true;
  } catch (err) {
    console.warn('[PendingGen] Erro ao salvar geração pendente:', err);
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

/**
 * Retrieves and deserializes pending generation
 * @returns {Promise<{ mode: string, prompt: string, language: string, customLanguage: string, files: File[] } | null>}
 */
export async function getPendingGeneration() {
  let db = null;
  try {
    const hasPending = localStorage.getItem(PENDING_STORAGE_FLAG) === 'true';
    if (!hasPending) return null;

    db = await openDatabase();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(PENDING_KEY);
      let result = null;
      req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = (e) => reject(tx.error || e.target.error);
      tx.onabort = (e) => reject(tx.error || e.target.error || new Error('IndexedDB transaction aborted'));
    });

    try { db.close(); } catch (_) {}
    db = null;

    if (!record) {
      await clearPendingGeneration();
      return null;
    }

    // Discard drafts older than 24 hours
    if (Date.now() - record.timestamp > 24 * 60 * 60 * 1000) {
      await clearPendingGeneration();
      return null;
    }

    const files = deserializeFiles(record.files);
    return {
      mode: record.mode || '2.1',
      prompt: record.prompt || '',
      language: record.language || 'Inglês',
      customLanguage: record.customLanguage || '',
      files
    };
  } catch (err) {
    console.warn('[PendingGen] Erro ao recuperar geração pendente:', err);
    return null;
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

/**
 * Clears pending generation from IndexedDB and localStorage
 */
export async function clearPendingGeneration() {
  let db = null;
  try {
    localStorage.removeItem(PENDING_STORAGE_FLAG);
    localStorage.removeItem('spaiq_pending_gen_mode');
    db = await openDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(tx.error || e.target.error);
      tx.onabort = (e) => reject(tx.error || e.target.error || new Error('IndexedDB transaction aborted'));
      store.delete(PENDING_KEY);
    });
  } catch (e) {
  } finally {
    if (db) {
      try { db.close(); } catch (_) {}
    }
  }
}

/**
 * Quick synchronous check if a pending generation flag is present in localStorage
 * @returns {boolean}
 */
export function hasPendingGenerationFlag() {
  try {
    return localStorage.getItem(PENDING_STORAGE_FLAG) === 'true';
  } catch (e) {
    return false;
  }
}

if (typeof window !== 'undefined') {
  window.savePendingGeneration = savePendingGeneration;
  window.getPendingGeneration = getPendingGeneration;
  window.clearPendingGeneration = clearPendingGeneration;
  window.hasPendingGenerationFlag = hasPendingGenerationFlag;
}
