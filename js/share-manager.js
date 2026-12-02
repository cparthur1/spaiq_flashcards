// SPDX-License-Identifier: GPL-2.0-only
/**
 * share-manager.js
 * Handles file sharing links and direct deep-linking into shared decks
 */

import { db, auth, signInWithGoogle, doc, getDoc, setDoc, updateDoc, onSnapshot } from './firebase-client.js';
import { appConfirm } from './dialogs.js';
import { openDeckInSlots, fixSlot, deleteSlot, getLocalSlots, saveLocalSlots, promptSlotSelectionForReplacement } from './slot-manager.js';
import { ROUTES, generateSecureId, escapeHtml, encodeStoragePayload } from './utils.js';
import { t } from './i18n.js';

const DELETED_NOTICE_KEY = 'flashcards_deleted_deck_notice';
const SHARED_LOADER_ID = 'shared-deck-loader';
let sharedSyncTimeouts = {};

export function showDeckLoader(customSubtitle = null) {
  const subtitle = customSubtitle || t('loading_deck_subtitle');
  let loader = document.getElementById(SHARED_LOADER_ID);
  if (!loader) {
    loader = document.createElement('div');
    loader.id = SHARED_LOADER_ID;
    loader.setAttribute('role', 'status');
    loader.setAttribute('aria-live', 'polite');
    loader.innerHTML = `
      <div class="shared-loader-card">
        <div class="shared-loader-stack" aria-hidden="true">
          <div class="shared-loader-mini-card card-back"></div>
          <div class="shared-loader-mini-card card-mid"></div>
          <div class="shared-loader-mini-card card-front">
            <span class="material-symbols-rounded">style</span>
          </div>
        </div>
        <h2 class="shared-loader-title">${escapeHtml(t('loading_deck_title'))}</h2>
        <p class="shared-loader-subtitle">${escapeHtml(subtitle)}</p>
        <div class="shared-loader-track" aria-hidden="true">
          <div class="shared-loader-bar"></div>
        </div>
      </div>
    `;
    document.body.appendChild(loader);
  } else {
    const subEl = loader.querySelector('.shared-loader-subtitle');
    if (subEl) subEl.textContent = subtitle;
  }
  loader.classList.remove('is-leaving');
  requestAnimationFrame(() => {
    loader.classList.add('is-visible');
  });
}

export function hideDeckLoader() {
  const loader = document.getElementById(SHARED_LOADER_ID);
  if (!loader) return;
  loader.classList.remove('is-visible');
  loader.classList.add('is-leaving');

  const removeEl = () => {
    if (loader.parentNode) loader.parentNode.removeChild(loader);
  };

  if (typeof loader.getAnimations === 'function' && loader.getAnimations().length === 0) {
    setTimeout(removeEl, 140);
    return;
  }
  loader.addEventListener('transitionend', removeEl, { once: true });
  setTimeout(removeEl, 280);
}

const showSharedDeckLoader = showDeckLoader;
const hideSharedDeckLoader = hideDeckLoader;

function isBrandNewUserBeforeImport() {
  if (localStorage.getItem('flashcards_tutorial_completed') === 'true') return false;
  if (
    localStorage.getItem('flashcardsSave') ||
    localStorage.getItem('flashcardsExam') ||
    localStorage.getItem('flashcardsNotebook') ||
    localStorage.getItem('flashcardsActiveMode') ||
    localStorage.getItem('flashcards_stats') ||
    localStorage.getItem('flashcardsStats') ||
    localStorage.getItem('flashcards_daily_streak')
  ) {
    return false;
  }
  const slotsRaw = localStorage.getItem('flashcards_slots_manifest');
  if (slotsRaw) {
    try {
      const parsed = JSON.parse(slotsRaw);
      if (parsed && Array.isArray(parsed.slots) && parsed.slots.length > 0) {
        return false;
      }
    } catch (e) {
      return false;
    }
  }
  return true;
}

/**
 * Automatically sync an edited/updated deck to its shared Firestore document.
 * Debounced to batch rapid card edits or deletions.
 */
function getSignedInGoogleUser() {
  const user = auth?.currentUser;
  if (!user || user.isAnonymous) return null;
  const hasGoogle = Array.isArray(user.providerData) && user.providerData.some(p => p?.providerId === 'google.com');
  return (hasGoogle || !user.providerData || user.providerData.length === 0) ? user : null;
}

