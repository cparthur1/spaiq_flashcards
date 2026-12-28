// SPDX-License-Identifier: GPL-2.0-only
/**
 * firestore.js - Firestore REST helper for Cloudflare Worker
 */
import { getGoogleAdminAccessToken } from './google-auth.js';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const FIRESTORE_TIMEOUT_MS = 10000;

function fetchWithTimeout(url, options = {}, timeoutMs = FIRESTORE_TIMEOUT_MS) {
  if (!options.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  }
  return fetch(url, options);
}

/**
 * Expands dot-separated field paths (e.g., 'subscription.status') into nested objects
 * so Firestore REST payloads always match updateMask.fieldPaths.
 */
export function expandDottedFields(obj) {
  const root = {};
  if (!obj || typeof obj !== 'object') return root;
  const blocked = new Set(['__proto__', 'constructor', 'prototype']);

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (!key.includes('.')) {
      if (blocked.has(key)) continue;
      if (val && typeof val === 'object' && !Array.isArray(val) && root[key] && typeof root[key] === 'object' && !Array.isArray(root[key])) {
        root[key] = { ...root[key], ...val };
      } else {
        root[key] = val;
      }
      continue;
    }

    const parts = key.split('.').filter(Boolean);
    if (parts.length === 0 || parts.some(p => blocked.has(p))) continue;
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) {
        cursor[part] = {};
      }
      cursor = cursor[part];
    }
    const leaf = parts[parts.length - 1];
    cursor[leaf] = val;
  }
  return root;
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export const DELETE_FIELD = Symbol.for('spaiq.firestore.deleteField');

function isFirestoreConflictResponse(status, bodyText = '') {
  if (status === 409 || status === 412) return true;
  if (status === 400) {
    try {
      const parsed = JSON.parse(bodyText);
      const errStatus = String(parsed?.error?.status || '').toUpperCase();
      if (errStatus === 'FAILED_PRECONDITION' || errStatus === 'ABORTED' || errStatus === 'ALREADY_EXISTS') {
        return true;
      }
    } catch {
      if (/\b(?:FAILED_PRECONDITION|ABORTED|ALREADY_EXISTS)\b/.test(bodyText)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates Firestore document / user IDs so undefined/null/traversal values can never be read or written.
 */
export function assertValidFirestoreId(id, label = 'documentId') {
  if (typeof id !== 'string') {
    throw new Error(`Identificador inválido para ${label}`);
  }
  const trimmed = id.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed === 'undefined' ||
    trimmed === 'null' ||
    trimmed.includes('/') ||
    trimmed.includes('..') ||
    /^__.*__$/.test(trimmed) ||
    /[\x00-\x1F\x7F]/.test(trimmed)
  ) {
    throw new Error(`Identificador inválido para ${label}`);
  }
  return trimmed;
}

/**
 * Extracts and parses Firebase Service Account from Worker environment
 */
export function getServiceAccount(env) {
  if (!env) throw new Error('Objeto env não fornecido');
  if (env.FIREBASE_SERVICE_ACCOUNT_OBJ) return env.FIREBASE_SERVICE_ACCOUNT_OBJ;
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('Configuração FIREBASE_SERVICE_ACCOUNT não definida');
  }
  return typeof env.FIREBASE_SERVICE_ACCOUNT === 'string'
    ? JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)
    : env.FIREBASE_SERVICE_ACCOUNT;
}

/**
 * Convert plain JS object to Firestore field format
 */
export function toFirestoreFields(obj) {
  const fields = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || val === DELETE_FIELD) {
      continue;
    } else if (val === null) {
      fields[key] = { nullValue: null };
    } else if (typeof val === 'boolean') {
      fields[key] = { booleanValue: val };
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        fields[key] = { nullValue: null };
      } else if (Number.isInteger(val)) {
        fields[key] = { integerValue: val.toString() };
      } else {
        fields[key] = { doubleValue: val };
      }
    } else if (typeof val === 'string') {
      fields[key] = { stringValue: val };
    } else if (Array.isArray(val)) {
      fields[key] = {
        arrayValue: {
          values: val.map(item => toFirestoreFields({ item }).item)
        }
      };
    } else if (typeof val === 'object') {
      fields[key] = { mapValue: { fields: toFirestoreFields(val) } };
    }
  }
  return fields;
}