async function ensureAuthenticatedShareUser() {
  const current = getSignedInGoogleUser();
  if (current) return current;

  const confirmed = await appConfirm(t('share_requires_login_prompt'));
  if (!confirmed) {
    const abortErr = new Error('Compartilhamento cancelado pelo usuário');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const signedIn = await signInWithGoogle();
  if (!signedIn || signedIn.isAnonymous) {
    const abortErr = new Error('Compartilhamento cancelado pelo usuário');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  return signedIn;
}

export async function syncSharedDeckToFirestore(shareSlug, deckData, title = null, debounceMs = 600) {
  if (!shareSlug || !deckData) return;
  const ownerUser = getSignedInGoogleUser();
  if (!ownerUser) return;

  const performSync = async () => {
    try {
      const currentOwner = getSignedInGoogleUser();
      if (!currentOwner) return;
      const shareDocRef = doc(db, 'shares', shareSlug);
      const cardCount = Array.isArray(deckData.allQuestions)
        ? deckData.allQuestions.length
        : (Array.isArray(deckData.cards) ? deckData.cards.length : (Array.isArray(deckData.questionsPool) ? deckData.questionsPool.length : 0));

      const payload = {
        ownerUid: currentOwner.uid,
        title: title || deckData.deckTitle || 'Baralho Compartilhado',
        cardCount,
        deckData,
        updatedAt: Date.now()
      };

      await setDoc(shareDocRef, payload, { merge: true });
    } catch (err) {
      console.warn(`[ShareManager] Erro ao sincronizar baralho compartilhado (${shareSlug}):`, err);
    }
  };

  if (debounceMs > 0) {
    if (sharedSyncTimeouts[shareSlug]) {
      clearTimeout(sharedSyncTimeouts[shareSlug]);
    }
    sharedSyncTimeouts[shareSlug] = setTimeout(performSync, debounceMs);
  } else {
    await performSync();
  }
}

/**
 * Share a deck to Firestore and return shareable link.
 * Available to all users (Pro and non-Pro).
 * Rule 1.1: If sharing the file, fix it on the slot without being overwritten.
 * If user is already using their 3 slots, prompts them which deck they want to delete/replace.
 */
export async function shareDeckToCloud(deckData, deckName = 'Baralho Compartilhado', slotIndex = null) {
  if (!deckData || !deckData.allQuestions || deckData.allQuestions.length === 0) {
    throw new Error('Baralho vazio não pode ser compartilhado');
  }

  const ownerUser = await ensureAuthenticatedShareUser();

  // Dedicated notebook sharing (does not use the 3 deck slots)
  if (deckName === 'Caderno') {
    let shareSlug = localStorage.getItem('flashcards_notebook_share_slug');
    const isNewNotebookShare = !shareSlug;
    if (!shareSlug) {
      shareSlug = generateSecureId('deck');
    }

    const shareDocRef = doc(db, 'shares', shareSlug);
    const notebookPayload = {
      shareSlug,
      ownerUid: ownerUser.uid,
      title: 'Caderno',
      cardCount: deckData.allQuestions.length,
      deckData,
      deleted: false,
      updatedAt: Date.now()
    };
    if (isNewNotebookShare) {
      notebookPayload.createdAt = Date.now();
    }
    await setDoc(shareDocRef, notebookPayload, { merge: true });

    localStorage.setItem('flashcards_notebook_share_slug', shareSlug);

    const origin = window.location.origin;
    const shareUrl = `${origin}/?share=${shareSlug}`;

    if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(shareUrl);
      } catch (e) {
        console.warn('Erro ao copiar para clipboard:', e);
      }
    }

    return { shareSlug, shareUrl, slotIndex: null };
  }

  // Regular Deck (or Exam mix)
  let currentSlots = getLocalSlots();
  let targetSlotIndex = (slotIndex !== null && slotIndex >= 0 && slotIndex < currentSlots.length && currentSlots[slotIndex]?.deckData) ? slotIndex : null;

  // Check if this deck is already present in one of the slots
  if (targetSlotIndex === null) {
    const matchIdx = currentSlots.findIndex(s => s && s.deckData && (
      (deckData.deckId && s.deckId === deckData.deckId) ||
      (s.shareSlug && deckData.shareSlug && s.shareSlug === deckData.shareSlug) ||
      (s.title === deckName && s.cardCount === deckData.allQuestions.length)
    ));
    if (matchIdx !== -1) {
      targetSlotIndex = matchIdx;
    }
  }

  // If the deck is NOT in any slot yet, we must assign it to a slot
  if (targetSlotIndex === null) {
    const occupiedCount = currentSlots.filter(s => s && s.deckData && s.cardCount > 0).length;

    if (occupiedCount >= 3) {
      // User is already using all 3 slots! Prompt user which slot they want to delete/replace.
      const chosenSlot = await promptSlotSelectionForReplacement({
        newDeckTitle: deckName,
        newCardCount: deckData.allQuestions.length,
        action: 'share'
      });

      if (chosenSlot === null) {
        const abortErr = new Error('Compartilhamento cancelado pelo usuário');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      deleteSlot(chosenSlot);
      targetSlotIndex = chosenSlot;
    } else {
      // There is an available empty slot
      const emptyIdx = currentSlots.findIndex(s => !s || !s.deckData || s.cardCount === 0);
      targetSlotIndex = emptyIdx !== -1 ? emptyIdx : 0;
    }
  }

  // Reload current slots in case deleteSlot modified them
  currentSlots = getLocalSlots();

  let shareSlug = currentSlots[targetSlotIndex]?.shareSlug || deckData.shareSlug || null;
  const isNewShare = !shareSlug;
  if (!shareSlug) {
    shareSlug = generateSecureId('deck');
  }

  const isExam = Boolean(deckData.decks && Array.isArray(deckData.decks));
  const newDeckId = deckData.deckId || (isExam ? `exam_${Date.now()}` : `deck_${Date.now()}`);
  deckData.deckId = newDeckId;

  // Update target slot with new or updated deck and fix it
  currentSlots[targetSlotIndex] = {
    slotIndex: targetSlotIndex,
    deckId: newDeckId,
    shareSlug,
    isShareOwner: true,
    isSharedImport: false,
    title: deckName,
    cardCount: deckData.allQuestions.length,
    isFixed: true,
    isCurrent: true,
    isExam,
    mode: isExam ? 'exam' : 'normal',
    deckData,
    updatedAt: Date.now()
  };

  currentSlots.forEach((s, idx) => {
    s.isCurrent = (idx === targetSlotIndex);
  });

  localStorage.removeItem(`flashcards_slot_${targetSlotIndex}_deleted_at`);
  saveLocalSlots(currentSlots);

  // Write/update the Firestore share document (preserve immutable createdAt on updates)
  const shareDocRef = doc(db, 'shares', shareSlug);
  const sharePayload = {
    shareSlug,
    ownerUid: ownerUser.uid,
    title: deckName,
    cardCount: deckData.allQuestions.length,
    deckData,
    deleted: false,
    updatedAt: Date.now()
  };
  if (isNewShare) {
    sharePayload.createdAt = Date.now();
  }
  await setDoc(shareDocRef, sharePayload, { merge: true });

  // Sync to cloud if user is Pro
  try {
    const { syncSlotsToCloud } = await import('./slot-manager.js');
    syncSlotsToCloud();
  } catch (e) {}

  const origin = window.location.origin;
  const shareUrl = `${origin}/?share=${shareSlug}`;

  // Attempt clipboard copy
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch (e) {
      console.warn('Erro ao copiar para clipboard:', e);
    }
  }

  return { shareSlug, shareUrl, slotIndex: targetSlotIndex };
}