/**
 * Convert Firestore field format back to plain JS object
 */
export function fromFirestoreFields(fields) {
  if (!fields) return {};
  const obj = {};
  for (const [key, val] of Object.entries(fields)) {
    if ('stringValue' in val) obj[key] = val.stringValue;
    else if ('booleanValue' in val) obj[key] = val.booleanValue;
    else if ('integerValue' in val) obj[key] = parseInt(val.integerValue, 10);
    else if ('doubleValue' in val) obj[key] = val.doubleValue;
    else if ('nullValue' in val) {
      obj[key] = null;
    }
    else if ('mapValue' in val) obj[key] = fromFirestoreFields(val.mapValue.fields);
    else if ('arrayValue' in val) {
      obj[key] = (val.arrayValue.values || []).map(v => fromFirestoreFields({ v }).v);
    }
  }
  return obj;
}

/**
 * Fetch user document together with Firestore updateTime metadata for optimistic concurrency control.
 */
export async function getUserDocumentWithMeta(serviceAccountConfig, uid) {
  const validUid = assertValidFirestoreId(uid, 'uid');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeUid = encodeURIComponent(validUid);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/users/${safeUid}`;

  const res = await fetchWithTimeout(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });

  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Erro ao buscar usuário no Firestore: ${err}`);
  }

  const data = await res.json();
  return {
    data: fromFirestoreFields(data.fields),
    updateTime: data.updateTime || null
  };
}

/**
 * Get user document from Firestore
 */
export async function getUserDocument(serviceAccountConfig, uid) {
  const meta = await getUserDocumentWithMeta(serviceAccountConfig, uid);
  return meta ? meta.data : null;
}

/**
 * Update or patch user document in Firestore.
 * Expands dot-separated field paths to nested objects so payload fields always match updateMask.fieldPaths.
 */
export async function updateUserDocument(serviceAccountConfig, uid, fieldsToUpdate, options = {}) {
  const validUid = assertValidFirestoreId(uid, 'uid');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeUid = encodeURIComponent(validUid);

  const params = Object.keys(fieldsToUpdate)
    .filter(key => fieldsToUpdate[key] !== undefined)
    .map(key => `updateMask.fieldPaths=${encodeURIComponent(key)}`);

  if (options.updateTime) {
    params.push(`currentDocument.updateTime=${encodeURIComponent(options.updateTime)}`);
  } else if (options.exists === false) {
    params.push('currentDocument.exists=false');
  }

  const query = params.join('&');
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/users/${safeUid}${query ? `?${query}` : ''}`;
  const firestoreFields = toFirestoreFields(expandDottedFields(fieldsToUpdate));

  const res = await fetchWithTimeout(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: firestoreFields })
  });

  if (!res.ok) {
    const errText = await res.text();
    if (isFirestoreConflictResponse(res.status, errText)) {
      const conflictErr = new Error(`Conflito de concorrência ao atualizar usuário no Firestore: ${errText}`);
      conflictErr.code = 'CONFLICT';
      throw conflictErr;
    }
    if (res.status === 404 && !options.updateTime) {
      // Document does not exist yet; create it directly
      return await setDocument(serviceAccountConfig, 'users', validUid, fieldsToUpdate, options.exists === false ? { exists: false } : {});
    }
    throw new Error(`Erro ao atualizar usuário no Firestore: ${errText}`);
  }

  return await res.json();
}

async function runQueryDocumentsByField(serviceAccountConfig, collectionId, fieldPath, stringValue, limit = 500) {
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents:runQuery`;

  const query = {
    structuredQuery: {
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath },
          op: 'EQUAL',
          value: { stringValue }
        }
      },
      limit
    }
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(query)
  });

  if (res.status === 404) {
    return [];
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Erro ao consultar coleção ${collectionId} no Firestore: ${err}`);
  }

  const results = await res.json();
  if (!Array.isArray(results)) return [];

  const docs = [];
  for (const row of results) {
    if (!row?.document?.name) continue;
    const parts = row.document.name.split('/');
    docs.push({
      id: parts[parts.length - 1],
      data: fromFirestoreFields(row.document.fields)
    });
  }
  return docs;
}

function assertDeleteResponseOk(res, label) {
  if (res && !res.ok && res.status !== 404) {
    throw new Error(`Falha ao remover ${label} no Firestore (status ${res.status})`);
  }
}

/**
 * Delete user document and all associated decks, shares, stats, and API keys from Firestore
 */
export async function deleteUserDocument(serviceAccountConfig, uid) {
  const validUid = assertValidFirestoreId(uid, 'uid');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeUid = encodeURIComponent(validUid);
  const userUrl = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/users/${safeUid}`;

  const [userDoc, ownedDecks, ownedFlashcardsShares, ownedGoritShares] = await Promise.all([
    getUserDocument(serviceAccountConfig, validUid),
    runQueryDocumentsByField(serviceAccountConfig, 'decks', 'ownerUid', validUid).catch(() => []),
    runQueryDocumentsByField(serviceAccountConfig, 'shares', 'ownerUid', validUid).catch(() => []),
    runQueryDocumentsByField(serviceAccountConfig, 'shares', 'sharedBy.uid', validUid).catch(() => [])
  ]);

  const sharesById = new Map();
  for (const s of [...ownedFlashcardsShares, ...ownedGoritShares]) {
    if (s?.id && !sharesById.has(s.id)) {
      sharesById.set(s.id, s);
    }
  }
  const ownedShares = Array.from(sharesById.values());

  const deckIds = new Set([`notebook_${validUid}`]);
  if (userDoc?.deckSlots && Array.isArray(userDoc.deckSlots)) {
    for (const slot of userDoc.deckSlots) {
      if (slot?.deckId) deckIds.add(slot.deckId);
    }
  }
  for (const deck of ownedDecks) {
    if (deck.id) deckIds.add(deck.id);
  }

  const apiKeyDocIds = new Set();
  if (userDoc?.apiKeyHash) apiKeyDocIds.add(userDoc.apiKeyHash);
  if (userDoc?.apiKey) {
    apiKeyDocIds.add(userDoc.apiKey);
    apiKeyDocIds.add(await sha256Hex(userDoc.apiKey));
  }

  const cleanupTasks = [
    deleteDocument(serviceAccountConfig, 'user_stats', validUid).then(r => assertDeleteResponseOk(r, 'user_stats'))
  ];

  for (const deckId of deckIds) {
    cleanupTasks.push(
      deleteDeckDocument(serviceAccountConfig, deckId).then(r => assertDeleteResponseOk(r, `deck ${deckId}`))
    );
  }

  for (const keyId of apiKeyDocIds) {
    cleanupTasks.push(
      deleteDocument(serviceAccountConfig, 'api_keys', keyId).then(r => assertDeleteResponseOk(r, 'api_key'))
    );
  }

  for (const share of ownedShares) {
    if (!share?.id) continue;
    if (share.id.startsWith('gorit-')) {
      cleanupTasks.push(
        deleteDocument(serviceAccountConfig, 'shares', share.id).then(r => assertDeleteResponseOk(r, `share ${share.id}`))
      );
    } else if (!share.data?.deleted) {
      cleanupTasks.push(
        markShareDeleted(serviceAccountConfig, share.id).then(r => assertDeleteResponseOk(r, `share ${share.id}`))
      );
    }
  }

  await Promise.all(cleanupTasks);

  const userDeleteRes = await fetchWithTimeout(userUrl, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  assertDeleteResponseOk(userDeleteRes, `usuário ${validUid}`);

  return true;
}

/**
 * Wipe all saved cloud decks, notebook, and cloud slot metadata for non-Pro users
 */
export async function clearUserCloudData(serviceAccountConfig, uid) {
  try {
    const validUid = assertValidFirestoreId(uid, 'uid');
    const [userDoc, ownedDecks] = await Promise.all([
      getUserDocument(serviceAccountConfig, validUid),
      runQueryDocumentsByField(serviceAccountConfig, 'decks', 'ownerUid', validUid).catch(() => [])
    ]);

    const deckIds = new Set([`notebook_${validUid}`]);
    if (userDoc?.deckSlots && Array.isArray(userDoc.deckSlots)) {
      for (const slot of userDoc.deckSlots) {
        if (slot?.deckId) deckIds.add(slot.deckId);
      }
    }
    for (const deck of ownedDecks) {
      if (deck.id) deckIds.add(deck.id);
    }

    const cleanupTasks = [
      deleteDocument(serviceAccountConfig, 'user_stats', validUid).catch(() => {})
    ];
    for (const deckId of deckIds) {
      cleanupTasks.push(deleteDeckDocument(serviceAccountConfig, deckId).catch(() => {}));
    }

    const apiKeyDocIds = new Set();
    if (userDoc?.apiKeyHash) apiKeyDocIds.add(userDoc.apiKeyHash);
    if (userDoc?.apiKey) {
      apiKeyDocIds.add(userDoc.apiKey);
      apiKeyDocIds.add(await sha256Hex(userDoc.apiKey));
    }
    for (const keyId of apiKeyDocIds) {
      cleanupTasks.push(deleteDocument(serviceAccountConfig, 'api_keys', keyId).catch(() => {}));
    }

    await Promise.all(cleanupTasks);

    // Clear cloud slots and data on user document (truly delete legacy 'stats' field to satisfy firestore.rules)
    await updateUserDocument(serviceAccountConfig, validUid, {
      deckSlots: [],
      notebookSlot: null,
      stats: DELETE_FIELD,
      settings: null,
      dailyStreak: null,
      activeMode: null,
      apiKey: null,
      apiKeyHash: null,
      apiKeyCreatedAt: null,
      lastSyncedAt: 0
    });
    return true;
  } catch (err) {
    console.warn(`[Firestore] Erro ao limpar dados de nuvem do usuário ${uid}:`, err);
    return false;
  }
}

/**
 * Get any document from Firestore
 */
export async function getDocument(serviceAccountConfig, collectionName, docId) {
  const validCollection = assertValidFirestoreId(collectionName, 'collectionName');
  const validDocId = assertValidFirestoreId(docId, 'docId');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeCollection = encodeURIComponent(validCollection);
  const safeDocId = encodeURIComponent(validDocId);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/${safeCollection}/${safeDocId}`;

  const res = await fetchWithTimeout(url, {
    headers: { 'Authorization': `Bearer ${token}` }
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Erro ao buscar documento no Firestore (${collectionName}/${docId}): ${err}`);
  }

  const data = await res.json();
  return fromFirestoreFields(data.fields);
}