/**
 * Mark a shared deck as deleted in Firestore
 */
export async function deleteSharedDeck(shareSlug) {
  if (!shareSlug) return;
  const ownerUser = getSignedInGoogleUser();
  if (!ownerUser) return;
  try {
    const shareDocRef = doc(db, 'shares', shareSlug);
    await updateDoc(shareDocRef, {
      deleted: true,
      deletedAt: Date.now()
    });
  } catch (err) {
    console.warn('Erro ao marcar baralho compartilhado como apagado:', err);
  }
}

/**
 * Check if current URL contains ?share= and load the deck directly.
 * If deck is deleted, redirect to home and display notification.
 */
export async function checkAndLoadSharedDeck() {
  const urlParams = new URLSearchParams(window.location.search);
  const shareSlug = urlParams.get('share');
  if (!shareSlug) {
    // Check if there is a pending deletion notice from a previous redirect
    checkPendingDeletionNotice();
    return false;
  }

  showSharedDeckLoader();

  try {
    const shareDocRef = doc(db, 'shares', shareSlug);
    const snap = await getDoc(shareDocRef);

    if (snap.exists()) {
      const shareData = snap.data();

      // Check if creator deleted this shared deck
      if (shareData.deleted === true) {
        hideSharedDeckLoader();
        handleDeletedDeckRedirect();
        return true;
      }

      const deckData = shareData.deckData && typeof shareData.deckData === 'object'
        ? { ...shareData.deckData }
        : shareData.deckData;
      const title = shareData.title || 'Baralho Compartilhado';
      const isExam = Boolean(shareData.isExam || (deckData && deckData.decks && Array.isArray(deckData.decks)));

      // If user already had this shared deck loaded in an existing slot, update it in place
      const existingSlots = getLocalSlots();
      const existingIdx = existingSlots.findIndex(s => s.shareSlug === shareSlug);
      let targetSlot = existingIdx !== -1 ? existingIdx : null;

      // Always give a new shared import its own local deckId so it never collides with the creator's Firestore decks/{deckId}
      if (deckData && typeof deckData === 'object') {
        if (existingIdx !== -1 && existingSlots[existingIdx]?.deckId) {
          deckData.deckId = existingSlots[existingIdx].deckId;
        } else {
          deckData.deckId = isExam ? generateSecureId('exam') : generateSecureId('deck');
        }
      }

      if (targetSlot === null) {
        const allThreeShared = existingSlots.length === 3 && existingSlots.every(s => s && s.deckData && s.cardCount > 0 && (s.shareSlug || s.isFixed));
        if (allThreeShared) {
          hideSharedDeckLoader();
          const chosen = await promptSlotSelectionForReplacement({
            newDeckTitle: title,
            newCardCount: (deckData.allQuestions || []).length,
            action: 'import'
          });
          if (chosen === null) {
            const cleanUrl = window.location.pathname;
            window.history.replaceState({}, document.title, cleanUrl);
            return false;
          }
          showSharedDeckLoader();
          deleteSlot(chosen);
          targetSlot = chosen;
        }
      }

      // Detect new user BEFORE openDeckInSlots writes localStorage keys
      const isNewUser = isBrandNewUserBeforeImport();
      if (isNewUser) {
        sessionStorage.setItem('flashcards_shared_new_user_tutorial', 'true');
        localStorage.setItem('flashcards_tutorial_step', 'SHARED_ASK');
      }

      // Load into slots and fix it
      const slotIdx = await openDeckInSlots(deckData, title, isExam ? 'exam' : 'normal', targetSlot);
      fixSlot(slotIdx, true);
      const slots = getLocalSlots();
      if (slots[slotIdx]) {
        slots[slotIdx].shareSlug = shareSlug;
        slots[slotIdx].isSharedImport = true;
        slots[slotIdx].isShareOwner = false;
        slots[slotIdx].updatedAt = shareData.updatedAt || Date.now();
        saveLocalSlots(slots);
        subscribeToSharedDeck(shareSlug);
      }

      // Clean the query string from URL without reloading
      const cleanUrl = window.location.pathname;
      window.history.replaceState({}, document.title, cleanUrl);

      // Redirect directly into game
      if (!window.location.pathname.includes('game.html')) {
        window.location.href = ROUTES.GAME;
        return true;
      }

      // Already on game.html: dismiss loader and let initGame() load the imported deck
      hideSharedDeckLoader();
      return false;
    } else {
      hideSharedDeckLoader();
      handleDeletedDeckRedirect();
      return true;
    }
  } catch (err) {
    console.error('Erro ao carregar baralho compartilhado:', err);
    hideSharedDeckLoader();
    handleDeletedDeckRedirect();
    return true;
  }
}

/**
 * Check in background if imported shared slots have an updated version in Firestore.
 * If owner made edits or deletions, keep local slot synchronized!
 */
export async function checkAndUpdateSharedSlots() {
  try {
    const slots = getLocalSlots();
    let hasChanges = false;

    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (slot?.shareSlug && slot?.isSharedImport) {
        try {
          const shareDocRef = doc(db, 'shares', slot.shareSlug);
          const snap = await getDoc(shareDocRef);
          if (snap.exists()) {
            const data = snap.data();
            if (data.deleted === true) {
              // Owner deleted shared deck; clear local slot
              slots[i] = {
                title: null,
                cardCount: 0,
                deckData: null,
                isCurrent: false,
                isFixed: false,
                isExam: false,
                mode: 'normal',
                shareSlug: null,
                isShareOwner: false,
                isSharedImport: false,
                deletedAt: Date.now(),
                updatedAt: Date.now()
              };
              hasChanges = true;
            } else if (data.updatedAt && data.updatedAt > (slot.updatedAt || 0) && data.deckData) {
              // Fresh cards or edits available!
              slot.deckData = data.deckData;
              slot.title = data.title || slot.title;
              slot.cardCount = data.cardCount || (data.deckData.allQuestions || []).length;
              slot.updatedAt = data.updatedAt;
              hasChanges = true;

              // If this slot is currently being studied, update active save too
              if (slot.isCurrent) {
                const activeMode = localStorage.getItem('flashcardsActiveMode') || 'normal';
                if (activeMode === 'normal' && !slot.isExam) {
                  localStorage.setItem('flashcardsSave', encodeStoragePayload(data.deckData));
                } else if (activeMode === 'exam' && slot.isExam) {
                  localStorage.setItem('flashcardsExam', encodeStoragePayload(data.deckData));
                }
              }
            }
          }
        } catch (e) {
          console.warn(`[ShareManager] Falha ao verificar atualização para slot ${i}:`, e);
        }
      }
    }

    if (hasChanges) {
      saveLocalSlots(slots);
      try {
        window.dispatchEvent(new CustomEvent('flashcards:sync-updated', { detail: { hasSlotChanges: true } }));
      } catch (e) {}
    }
  } catch (err) {
    console.warn('[ShareManager] Erro em checkAndUpdateSharedSlots:', err);
  }
}