/**
 * Set or replace any document in Firestore
 */
export async function setDocument(serviceAccountConfig, collectionName, docId, fieldsToSet, options = {}) {
  const validCollection = assertValidFirestoreId(collectionName, 'collectionName');
  const validDocId = assertValidFirestoreId(docId, 'docId');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeCollection = encodeURIComponent(validCollection);
  const safeDocId = encodeURIComponent(validDocId);

  const params = Object.keys(fieldsToSet)
    .filter(key => fieldsToSet[key] !== undefined)
    .map(key => `updateMask.fieldPaths=${encodeURIComponent(key)}`);

  if (options.exists === false) {
    params.push('currentDocument.exists=false');
  }

  const querySuffix = params.length > 0 ? `?${params.join('&')}` : '';
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/${safeCollection}/${safeDocId}${querySuffix}`;
  const firestoreFields = toFirestoreFields(expandDottedFields(fieldsToSet));

  const res = await fetchWithTimeout(url, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: firestoreFields })
  });

  if (!res.ok) {
    const err = await res.text();
    if (isFirestoreConflictResponse(res.status, err)) {
      const conflictErr = new Error(`Conflito de documento no Firestore (${collectionName}/${docId}): ${err}`);
      conflictErr.code = 'CONFLICT';
      throw conflictErr;
    }
    throw new Error(`Erro ao gravar documento no Firestore (${collectionName}/${docId}): ${err}`);
  }

  return await res.json();
}

/**
 * Atomically create a document only if it does not already exist (currentDocument.exists=false).
 * Returns { created: true, data } or { created: false, conflict: true }.
 */
export async function createDocumentOnce(serviceAccountConfig, collectionName, docId, fieldsToSet) {
  try {
    const data = await setDocument(serviceAccountConfig, collectionName, docId, fieldsToSet, { exists: false });
    return { created: true, conflict: false, data };
  } catch (err) {
    if (err?.code === 'CONFLICT') {
      return { created: false, conflict: true };
    }
    throw err;
  }
}

/**
 * Find user document by apiKeyHash (or legacy plaintext apiKey) using runQuery
 */
export async function findUserByApiKey(serviceAccountConfig, apiKey) {
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents:runQuery`;
  const keyHash = await sha256Hex(apiKey);

  for (const [fieldPath, value] of [['apiKeyHash', keyHash], ['apiKey', apiKey]]) {
    const query = {
      structuredQuery: {
        from: [{ collectionId: 'users' }],
        where: {
          fieldFilter: {
            field: { fieldPath },
            op: 'EQUAL',
            value: { stringValue: value }
          }
        },
        limit: 1
      }
    };

    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(query)
    });

    if (!res.ok) {
      const err = await res.text();
      console.warn(`[Firestore] Erro ao buscar usuário por ${fieldPath}: ${err}`);
      continue;
    }

    const results = await res.json();
    if (Array.isArray(results) && results.length > 0 && results[0].document) {
      const doc = results[0].document;
      const fields = fromFirestoreFields(doc.fields);
      const parts = doc.name.split('/');
      const uid = parts[parts.length - 1];
      return { uid, ...fields };
    }
  }
  return null;
}