const activeShareListeners = new Map();

/**
 * Real-time listener (onSnapshot) for a shared deck document in Firestore.
 * When owner updates/edits/deletes cards, any active viewer receives the changes live!
 */
export function subscribeToSharedDeck(shareSlug, onUpdateCallback = null) {
  if (!shareSlug || activeShareListeners.has(shareSlug)) return;

  try {
    const shareDocRef = doc(db, 'shares', shareSlug);
    const unsubscribe = onSnapshot(shareDocRef, (snap) => {
      // Ignore local optimistic writes
      if (snap.metadata?.hasPendingWrites) return;

      if (!snap.exists()) {
        handleDeletedDeckRedirect();
        return;
      }

      const shareData = snap.data();
      if (shareData.deleted === true) {
        handleDeletedDeckRedirect();
        return;
      }

      if (shareData.deckData) {
        const slots = getLocalSlots();
        let slotUpdated = false;
        let isCurrentSession = false;

        for (let i = 0; i < slots.length; i++) {
          if (slots[i]?.shareSlug === shareSlug && slots[i]?.isSharedImport) {
            // Only update if remote is newer
            if ((shareData.updatedAt || 0) >= (slots[i].updatedAt || 0)) {
              slots[i].deckData = shareData.deckData;
              slots[i].title = shareData.title || slots[i].title;
              slots[i].cardCount = shareData.cardCount || (shareData.deckData.allQuestions || []).length;
              slots[i].updatedAt = shareData.updatedAt || Date.now();
              slotUpdated = true;

              if (slots[i].isCurrent) {
                isCurrentSession = true;
                const activeMode = localStorage.getItem('flashcardsActiveMode') || 'normal';
                if (activeMode === 'normal' && !slots[i].isExam) {
                  localStorage.setItem('flashcardsSave', encodeStoragePayload(shareData.deckData));
                } else if (activeMode === 'exam' && slots[i].isExam) {
                  localStorage.setItem('flashcardsExam', encodeStoragePayload(shareData.deckData));
                }
              }
            }
          }
        }

        if (slotUpdated) {
          saveLocalSlots(slots);
        }

        if (onUpdateCallback) {
          onUpdateCallback(shareData);
        }

        try {
          window.dispatchEvent(new CustomEvent('flashcards:sync-updated', {
            detail: {
              hasSlotChanges: slotUpdated,
              hasDeckChanges: isCurrentSession,
              shareSlug,
              deckData: shareData.deckData,
              title: shareData.title,
              source: 'realtime-shared-deck'
            }
          }));
        } catch (e) {}
      }
    }, (err) => {
      console.warn(`[ShareManager] Realtime listener error for share (${shareSlug}):`, err);
    });

    activeShareListeners.set(shareSlug, unsubscribe);
  } catch (err) {
    console.warn(`[ShareManager] Failed to subscribe to share (${shareSlug}):`, err);
  }
}

/**
 * Subscribe to real-time updates for all imported shared decks currently in slots.
 */
export function subscribeToAllSharedSlots() {
  const slots = getLocalSlots();
  for (const slot of slots) {
    if (slot?.shareSlug && slot?.isSharedImport) {
      subscribeToSharedDeck(slot.shareSlug);
    }
  }
}

function handleDeletedDeckRedirect() {
  sessionStorage.setItem(DELETED_NOTICE_KEY, encodeStoragePayload(t('shared_deck_deleted')));
  const cleanUrl = window.location.pathname;
  window.history.replaceState({}, document.title, cleanUrl);

  if (window.location.pathname.includes('game.html')) {
    window.location.href = ROUTES.HOME;
  } else {
    checkPendingDeletionNotice();
  }
}

function checkPendingDeletionNotice() {
  const notice = sessionStorage.getItem(DELETED_NOTICE_KEY);
  if (notice) {
    sessionStorage.removeItem(DELETED_NOTICE_KEY);
    showDeletedNoticePill(notice);
  }
}

function showDeletedNoticePill(message) {
  const pill = document.createElement('div');
  pill.className = 'fixed top-6 left-1/2 -translate-x-1/2 z-[200] bg-red-600 text-white px-5 py-3 rounded-2xl shadow-xl flex items-center gap-2.5 text-sm font-bold animate-fadeIn transition-all';
  pill.innerHTML = `
    <span class="material-symbols-rounded text-xl">delete_forever</span>
    <span>${escapeHtml(message || '')}</span>
  `;
  document.body.appendChild(pill);
  setTimeout(() => {
    pill.style.opacity = '0';
    pill.style.transform = 'translate(-50%, -20px)';
    setTimeout(() => pill.remove(), 400);
  }, 5000);
}

/**
 * Display a Material Design 3 dialog when a deck or notebook is shared.
 * Follows M3 Dialog specs: rounded-[28px], elevation, M3 tokens, copy button with feedback.
 *
 * @param {Object} options
 * @param {string} options.shareUrl - The full URL to share
 * @param {string} [options.title] - Deck or notebook title
 * @param {boolean} [options.isNotebook] - Whether sharing the notebook
 */