/**
 * Delete any document from Firestore
 */
export async function deleteDocument(serviceAccountConfig, collectionName, docId) {
  const validCollection = assertValidFirestoreId(collectionName, 'collectionName');
  const validDocId = assertValidFirestoreId(docId, 'docId');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeCollection = encodeURIComponent(validCollection);
  const safeDocId = encodeURIComponent(validDocId);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/${safeCollection}/${safeDocId}`;

  return await fetchWithTimeout(url, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
}

/**
 * Delete a specific deck document
 */
export async function deleteDeckDocument(serviceAccountConfig, deckId) {
  const validDeckId = assertValidFirestoreId(deckId, 'deckId');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeDeckId = encodeURIComponent(validDeckId);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/decks/${safeDeckId}`;

  return await fetchWithTimeout(url, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
}

/**
 * Mark a share as deleted
 */
export async function markShareDeleted(serviceAccountConfig, shareSlug) {
  const validSlug = assertValidFirestoreId(shareSlug, 'shareSlug');
  const token = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = encodeURIComponent(serviceAccountConfig.project_id);
  const safeSlug = encodeURIComponent(validSlug);
  const url = `${FIRESTORE_BASE}/projects/${projectId}/databases/(default)/documents/shares/${safeSlug}`;

  // Mark as deleted: true so client can display "Este baralho foi apagado pelo proprietário"
  const firestoreFields = toFirestoreFields({
    deleted: true,
    deletedAt: Date.now()
  });

  return await fetchWithTimeout(`${url}?updateMask.fieldPaths=deleted&updateMask.fieldPaths=deletedAt`, {
    method: 'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ fields: firestoreFields })
  });
}