export function showShareSuccessDialog({ shareUrl, title = 'Baralho Compartilhado', isNotebook = false } = {}) {
  const existing = document.getElementById('m3-share-dialog');
  if (existing) existing.remove();

  const safeTitle = escapeHtml(title || (isNotebook ? t('notebook') : t('deck_default_title')));
  const dialogTitle = isNotebook ? t('notebook_shared_dialog_title') : t('deck_shared_dialog_title');
  const dialogSubtitle = isNotebook ? t('notebook_shared_dialog_subtitle') : t('deck_shared_dialog_subtitle');

  const dialog = document.createElement('div');
  dialog.id = 'm3-share-dialog';
  dialog.className = 'fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-4 bg-black/60 opacity-0 transition-opacity duration-200';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'm3-share-dialog-title');

  dialog.innerHTML = `
    <div class="m3-dialog-card w-full max-w-md bg-[var(--md-sys-color-surface-container-lowest,#ffffff)] text-[var(--md-sys-color-on-surface,#1e293b)] rounded-[28px] shadow-2xl border border-[var(--md-sys-color-outline-variant,#cbd5e1)] p-5 sm:p-6 space-y-4 transform scale-95 transition-transform duration-200 flex flex-col">
      <!-- Header -->
      <div class="flex items-center gap-3">
        <div class="w-12 h-12 rounded-2xl bg-blue-50 text-[#3b82f7] flex items-center justify-center shrink-0 border border-blue-200/60 shadow-xs">
          <span class="material-symbols-rounded text-2xl">share</span>
        </div>
        <div class="min-w-0 flex-1">
          <h3 id="m3-share-dialog-title" class="font-bold text-lg text-[var(--md-sys-color-on-surface,#0f172a)] truncate leading-tight">
            ${escapeHtml(dialogTitle)}
          </h3>
          <p class="text-xs text-[var(--md-sys-color-on-surface-variant,#64748b)] mt-0.5 truncate">
            ${safeTitle}
          </p>
        </div>
      </div>

      <!-- Description -->
      <p class="text-xs text-[var(--md-sys-color-on-surface-variant,#475569)] leading-relaxed">
        ${escapeHtml(dialogSubtitle)}
      </p>

      <!-- URL Input & Copy Action -->
      <div class="flex items-center gap-1.5 p-1 pl-3 bg-[var(--md-sys-color-surface-container-low,#f8fafc)] border border-[var(--md-sys-color-outline-variant,#cbd5e1)] rounded-xl">
        <input type="text" id="m3-share-url-input" readonly value="${escapeHtml(shareUrl)}"
          class="text-xs font-mono text-[var(--md-sys-color-on-surface,#1e293b)] flex-1 bg-transparent border-none outline-none select-all truncate"
          aria-label="${t('copy_link')}" />
        <button type="button" id="m3-share-copy-btn"
          class="px-3.5 py-1.5 rounded-lg bg-[#3b82f7] hover:bg-blue-600 active:bg-blue-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer shrink-0">
          <span class="material-symbols-rounded text-base" id="m3-share-copy-icon">content_copy</span>
          <span id="m3-share-copy-text">${t('copy_link')}</span>
        </button>
      </div>

      <!-- Pin & Sync Notice -->
      <div class="flex items-start gap-2.5 p-2.5 rounded-xl bg-blue-50/70 border border-blue-200/60 text-xs text-blue-900 leading-relaxed">
        <span class="material-symbols-rounded text-base text-[#3b82f7] shrink-0 mt-0.5">lock</span>
        <span class="text-[11px]">${t('deck_pinned_sync_notice')}</span>
      </div>

      <!-- Footer Action -->
      <div class="pt-1 flex justify-end">
        <button type="button" id="m3-share-close-btn"
          class="w-full sm:w-auto px-5 py-2.5 rounded-full bg-[var(--md-sys-color-surface-container-high,#f1f5f9)] hover:bg-slate-200 active:bg-slate-300 text-slate-800 font-bold text-xs transition cursor-pointer text-center">
          ${t('close_button_label')}
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(dialog);
  requestAnimationFrame(() => {
    dialog.classList.remove('opacity-0');
    dialog.querySelector('.m3-dialog-card')?.classList.remove('scale-95');
  });

  // Copy Action
  const copyBtn = dialog.querySelector('#m3-share-copy-btn');
  const copyText = dialog.querySelector('#m3-share-copy-text');
  const copyIcon = dialog.querySelector('#m3-share-copy-icon');
  const urlInput = dialog.querySelector('#m3-share-url-input');

  const performCopy = async () => {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        urlInput.select();
        document.execCommand('copy');
      }
      copyBtn.classList.remove('bg-[#3b82f7]', 'hover:bg-blue-600');
      copyBtn.classList.add('bg-emerald-600', 'hover:bg-emerald-700');
      copyIcon.textContent = 'check';
      copyText.textContent = t('copied_button_label');
      setTimeout(() => {
        copyBtn.classList.remove('bg-emerald-600', 'hover:bg-emerald-700');
        copyBtn.classList.add('bg-[#3b82f7]', 'hover:bg-blue-600');
        copyIcon.textContent = 'content_copy';
        copyText.textContent = t('copy_link');
      }, 2500);
    } catch (e) {
      urlInput.select();
    }
  };

  copyBtn.addEventListener('click', performCopy);
  urlInput.addEventListener('click', () => urlInput.select());

  // Close handlers with GPU-composited exit & guaranteed keydown cleanup
  const closeBtn = dialog.querySelector('#m3-share-close-btn');
  let onKeyDown = null;
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    if (onKeyDown) {
      window.removeEventListener('keydown', onKeyDown);
      onKeyDown = null;
    }
    dialog.classList.add('opacity-0');
    dialog.querySelector('.m3-dialog-card')?.classList.add('scale-95');
    setTimeout(() => dialog.remove(), 200);
  };

  closeBtn.addEventListener('click', close);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });

  onKeyDown = (e) => {
    if (e.key === 'Escape') {
      close();
    }
  };
  window.addEventListener('keydown', onKeyDown);
}

