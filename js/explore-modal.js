// SPDX-License-Identifier: GPL-2.0-only
/**
 * explore-modal.js
 * Universal "Explorar arquivos" Modal (Material Design 3 Expressive)
 * Used across index.html and pages/game.html
 */

import { auth, signInWithGoogle, onAuthChange, getCurrentUserToken } from './firebase-client.js';
import {
  getLocalSlots,
  saveLocalSlots,
  getNotebookSlotData,
  openDeckInSlots,
  deleteSlot,
  fixSlot,
  clearNotebookSlot,
  importNotebookBackupData,
  loadSlotsFromCloud,
  clearUserLocalSessionData
} from './slot-manager.js';
import { shareDeckToCloud, subscribeToAllSharedSlots, showShareSuccessDialog } from './share-manager.js';
import { getUserStatus, verifyPaymentStatus, createExtraDeckCheckoutSession, BACKEND_URL } from './backend-api.js';
import { triggerProUnlockCelebration } from './engine/pro-unlock-celebration.js';
import {
  openPaymentConfirmation,
  updatePaymentConfirmation,
  closePaymentConfirmation,
  formatConfirmationTime,
  waitAtLeast
} from './payment-confirmation.js';
import { ROUTES, shuffleArray, escapeHtml, sanitizeImageUrl, encodeStoragePayload, openModalWithMotion, closeModalWithMotion, buildGoogleProChipHtml, buildGoogleProfileAvatarHtml } from './utils.js';
import { t, applyTranslations } from './i18n.js';
import { appAlert, appConfirm } from './dialogs.js';

let modalInitialized = false;
let currentUser = null;
let userProStatus = null;
let selectedProPlan = 'pro_18m';
let activeStripeCheckoutForm = null;
let stripeMountSeq = 0;
let activeCheckoutSessionId = null;
let mountedProPlan = null;

export function isLifetime(user = (currentUser || auth.currentUser), status = null) {
  if (!user) return false;
  let currentStatus = status || (userProStatus && (!userProStatus.uid || userProStatus.uid === user.uid) ? userProStatus : null);
  if (!currentStatus) {
    try {
      const cached = localStorage.getItem(`spaiq_pro_cache_${user.uid}`);
      if (cached) currentStatus = JSON.parse(cached);
    } catch (e) {}
  }
  if (currentStatus && (!currentStatus.uid || currentStatus.uid === user.uid)) {
    return Boolean(currentStatus.isLifetimePro || currentStatus.proSource === 'whitelist');
  }
  return false;
}

export function isUserPro(user = (currentUser || auth.currentUser), status = userProStatus) {
  if (!user) return false;
  if (user.pro === true) return true;

  let currentStatus = status;
  if (!currentStatus || (currentStatus.uid && currentStatus.uid !== user.uid)) {
    try {
      const cached = localStorage.getItem(`spaiq_pro_cache_${user.uid}`);
      if (cached) {
        currentStatus = JSON.parse(cached);
      }
    } catch (e) {}
  }

  if (currentStatus && (!currentStatus.uid || currentStatus.uid === user.uid)) {
    return Boolean(currentStatus.isPro || currentStatus.isLifetimePro || currentStatus.subscription?.status === 'active');
  }
  return false;
}

/**
 * Formats a Clube CAMBLU tier slug into a localized display name.
 */
export function getCambluTierLabel(tier) {
  const key = `camblu_tier_${String(tier || '').trim().toLowerCase()}`;
  const translated = t(key);
  return translated !== key ? translated : 'Raro';
}

/**
 * Returns current loaded user status (with localStorage cache fallback)
 */
export function getUserProStatus(user = (currentUser || auth.currentUser)) {
  if (userProStatus && (!user || !userProStatus.uid || userProStatus.uid === user.uid)) {
    return userProStatus;
  }
  if (user) {
    try {
      const cached = localStorage.getItem(`spaiq_pro_cache_${user.uid}`);
      if (cached) return JSON.parse(cached);
    } catch (e) {}
  }
  return userProStatus;
}

/**
 * Refreshes Pro status from backend for a specific user
 */
export async function refreshUserProStatus(user = (currentUser || auth.currentUser), forceTokenRefresh = false) {
  if (!user) {
    userProStatus = null;
    return null;
  }
  if (forceTokenRefresh && typeof user.getIdToken === 'function') {
    await user.getIdToken(true).catch(() => {});
  }
  let previousCached = null;
  try {
    const rawPrev = localStorage.getItem(`spaiq_pro_cache_${user.uid}`);
    if (rawPrev) previousCached = JSON.parse(rawPrev);
  } catch (e) {}

  const fetchedStatus = await getUserStatus().catch(() => null);
  if (fetchedStatus) {
    // Self-heal: if browser cache previously held leaked Pro data from another email/whitelist, wipe local session data
    if (
      previousCached?.isPro &&
      !fetchedStatus.isPro &&
      (previousCached.proSource === 'whitelist' ||
        (previousCached.email && user.email && previousCached.email.toLowerCase().trim() !== user.email.toLowerCase().trim()))
    ) {
      clearUserLocalSessionData();
    }
    userProStatus = { ...fetchedStatus, uid: user.uid };
    try { localStorage.setItem(`spaiq_pro_cache_${user.uid}`, encodeStoragePayload(userProStatus)); } catch (e) {}
    // Keep Firebase Auth ID token custom claim (`pro`) in sync for Pro-gated Firestore security rules
    if (typeof user.getIdTokenResult === 'function' && typeof user.getIdToken === 'function') {
      try {
        const tokenResult = await user.getIdTokenResult();
        const tokenHasPro = tokenResult?.claims?.pro === true;
        if (tokenHasPro !== Boolean(fetchedStatus.isPro)) {
          await user.getIdToken(true);
        }
      } catch (e) {}
    }
  } else {
    if (previousCached) userProStatus = previousCached;
  }
  if (userProStatus?.freeAiDeckUsed) {
    localStorage.setItem('spaiq_free_ai_deck_used', 'true');
  }
  window.dispatchEvent(new CustomEvent('flashcards:pro-updated', { detail: userProStatus }));
  return userProStatus;
}

/**
 * Initializes the Explore Files modal
 */
export function initExploreModal() {
  if (modalInitialized) return;
  modalInitialized = true;

  injectModalHtml();
  attachModalEventListeners();

  // Listen to cross-device sync updates
  window.addEventListener('flashcards:sync-updated', () => {
    renderDeckSlots();
    renderNotebookSlot();
  });

  // Listen to Pro status updates
  window.addEventListener('flashcards:pro-updated', () => {
    renderAuthHeader();
    const proModal = document.getElementById('pro-subscription-modal');
    if (proModal && !proModal.classList.contains('hidden')) {
      renderProModalContent();
    }
  });

  // Listen to language changes
  window.addEventListener('flashcards:language-change', () => {
    const wrapper = document.getElementById('explore-modal-wrapper');
    if (wrapper) applyTranslations(wrapper);
    updateProPlanDisplay();
    renderDeckSlots();
    renderNotebookSlot();
  });

  // Listen to Auth State
  let handlingSessionId = false;
  const getProPlanMeta = (plan) => {
    const isMonthly = plan === 'pro_monthly';
    return {
      itemLabel: isMonthly ? t('dw_item_pro_monthly') : t('dw_item_pro_18m'),
      amountText: isMonthly ? t('dw_amount_pro_monthly') : t('dw_amount_pro_18m')
    };
  };

  const runSessionVerification = async (sessionId, activeUser) => {
    const waitStart = Date.now();
    openPaymentConfirmation({
      phase: 'waiting',
      avatarIcon: 'workspace_premium',
      subject: 'Spaiq Flashcards',
      amountText: '',
      rows: [
        { label: t('dw_row_item'), value: 'Stripe' },
        { label: t('dw_row_status'), value: t('dw_status_pending') }
      ],
      statusLabel: t('dw_verifying_payment')
    });

    try {
      const verifyResult = await verifyPaymentStatus(sessionId);
      await waitAtLeast(waitStart, 1250);

      if (verifyResult?.type === 'extra_deck' || verifyResult?.extraGenerations) {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('session_id');
        window.history.replaceState({}, document.title, cleanUrl.toString());

        const resolvedUser = activeUser || currentUser;
        let totalExtrasDisplay = Number(localStorage.getItem('spaiq_extra_generations') || 0);
        if (resolvedUser) {
          await refreshUserProStatus(resolvedUser, true);
          totalExtrasDisplay = Number(userProStatus?.extraGenerations ?? totalExtrasDisplay);
        } else if (verifyResult.paid !== false && !verifyResult.alreadyClaimed) {
          totalExtrasDisplay += 1;
          localStorage.setItem('spaiq_extra_generations', String(totalExtrasDisplay));
        }

        if (verifyResult.alreadyClaimed && !resolvedUser) {
          closePaymentConfirmation();
          return;
        }

        try {
          window.dispatchEvent(new CustomEvent('flashcards:pro-updated', { detail: { extraGenerations: totalExtrasDisplay } }));
        } catch (e) {}

        const extraAmount = isUserPro(resolvedUser, userProStatus)
          ? t('dw_amount_extra_deck_pro')
          : t('dw_amount_extra_deck');
        const isGeneratePage = typeof window !== 'undefined' && window.location.pathname.includes('generate');

        updatePaymentConfirmation({
          phase: 'confirmed',
          avatarIcon: 'auto_awesome',
          subject: 'Spaiq Flashcards',
          amountText: extraAmount,
          rows: [
            { label: t('dw_row_item'), value: t('dw_item_extra_deck') },
            { label: t('dw_row_status'), value: t('dw_status_pending') }
          ],
          confirmedRow: { label: t('dw_row_time'), value: formatConfirmationTime() },
          doneLabel: t('dw_generate_now'),
          onDone: () => {
            if (isGeneratePage) {
              try {
                window.__extraDeckJustPaid = true;
                window.dispatchEvent(new CustomEvent('flashcards:extra-deck-paid', { detail: { verifyResult } }));
              } catch (e) {}
            } else {
              window.location.href = '/pages/generate.html?open_ai_modal=true';
            }
          }
        });
        return;
      }

      if (verifyResult?.isPro) {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('session_id');
        window.history.replaceState({}, document.title, cleanUrl.toString());

        const resolvedUser = activeUser || currentUser;
        if (resolvedUser) {
          const status = await refreshUserProStatus(resolvedUser, true);
          const planMeta = getProPlanMeta(status?.subscription?.plan || verifyResult?.plan || selectedProPlan);
          updatePaymentConfirmation({
            phase: 'confirmed',
            avatarIcon: 'workspace_premium',
            subject: 'Spaiq Flashcards',
            amountText: planMeta.amountText,
            rows: [
              { label: t('dw_row_item'), value: planMeta.itemLabel },
              { label: t('dw_row_status'), value: t('dw_status_pending') }
            ],
            confirmedRow: { label: t('dw_row_time'), value: formatConfirmationTime() },
            doneLabel: t('dw_done'),
            onDone: () => {
              closeProModal();
              try {
                window.__extraDeckJustPaid = true;
                window.dispatchEvent(new CustomEvent('flashcards:extra-deck-paid', { detail: { verifyResult } }));
              } catch (e) {}
            }
          });
        } else {
          const planMeta = getProPlanMeta(verifyResult?.plan || selectedProPlan);
          updatePaymentConfirmation({
            phase: 'confirmed',
            avatarIcon: 'workspace_premium',
            subject: 'Spaiq Flashcards',
            amountText: planMeta.amountText,
            rows: [
              { label: t('dw_row_item'), value: planMeta.itemLabel },
              { label: t('dw_row_status'), value: t('dw_status_pending') }
            ],
            confirmedRow: { label: t('dw_row_status'), value: t('dw_status_login_needed') },
            doneLabel: t('dw_sign_in_link'),
            onDone: () => {
              if (typeof window.flashcardsOpenAccountModal === 'function') {
                window.flashcardsOpenAccountModal();
              }
            }
          });
        }
        return;
      }

      updatePaymentConfirmation({
        phase: 'error',
        errorMessage: t('dw_verify_not_ready'),
        onConfirm: () => {
          runSessionVerification(sessionId, currentUser || activeUser);
        },
        onClose: () => {
          const cleanUrl = new URL(window.location.href);
          cleanUrl.searchParams.delete('session_id');
          window.history.replaceState({}, document.title, cleanUrl.toString());
        }
      });
    } catch (err) {
      console.warn('[Stripe Return] Erro ao verificar pagamento após retorno:', err);
      await waitAtLeast(waitStart, 1000);
      updatePaymentConfirmation({
        phase: 'error',
        errorMessage: err?.message || t('dw_verify_not_ready'),
        onConfirm: () => {
          runSessionVerification(sessionId, currentUser || activeUser);
        }
      });
    }
  };

  onAuthChange(async (user) => {
    const prevUid = currentUser?.uid;
    currentUser = user;

    const urlParams = (typeof window !== 'undefined' && window.location) ? new URLSearchParams(window.location.search) : null;
    const sessionId = urlParams ? urlParams.get('session_id') : null;

    if (sessionId && !handlingSessionId) {
      handlingSessionId = true;
      await runSessionVerification(sessionId, user);
    }

    if (user) {
      let prevStoredUid = null;
      try {
        prevStoredUid = localStorage.getItem('spaiq_active_uid');
      } catch (e) {}

      // If a different account was previously active on this browser, wipe its local data before loading this account
      if (prevStoredUid && prevStoredUid !== user.uid) {
        clearUserLocalSessionData();
      }
      try {
        localStorage.setItem('spaiq_active_uid', user.uid);
      } catch (e) {}

      if (prevUid !== user.uid) {
        userProStatus = getUserProStatus(user);
      }
      try {
        await refreshUserProStatus(user);
        if (isUserPro(user)) {
          await loadSlotsFromCloud();
        } else {
          // Ensure non-Pro users never retain stale Pro cache
          try {
            if (userProStatus && !userProStatus.isPro) {
              localStorage.removeItem(`spaiq_pro_cache_${user.uid}`);
            }
          } catch (e) {}
        }
      } catch (e) {
        console.warn('Erro ao atualizar dados Pro do usuário:', e);
      }
    } else {
      userProStatus = null;
      if (prevUid) {
        clearUserLocalSessionData();
      }
    }
    renderModalContent();
  });
}

/**
 * Open the Explore Files modal
 */
export function openExploreModal() {
  initExploreModal();
  subscribeToAllSharedSlots();
  renderModalContent();
  const modal = document.getElementById('explore-modal');
  if (modal) {
    openModalWithMotion(modal, { displayClass: 'flex' });
  }
  if (isUserPro()) {
    loadSlotsFromCloud().then(hasChanges => {
      if (hasChanges) {
        renderModalContent();
      }
    }).catch(() => {});
  }
}

/**
 * Close the Explore Files modal
 */
export function closeExploreModal() {
  const modal = document.getElementById('explore-modal');
  if (modal) {
    closeModalWithMotion(modal, { removeDisplayClass: 'flex' });
  }
}

/**
 * Open Pro Subscription Dialog
 */
export function openProModal() {
  initExploreModal();
  renderProModalContent();
  const proModal = document.getElementById('pro-subscription-modal');
  if (proModal) {
    openModalWithMotion(proModal, { displayClass: 'flex' });
  }
}

let paymentPollingInterval = null;

function destroyActiveStripeForm() {
  if (activeStripeCheckoutForm) {
    try {
      if (typeof activeStripeCheckoutForm.destroy === 'function') {
        activeStripeCheckoutForm.destroy();
      } else if (typeof activeStripeCheckoutForm.unmount === 'function') {
        activeStripeCheckoutForm.unmount();
      }
    } catch (e) {}
    activeStripeCheckoutForm = null;
  }
  mountedProPlan = null;
  activeCheckoutSessionId = null;
  const formEl = document.getElementById('checkout-form');
  if (formEl) formEl.innerHTML = '';
}

function startProPaymentPolling(sessionId = null, waitStart = Date.now(), plan = selectedProPlan) {
  stopProPaymentPolling();
  const isMonthly = plan === 'pro_monthly';
  const itemLabel = isMonthly ? t('dw_item_pro_monthly') : t('dw_item_pro_18m');
  const amountText = isMonthly ? t('dw_amount_pro_monthly') : t('dw_amount_pro_18m');

  let attempts = 0;
  let checking = false;
  const maxAttempts = 40; // ~2 minutes at 3s intervals (covers async Pix confirmation)

  const checkOnce = async () => {
    if (checking) return;
    checking = true;
    attempts += 1;
    const modal = document.getElementById('pro-subscription-modal');
    if (!modal || modal.classList.contains('hidden') || attempts > maxAttempts) {
      stopProPaymentPolling();
      checking = false;
      if (attempts > maxAttempts) {
        updatePaymentConfirmation({
          phase: 'error',
          errorMessage: t('dw_verify_not_ready'),
          onConfirm: () => {
            openPaymentConfirmation({
              phase: 'waiting',
              avatarIcon: 'workspace_premium',
              subject: 'Spaiq Flashcards',
              amountText,
              rows: [
                { label: t('dw_row_item'), value: itemLabel },
                { label: t('dw_row_status'), value: t('dw_status_pending') }
              ],
              statusLabel: t('dw_waiting_stripe')
            });
            startProPaymentPolling(sessionId, Date.now(), plan);
          }
        });
      }
      return;
    }
    try {
      const verifyRes = sessionId ? await verifyPaymentStatus(sessionId).catch(() => null) : null;
      if (verifyRes?.isPro) {
        stopProPaymentPolling();
        await waitAtLeast(waitStart, 1250);
        const status = await refreshUserProStatus(currentUser, true);
        renderProModalContent();
        renderModalContent();
        if (status?.isPro || verifyRes?.isPro) {
          updatePaymentConfirmation({
            phase: 'confirmed',
            avatarIcon: 'workspace_premium',
            subject: 'Spaiq Flashcards',
            amountText,
            rows: [
              { label: t('dw_row_item'), value: itemLabel },
              { label: t('dw_row_status'), value: t('dw_status_pending') }
            ],
            confirmedRow: { label: t('dw_row_time'), value: formatConfirmationTime() },
            doneLabel: t('dw_done'),
            onDone: () => {
              closeProModal();
            }
          });
        }
      }
    } catch (e) {}
    checking = false;
  };

  window.setTimeout(checkOnce, 1800);
  paymentPollingInterval = setInterval(checkOnce, 3000);
}

export function stopProPaymentPolling() {
  if (paymentPollingInterval) {
    clearInterval(paymentPollingInterval);
    paymentPollingInterval = null;
  }
}

export function closeProModal() {
  stopProPaymentPolling();
  stripeMountSeq += 1;
  destroyActiveStripeForm();
  const proModal = document.getElementById('pro-subscription-modal');
  if (proModal) {
    closeModalWithMotion(proModal, { removeDisplayClass: 'flex' });
  }
}

export function openExtraDeckModal() {
  initExploreModal();
  renderExtraDeckModalContent();
  const modal = document.getElementById('extra-deck-modal');
  if (modal) {
    openModalWithMotion(modal, { displayClass: 'flex' });
  }
}

export function closeExtraDeckModal() {
  const modal = document.getElementById('extra-deck-modal');
  if (modal) {
    closeModalWithMotion(modal, { removeDisplayClass: 'flex' });
  }
}

// Global expose for triggers across any page
if (typeof window !== 'undefined') {
  window.flashcardsOpenProModal = openProModal;
  window.flashcardsCloseProModal = closeProModal;
  window.flashcardsOpenExtraDeckModal = openExtraDeckModal;
  window.flashcardsCloseExtraDeckModal = closeExtraDeckModal;
}

/**
 * Injects modal HTML into DOM
 */
function injectModalHtml() {
  if (document.getElementById('explore-modal')) return;

  const container = document.createElement('div');
  container.id = 'explore-modal-wrapper';
  container.innerHTML = `
    <!-- EXPLORAR ARQUIVOS MODAL -->
    <div id="explore-modal" class="hidden fixed inset-0 modal-overlay z-[100] items-center justify-center p-3 sm:p-4 bg-black/50" role="dialog" aria-modal="true" aria-label="Explorar arquivos">
      <div class="m3-dialog-card w-full max-w-2xl bg-[var(--md-sys-color-surface-container-lowest)] rounded-[28px] shadow-2xl border border-[var(--md-sys-color-outline-variant)] overflow-hidden flex flex-col max-h-[92vh]">
        
        <!-- HEADER (Matches Mockup) -->
        <div class="p-4 sm:p-5 border-b border-[var(--md-sys-color-outline-variant)] bg-[var(--md-sys-color-surface-container-low)] flex items-center justify-between">
          <div id="modal-auth-section" class="flex items-center gap-3 min-w-0">
            <!-- Injected dynamically: Google login or User profile -->
          </div>
          <button id="close-explore-modal-btn" class="p-2 rounded-full hover:bg-[var(--md-sys-color-surface-container-high)] text-[var(--md-sys-color-on-surface-variant)] transition-colors flex-shrink-0" title="Fechar">
            <span class="material-symbols-rounded text-xl">close</span>
          </button>
        </div>

        <!-- MODAL BODY -->
        <div class="p-4 sm:p-6 overflow-y-auto space-y-6 custom-scrollbar flex-1">
          
          <!-- ROW 1: 3 LATEST DECKS -->
          <div>
            <div class="flex items-center justify-between mb-3">
              <span class="text-xs font-bold uppercase tracking-wider text-[var(--md-sys-color-on-surface-variant)]" data-i18n="recent_decks_slots">Baralhos Recentes (3 Slots)</span>
              <span class="text-[11px] text-[var(--md-sys-color-on-surface-variant)]" data-i18n="slot_overwritable_info">Slot aberto é sobrescritível</span>
            </div>
            <div id="deck-slots-grid" class="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
              <!-- Rendered dynamically -->
            </div>
          </div>

          <!-- ROW 2: NOTEBOOK (CADERNO) -->
          <div>
            <div class="flex items-center justify-between mb-3">
              <span class="text-xs font-bold uppercase tracking-wider text-[var(--md-sys-color-on-surface-variant)]" data-i18n="notebook_slot_label">Caderno</span>
              <span class="text-[11px] text-[var(--md-sys-color-on-surface-variant)]" data-i18n="permanent_slot_info">Slot permanente</span>
            </div>
            <div id="notebook-slot-container">
              <!-- Rendered dynamically -->
            </div>
          </div>

          <!-- EXTRA ACTIONS: M3 EXPRESSIVE CONNECTED BUTTON GROUP (Load / Mix / Create) -->
          <div class="pt-3 border-t border-[var(--md-sys-color-outline-variant)]">
            <input type="file" id="modal-hidden-file-input" accept=".json" class="hidden" />
            <input type="file" id="modal-hidden-notebook-file-input" accept=".json" class="hidden" />
            <div class="m3-btn-group m3-btn-group-full" role="group" aria-label="Ações de baralho">
              <button type="button" id="modal-upload-btn" class="m3-btn-group-item py-2.5 px-2.5 sm:px-3.5 text-xs font-bold bg-[#0ea5e9] hover:bg-[#0284c7] text-white" title="${t('load_json_file')}" data-i18n-title="load_json_file">
                <span class="material-symbols-rounded text-[17px] leading-none shrink-0" aria-hidden="true">upload_file</span>
                <span class="truncate" data-i18n="explore_load_deck_short">${t('explore_load_deck_short')}</span>
              </button>
              <button type="button" id="modal-exam-btn" class="m3-btn-group-item py-2.5 px-2.5 sm:px-3.5 text-xs font-bold bg-[#f97316] hover:bg-[#ea580c] text-white" title="${t('exam_week_mix')}" data-i18n-title="exam_week_mix">
                <span class="material-symbols-rounded text-[17px] leading-none shrink-0" aria-hidden="true">layers</span>
                <span class="truncate" data-i18n="explore_mix_decks_short">${t('explore_mix_decks_short')}</span>
              </button>
              <button type="button" id="modal-create-deck-btn" class="m3-btn-group-item py-2.5 px-2.5 sm:px-3.5 text-xs font-bold bg-[#3b82f7] hover:bg-[#2563eb] text-white" title="${t('create_deck')}" data-i18n-title="create_deck">
                <span class="material-symbols-rounded text-[17px] leading-none shrink-0" aria-hidden="true">add_circle</span>
                <span class="truncate" data-i18n="explore_create_deck_short">${t('explore_create_deck_short')}</span>
              </button>
            </div>
          </div>

        </div>

      </div>
    </div>

    <!-- PRO SUBSCRIPTION MODAL (18 MESES R$ 67,00 PIX/CARTÃO OU R$ 4,99/MÊS) -->
    <div id="pro-subscription-modal" class="hidden fixed inset-0 modal-overlay z-[110] items-center justify-center p-3 sm:p-4 bg-black/60" role="dialog" aria-modal="true" aria-labelledby="pro-modal-title">
      <div class="m3-dialog-card relative w-full max-w-md md:max-w-3xl bg-[var(--md-sys-color-surface-container-lowest)] rounded-[28px] shadow-2xl border border-[var(--md-sys-color-outline-variant)] p-5 sm:p-6 max-h-[92vh] overflow-y-auto custom-scrollbar">
        <button id="close-pro-modal-x-btn" type="button" class="absolute top-4 right-4 p-2 rounded-full hover:bg-[var(--md-sys-color-surface-container-high)] text-[var(--md-sys-color-on-surface-variant)] transition-colors cursor-pointer flex items-center justify-center" title="${t('close')}" aria-label="${t('close')}">
          <span class="material-symbols-rounded text-xl leading-none">close</span>
        </button>

        <div class="grid grid-cols-1 md:grid-cols-12 gap-5 sm:gap-6 items-start">
          <!-- PROMINENT CHECKOUT COLUMN (First on mobile & right-prominent on desktop) -->
          <div class="md:col-span-6 md:order-2 p-4 sm:p-5 rounded-2xl bg-gradient-to-b from-blue-50/75 to-white border-2 border-[#3b82f7]/35 shadow-sm text-center space-y-4">
            <div>
              <div class="w-11 h-11 rounded-2xl bg-blue-100 text-[#3b82f7] flex items-center justify-center mx-auto mb-2.5">
                <span class="material-symbols-rounded text-2xl">workspace_premium</span>
              </div>
              <h2 id="pro-modal-title" class="text-xl font-bold text-[var(--md-sys-color-on-surface)]" data-i18n="flashcards_pro_title">Flashcards Pro</h2>

              <!-- Plan Switcher + Dynamic Price -->
              <div id="pro-plan-selector-wrapper" class="mt-3 space-y-2.5">
                <div id="pro-plan-tablist" class="pro-plan-tablist" role="tablist" aria-label="${t('pro_plan_selector_label')}" data-i18n-aria-label="pro_plan_selector_label">
                  <div class="pro-plan-tab-indicator" aria-hidden="true"></div>
                  <button type="button" id="pro-plan-tab-18m" class="pro-plan-tab-btn" role="tab" aria-selected="true" tabindex="0" data-pro-plan="pro_18m">
                    <span data-i18n="pro_plan_tab_18m">${t('pro_plan_tab_18m')}</span>
                    <span class="pro-plan-discount-pill" data-i18n="pro_plan_18m_discount_badge">${t('pro_plan_18m_discount_badge')}</span>
                  </button>
                  <button type="button" id="pro-plan-tab-monthly" class="pro-plan-tab-btn" role="tab" aria-selected="false" tabindex="-1" data-pro-plan="pro_monthly">
                    <span data-i18n="pro_plan_tab_monthly">${t('pro_plan_tab_monthly')}</span>
                  </button>
                </div>

                <div class="pt-1">
                  <div class="flex items-baseline justify-center gap-1.5 flex-wrap">
                    <span id="pro-plan-price-amount" class="text-3xl font-extrabold text-[#3b82f7]">R$ 67,00</span>
                    <span id="pro-plan-price-unit" class="text-xs font-medium text-[var(--md-sys-color-on-surface-variant)]">${t('per_18_months_once')}</span>
                  </div>
                  <p id="pro-plan-price-subinfo" class="mt-1 inline-flex items-center justify-center gap-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-2.5 py-0.5 rounded-full">
                    <span class="material-symbols-rounded text-[14px] leading-none" aria-hidden="true">qr_code_2</span>
                    <span>${t('pro_18m_sub_info')}</span>
                  </p>
                </div>
              </div>
            </div>

            <!-- Checkout View -->
            <div id="pro-checkout-container" class="space-y-3 text-left">
              <div id="checkout-form"></div>
            </div>

            <div class="pt-3 border-t border-blue-200/70 text-center text-xs text-[var(--md-sys-color-on-surface-variant)] space-y-1">
              <div><span data-i18n="prefer_single_deck">${t('prefer_single_deck')}</span></div>
              <button type="button" id="switch-to-extra-from-pro-btn" class="font-bold text-amber-700 hover:underline cursor-pointer">
                ${t('buy_single_deck_btn')}
              </button>
            </div>
          </div>

          <!-- ALL BENEFITS COLUMN -->
          <div class="md:col-span-6 md:order-1 space-y-3.5 text-left md:pt-1">
            <p class="text-xs text-[var(--md-sys-color-on-surface-variant)] leading-relaxed pr-6" data-i18n="flashcards_pro_subtitle">Sincronização em nuvem e recursos de Inteligência Artificial sem chave de API.</p>

            <div class="bg-[var(--md-sys-color-surface-container-low)] p-4 rounded-2xl space-y-2.5 text-xs">
              <div class="flex items-center gap-2 text-[var(--md-sys-color-on-surface)]">
                <span class="material-symbols-rounded text-base text-emerald-600 flex-shrink-0">check_circle</span>
                <span data-i18n="pro_feat_ai_gen"><strong>Gerar flashcards com IA</strong> usando seus materiais</span>
              </div>
              <div class="flex items-center gap-2 text-[var(--md-sys-color-on-surface)]">
                <span class="material-symbols-rounded text-base text-emerald-600 flex-shrink-0">check_circle</span>
                <span data-i18n="pro_feat_semantic"><strong>Tutor de IA</strong> que explica seu card</span>
              </div>
              <div class="flex items-center gap-2 text-[var(--md-sys-color-on-surface)]">
                <span class="material-symbols-rounded text-base text-emerald-600 flex-shrink-0">check_circle</span>
                <span data-i18n="pro_feat_cloud_sync"><strong>Sincronização</strong> entre dispositivos</span>
              </div>
              <div class="flex items-center gap-2 text-[var(--md-sys-color-on-surface)]">
                <span class="material-symbols-rounded text-base text-emerald-600 flex-shrink-0">check_circle</span>
                <span data-i18n="pro_feat_unlimited">Estude em qualquer lugar sem limites</span>
              </div>
            </div>

            <!-- Gorit PRO Included Bonus Banner -->
            <div class="p-3 bg-amber-50/90 border border-amber-200/90 rounded-2xl flex items-center gap-3 text-left shadow-2xs">
              <div class="w-8 h-8 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center flex-shrink-0">
                <span class="material-symbols-rounded text-lg text-amber-600">stars</span>
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <p class="text-xs font-bold text-amber-950" data-i18n="pro_gorit_bonus_title">${t('pro_gorit_bonus_title')}</p>
                  <span class="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-amber-200/80 text-amber-900" data-i18n="pro_included_badge">${t('pro_included_badge')}</span>
                </div>
                <p class="text-[11px] text-amber-800 leading-tight mt-0.5" data-i18n="pro_gorit_bonus_desc">${t('pro_gorit_bonus_desc')}</p>
              </div>
            </div>

            <!-- Clube CAMBLU Partner Banner -->
            <div id="pro-camblu-clube-banner" class="p-3 bg-blue-50/80 border border-blue-200/90 rounded-2xl flex items-start gap-3 text-left shadow-2xs">
              <div class="w-8 h-8 rounded-xl bg-blue-100 text-[#3b82f7] flex items-center justify-center flex-shrink-0 mt-0.5">
                <span class="material-symbols-rounded text-lg text-[#3b82f7]">card_membership</span>
              </div>
              <div class="flex-1 min-w-0">
                <p id="pro-camblu-clube-hint" class="text-[11px] text-blue-900 font-semibold leading-snug" data-i18n="camblu_clube_pro_perk_hint">${t('camblu_clube_pro_perk_hint')}</p>
                <p class="text-[10px] text-blue-700 leading-tight mt-1" data-i18n="camblu_clube_tiers_quota_info">${t('camblu_clube_tiers_quota_info')}</p>
              </div>
            </div>

            <button id="close-pro-modal-btn" class="text-xs text-gray-500 hover:text-gray-700 underline block mx-auto md:mx-0 pt-1 cursor-pointer" data-i18n="back">
              ${t('back')}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- EXTRA DECK PURCHASE MODAL (R$ 1,49) -->
    <div id="extra-deck-modal" class="hidden fixed inset-0 modal-overlay z-[120] items-center justify-center p-3 sm:p-4 bg-black/60" role="dialog" aria-modal="true" aria-labelledby="extra-deck-modal-title">
      <div class="m3-dialog-card relative w-full max-w-md bg-[var(--md-sys-color-surface-container-lowest)] rounded-[28px] shadow-2xl border border-[var(--md-sys-color-outline-variant)] p-6 text-center max-h-[92vh] overflow-y-auto custom-scrollbar">
        <button id="close-extra-deck-modal-x-btn" type="button" class="absolute top-4 right-4 p-2 rounded-full hover:bg-[var(--md-sys-color-surface-container-high)] text-[var(--md-sys-color-on-surface-variant)] transition-colors cursor-pointer flex items-center justify-center" title="${t('close')}" aria-label="${t('close')}">
          <span class="material-symbols-rounded text-xl leading-none">close</span>
        </button>

        <div class="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto mb-3">
          <span class="material-symbols-rounded text-2xl">add_circle</span>
        </div>
        <h2 id="extra-deck-modal-title" class="text-xl font-bold text-[var(--md-sys-color-on-surface)] mb-1" data-i18n="extra_deck_title">${t('extra_deck_title')}</h2>
        <p id="extra-deck-modal-subtitle" class="text-xs text-[var(--md-sys-color-on-surface-variant)] mb-4" data-i18n="extra_deck_subtitle">${t('extra_deck_subtitle')}</p>

        <div class="mb-4">
          <span id="extra-deck-modal-price" class="text-3xl font-extrabold text-[#3b82f7]">R$ 1,49</span>
          <span class="text-xs text-[var(--md-sys-color-on-surface-variant)]" data-i18n="per_deck">${t('per_deck')}</span>
        </div>

        <!-- Pay and generate button with Google/Apple pay logo directly below pricetag -->
        <div id="extra-deck-pay-container" class="mb-4">
          <button type="button" id="pay-and-generate-btn" class="w-full py-3.5 px-4 rounded-2xl bg-[#3b82f7] hover:bg-blue-600 active:bg-blue-700 text-white font-bold text-sm shadow-md hover:shadow-lg transition-all flex items-center justify-center gap-3 cursor-pointer select-none">
            <span data-i18n="pay_and_generate_btn">${t('pay_and_generate_btn')}</span>
            <div class="inline-flex items-center gap-2 bg-white px-2.5 py-1 rounded-xl shadow-2xs">
              <img src="/assets/img/Google_Pay_Logo.svg" alt="Google Pay" class="h-3.5 w-auto object-contain">
              <span class="text-gray-300 text-xs">|</span>
              <img src="/assets/img/Apple_Pay_logo.svg" alt="Apple Pay" class="h-3.5 w-auto object-contain">
            </div>
          </button>
          <div id="pay-and-generate-loading" class="hidden flex items-center justify-center gap-2 py-3 text-xs font-semibold text-[#3b82f7]">
            <m3-loading-indicator size="20px" aria-hidden="true" style="--m3-loading-indicator-color: #3b82f7;"></m3-loading-indicator>
            <span data-i18n="loading_stripe_checkout">${t('loading_stripe_checkout')}</span>
          </div>
        </div>

        <div id="extra-deck-switch-pro-container" class="mt-4 pt-4 border-t border-[var(--md-sys-color-outline-variant)] text-center space-y-3">
          <div>
            <p class="text-sm sm:text-base font-bold text-[var(--md-sys-color-on-surface)] leading-snug">
              <span data-i18n="prefer_pro_plan">${t('prefer_pro_plan')}</span>
            </p>
          </div>
          <button type="button" id="switch-to-pro-from-extra-btn" class="w-full py-2.5 px-4 rounded-2xl bg-blue-50 hover:bg-blue-100 text-[#3b82f7] font-bold text-xs border border-blue-200 flex items-center justify-center gap-1.5 transition-colors cursor-pointer">
            <span class="material-symbols-rounded text-base text-[#3b82f7]">workspace_premium</span>
            <span data-i18n="flashcards_pro_monthly_btn">${t('flashcards_pro_monthly_btn')}</span>
          </button>
          <p class="text-[11px] text-amber-800 font-semibold text-center" data-i18n="extra_deck_gorit_bonus">${t('extra_deck_gorit_bonus')}</p>
          <div id="extra-deck-google-login-wrapper"></div>
        </div>

        <button id="close-extra-deck-modal-btn" class="mt-4 text-xs text-gray-500 hover:text-gray-700 underline block mx-auto cursor-pointer" data-i18n="cancel">
          ${t('cancel')}
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(container);
  applyTranslations(container);
}

/**
 * Attaches event listeners for modals
 */
function attachModalEventListeners() {
  document.getElementById('close-explore-modal-btn')?.addEventListener('click', closeExploreModal);
  document.getElementById('close-pro-modal-btn')?.addEventListener('click', closeProModal);
  document.getElementById('close-pro-modal-x-btn')?.addEventListener('click', closeProModal);
  document.getElementById('close-extra-deck-modal-btn')?.addEventListener('click', closeExtraDeckModal);
  document.getElementById('close-extra-deck-modal-x-btn')?.addEventListener('click', closeExtraDeckModal);

  const exploreModalEl = document.getElementById('explore-modal');
  const proModalEl = document.getElementById('pro-subscription-modal');
  const extraModalEl = document.getElementById('extra-deck-modal');

  exploreModalEl?.addEventListener('click', (e) => { if (e.target === exploreModalEl) closeExploreModal(); });
  proModalEl?.addEventListener('click', (e) => { if (e.target === proModalEl) closeProModal(); });
  extraModalEl?.addEventListener('click', (e) => { if (e.target === extraModalEl) closeExtraDeckModal(); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (extraModalEl && !extraModalEl.classList.contains('hidden')) {
      closeExtraDeckModal();
    } else if (proModalEl && !proModalEl.classList.contains('hidden')) {
      closeProModal();
    } else if (exploreModalEl && !exploreModalEl.classList.contains('hidden')) {
      closeExploreModal();
    }
  });

  document.getElementById('switch-to-extra-from-pro-btn')?.addEventListener('click', () => {
    closeProModal();
    openExtraDeckModal();
  });

  document.getElementById('switch-to-pro-from-extra-btn')?.addEventListener('click', () => {
    closeExtraDeckModal();
    openProModal();
  });

  // Plan selector tabs inside Pro modal (18 months one-time Pix/Card vs Monthly recurring)
  const planTablist = document.getElementById('pro-plan-tablist');
  const selectProPlan = (plan) => {
    const nextPlan = plan === 'pro_monthly' ? 'pro_monthly' : 'pro_18m';
    if (selectedProPlan === nextPlan) return;
    selectedProPlan = nextPlan;
    stopProPaymentPolling();
    renderProModalContent();
  };

  planTablist?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pro-plan]');
    if (!btn) return;
    selectProPlan(btn.dataset.proPlan);
  });

  planTablist?.addEventListener('keydown', (e) => {
    const tabs = Array.from(planTablist.querySelectorAll('[data-pro-plan]'));
    const currentIdx = tabs.indexOf(document.activeElement);
    if (currentIdx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    if (nextIdx !== -1) {
      e.preventDefault();
      tabs[nextIdx].focus();
      selectProPlan(tabs[nextIdx].dataset.proPlan);
    }
  });

  // File Upload inside modal
  let pendingTargetSlotIndex = null;
  window.flashcardsUploadToSlot = function(slotIdx) {
    pendingTargetSlotIndex = slotIdx;
    document.getElementById('modal-hidden-file-input')?.click();
  };

  const uploadBtn = document.getElementById('modal-upload-btn');
  const hiddenInput = document.getElementById('modal-hidden-file-input');
  uploadBtn?.addEventListener('click', () => {
    pendingTargetSlotIndex = null;
    hiddenInput?.click();
  });

  hiddenInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);

      if (parsed && parsed.__flashcards_watermark__ === "notebook_backup_v1") {
        const importAsNotebook = await appConfirm(t('confirm_restore_notebook_backup'));
        if (importAsNotebook) {
          const importedCount = importNotebookBackupData(parsed);
          renderNotebookSlot();
          hiddenInput.value = '';
          await appAlert(t('notebook_backup_restored_success', { count: importedCount }), { variant: 'success' });
          return;
        }
      }

      if (parsed && parsed.__flashcards_watermark__ === "exam_week_backup_v1") {
        const playable = (parsed.cards || []).filter(q => q && q.type !== 'divisor' && q.type !== 'divider' && q.type !== 'note');
        const examState = {
          deckTitle: parsed.deckTitle || "Semana de Provas",
          score: 0,
          decks: parsed.decks || [],
          allQuestions: parsed.cards || [],
          questionsPool: shuffleArray(playable)
        };
        const res = await openDeckInSlots(examState, examState.deckTitle, 'exam', pendingTargetSlotIndex);
        if (res === null) return;
        pendingTargetSlotIndex = null;
        renderModalContent();
        hiddenInput.value = '';
        window.location.href = ROUTES.GAME;
        return;
      }

      const deckName = file.name.replace(/\.[^/.]+$/, '');
      let cards = [];
      let deckTitle = deckName;

      if (Array.isArray(parsed)) {
        cards = parsed;
      } else if (parsed && Array.isArray(parsed.allQuestions)) {
        cards = parsed.allQuestions;
        deckTitle = parsed.deckTitle || deckName;
      } else if (parsed && Array.isArray(parsed.cards)) {
        cards = parsed.cards;
        deckTitle = parsed.deckTitle || deckName;
      } else {
        await appAlert(t('invalid_json_deck'), { variant: 'warning' });
        return;
      }

      if (cards.length === 0) {
        await appAlert(t('json_empty_cards'), { variant: 'warning' });
        return;
      }

      const playable = cards.filter(q => q && q.type !== 'divisor' && q.type !== 'divider' && q.type !== 'note');
      const gameState = {
        questionsPool: [...playable],
        allQuestions: [...cards],
        score: 0,
        deckTitle: deckTitle
      };

      const res = await openDeckInSlots(gameState, deckTitle, 'normal', pendingTargetSlotIndex);
      if (res === null) return;
      pendingTargetSlotIndex = null;
      renderModalContent();
      // Reset input to allow selecting same file again
      hiddenInput.value = '';
      // Redirect to game
      window.location.href = ROUTES.GAME;
    } catch (err) {
      await appAlert(t('error_reading_json_file', { error: err.message || t('invalid_format') }), { variant: 'warning' });
    }
  });

  // Notebook Backup File Upload inside modal
  const hiddenNotebookInput = document.getElementById('modal-hidden-notebook-file-input');
  hiddenNotebookInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const importedCount = importNotebookBackupData(parsed);

      // Update landing page badge if present
      const notebookCountEl = document.getElementById('notebook-count');
      const notebookCountLabel = document.getElementById('notebook-count-label');
      if (notebookCountEl) {
        notebookCountEl.textContent = importedCount;
        if (notebookCountLabel) {
          notebookCountLabel.textContent = importedCount === 1 ? 'card' : 'cards';
        }
      }

      renderNotebookSlot();
      await appAlert(t('notebook_backup_imported_success', { count: importedCount }), { variant: 'success' });
    } catch (err) {
      await appAlert(t('error_importing_notebook_backup', { error: err.message || t('invalid_format') }), { variant: 'warning' });
    } finally {
      if (hiddenNotebookInput) hiddenNotebookInput.value = '';
    }
  });

  // Exam Week button
  document.getElementById('modal-exam-btn')?.addEventListener('click', () => {
    closeExploreModal();
    const examModal = document.getElementById('exam-modal');
    if (examModal) {
      openModalWithMotion(examModal, { displayClass: 'flex' });
    } else {
      window.location.href = `${ROUTES.HOME}?openExam=1`;
    }
  });

  // Create Deck button inside M3 Connected Button Group
  document.getElementById('modal-create-deck-btn')?.addEventListener('click', () => {
    closeExploreModal();
    window.location.href = ROUTES.GENERATE;
  });
}

/**
 * Mount Stripe Embedded Checkout Form
 */
let stripeLoadPromise = null;

export function ensureStripeLoaded() {
  if (typeof window !== 'undefined' && window.Stripe) {
    return Promise.resolve(window.Stripe);
  }
  if (stripeLoadPromise) return stripeLoadPromise;

  stripeLoadPromise = new Promise((resolve) => {
    const existing = document.querySelector('script[src*="js.stripe.com"]');
    if (existing) {
      if (window.Stripe) return resolve(window.Stripe);
      existing.addEventListener('load', () => resolve(window.Stripe || null), { once: true });
      existing.addEventListener('error', () => { stripeLoadPromise = null; resolve(null); }, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://js.stripe.com/dahlia/stripe.js';
    script.async = true;
    script.onload = () => resolve(window.Stripe || null);
    script.onerror = () => {
      stripeLoadPromise = null;
      resolve(null);
    };
    document.head.appendChild(script);
  });

  return stripeLoadPromise;
}

function updateProPlanDisplay() {
  const tablist = document.getElementById('pro-plan-tablist');
  const tab18m = document.getElementById('pro-plan-tab-18m');
  const tabMonthly = document.getElementById('pro-plan-tab-monthly');
  const priceAmountEl = document.getElementById('pro-plan-price-amount');
  const priceUnitEl = document.getElementById('pro-plan-price-unit');
  const priceSubinfoEl = document.getElementById('pro-plan-price-subinfo');

  const isMonthly = selectedProPlan === 'pro_monthly';
  if (tablist) tablist.classList.toggle('is-second', isMonthly);
  if (tab18m) {
    tab18m.setAttribute('aria-selected', String(!isMonthly));
    tab18m.tabIndex = isMonthly ? -1 : 0;
  }
  if (tabMonthly) {
    tabMonthly.setAttribute('aria-selected', String(isMonthly));
    tabMonthly.tabIndex = isMonthly ? 0 : -1;
  }

  if (priceAmountEl) {
    priceAmountEl.textContent = isMonthly ? 'R$ 4,99' : 'R$ 67,00';
  }
  if (priceUnitEl) {
    priceUnitEl.textContent = isMonthly ? t('per_month') : t('per_18_months_once');
  }
  if (priceSubinfoEl) {
    if (isMonthly) {
      priceSubinfoEl.className = 'mt-1 inline-flex items-center justify-center gap-1 text-[11px] font-medium text-[var(--md-sys-color-on-surface-variant)] bg-slate-100 border border-slate-200/80 px-2.5 py-0.5 rounded-full';
      priceSubinfoEl.innerHTML = `
        <span class="material-symbols-rounded text-[14px] leading-none" aria-hidden="true">autorenew</span>
        <span>${escapeHtml(t('pro_monthly_sub_info'))}</span>
      `;
    } else {
      priceSubinfoEl.className = 'mt-1 inline-flex items-center justify-center gap-1 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-2.5 py-0.5 rounded-full';
      priceSubinfoEl.innerHTML = `
        <span class="material-symbols-rounded text-[14px] leading-none" aria-hidden="true">qr_code_2</span>
        <span>${escapeHtml(t('pro_18m_sub_info'))}</span>
      `;
    }
  }
}

async function mountStripeEmbeddedForm(plan = selectedProPlan) {
  const container = document.getElementById('checkout-form');
  const loadingEl = document.getElementById('checkout-form-loading');
  if (!container) return;

  const targetPlan = plan === 'pro_monthly' ? 'pro_monthly' : 'pro_18m';
  const mountId = ++stripeMountSeq;
  destroyActiveStripeForm();

  const publishableKey = window.STRIPE_PUBLISHABLE_KEY || 'pk_test_placeholder';

  await ensureStripeLoaded();
  if (mountId !== stripeMountSeq) return;

  if (!window.Stripe) {
    if (loadingEl) {
      loadingEl.innerHTML = `
        <span class="material-symbols-rounded text-2xl text-red-500">error</span>
        <span class="text-xs text-red-600 font-medium">${t('stripe_load_error')}</span>
      `;
    }
    return;
  }

  try {
    const stripe = window.Stripe(publishableKey);

    const appearance = {
      "theme": "flat",
      "labels": "auto",
      "inputs": "spaced",
      "variables": {
        "borderRadius": "12px",
        "colorBackground": "#ffffff",
        "colorDanger": "#df1b41",
        "colorPrimary": "#3b82f7",
        "colorSuccess": "#00c853",
        "colorText": "#30313d",
        "fontFamily": "'Roboto Flex', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        "fontSizeBase": "16px",
        "spacingUnit": "4px"
      }
    };

    const token = await getCurrentUserToken().catch(() => null);
    if (mountId !== stripeMountSeq) return;

    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const apiEndpoint = (typeof BACKEND_URL !== 'undefined' && BACKEND_URL)
      ? `${BACKEND_URL}/api/create-checkout-session`
      : '/api/create-checkout-session';

    const returnUrl = typeof window !== 'undefined' && window.location ? window.location.href : undefined;

    const clientSecret = fetch(apiEndpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ plan: targetPlan, returnUrl })
    })
      .then((response) => response.json())
      .then((json) => {
        if (json.error) {
          throw new Error(json.message || json.error);
        }
        if (mountId === stripeMountSeq && json.sessionId) {
          activeCheckoutSessionId = json.sessionId;
        }
        return json.client_secret;
      });

    const checkout = await stripe.initCheckoutFormSdk({ clientSecret, appearance });
    if (mountId !== stripeMountSeq) {
      try { checkout.getForm?.()?.destroy?.(); } catch (e) {}
      return;
    }

    if (loadingEl) loadingEl.classList.add('hidden');

    const form = checkout.createForm({ layout: 'expanded' });
    activeStripeCheckoutForm = form;
    mountedProPlan = targetPlan;
    form.mount('#checkout-form');

    const loadActionsResult = await checkout.loadActions();
    if (mountId !== stripeMountSeq) return;
    if (loadActionsResult.type === 'success') {
      form.on('confirm', async (event) => {
        try {
          const actionResult = await loadActionsResult.actions.confirm({
            formConfirmEvent: event
          });
          console.log('[Stripe] Confirmação de pagamento:', actionResult);
          if (actionResult && actionResult.error) {
            console.error('Payment confirmation error:', actionResult.error);
            return;
          }
          const isMonthlyPlan = targetPlan === 'pro_monthly';
          const waitStart = Date.now();
          openPaymentConfirmation({
            phase: 'waiting',
            avatarIcon: 'workspace_premium',
            subject: 'Spaiq Flashcards',
            amountText: isMonthlyPlan ? t('dw_amount_pro_monthly') : t('dw_amount_pro_18m'),
            rows: [
              { label: t('dw_row_item'), value: isMonthlyPlan ? t('dw_item_pro_monthly') : t('dw_item_pro_18m') },
              { label: t('dw_row_status'), value: t('dw_status_pending') }
            ],
            statusLabel: t('dw_waiting_stripe')
          });
          startProPaymentPolling(activeCheckoutSessionId, waitStart, targetPlan);
        } catch (error) {
          console.error('Payment confirmation error:', error);
        }
      });
    }
  } catch (err) {
    if (mountId !== stripeMountSeq) return;
    console.error('[Stripe Form Error]:', err);
    if (loadingEl) {
      loadingEl.classList.remove('hidden');
      const safeErrorMsg = escapeHtml(err && err.message ? err.message : t('stripe_keys_missing_desc'));
      loadingEl.innerHTML = `
        <div class="p-3 bg-blue-50 border border-blue-200 rounded-xl text-left space-y-1">
          <div class="flex items-center gap-1.5 text-xs font-bold text-blue-900">
            <span class="material-symbols-rounded text-base text-blue-600">info</span>
            <span>${t('stripe_config_title')}</span>
          </div>
          <p class="text-[11px] text-blue-800 leading-tight">
            ${safeErrorMsg}
          </p>
          <p class="text-[10px] text-blue-700">
            ${t('stripe_keys_instructions')}
          </p>
        </div>
      `;
    }
  }
}

/**
 * Render Pro Modal View according to user status
 */
export function renderProModalContent() {
  const container = document.getElementById('pro-checkout-container');
  const selectorWrapper = document.getElementById('pro-plan-selector-wrapper');
  if (!container) return;

  container.classList.remove('hidden');
  updateProPlanDisplay();

  const status = getUserProStatus(currentUser);
  const pro = isUserPro(currentUser, status);
  const lifetime = isLifetime(currentUser);
  const cambluBannerHint = document.getElementById('pro-camblu-clube-hint');

  if (cambluBannerHint) {
    if (status?.cambluClube?.active && Number(status?.cambluClube?.tierCode) === 1) {
      cambluBannerHint.textContent = t('camblu_clube_comum_detected');
    } else {
      cambluBannerHint.textContent = t('camblu_clube_pro_perk_hint');
    }
  }

  if (pro) {
    stopProPaymentPolling();
    destroyActiveStripeForm();
    if (selectorWrapper) selectorWrapper.classList.add('hidden');
    const isCamblu = !lifetime && status?.subscription?.provider === 'camblu_clube';
    const statusLabel = lifetime
      ? t('pro_lifetime_badge')
      : (isCamblu ? t('camblu_clube_plan_title', { tier: getCambluTierLabel(status?.cambluClube?.tier || status?.subscription?.tier) }) : t('pro_active_badge'));
    container.innerHTML = `
      <div class="p-3.5 bg-green-50 border border-green-200 rounded-2xl text-xs text-green-800 font-bold flex items-center justify-center gap-2">
        <span class="material-symbols-rounded text-lg text-green-600">verified</span>
        <span>${t('already_pro_plan', { status: escapeHtml(statusLabel) })}</span>
      </div>
      <button id="pro-dismiss-btn" class="m3-btn-expressive m3-btn-filled w-full py-2.5 mt-3 font-bold text-xs bg-green-600 hover:bg-green-700 text-white shadow">
        ${t('continue_studying')}
      </button>
    `;
    document.getElementById('pro-dismiss-btn')?.addEventListener('click', closeProModal);
    return;
  }

  if (selectorWrapper) selectorWrapper.classList.remove('hidden');

  if (!currentUser) {
    destroyActiveStripeForm();
    const isSubpage = typeof window !== 'undefined' && window.location.pathname.includes('/pages/');
    const googleLogoSrc = isSubpage ? '../assets/img/google_g_logo.svg' : 'assets/img/google_g_logo.svg';

    container.innerHTML = `
      <div class="space-y-3">
        <button id="pro-google-login-btn" class="m3-btn-expressive m3-btn-filled w-full py-3.5 px-4 font-bold text-sm flex items-center justify-center gap-2.5 shadow bg-[#3b82f7] hover:bg-blue-600 text-white cursor-pointer transition">
          <img src="${googleLogoSrc}" alt="Google" class="w-4 h-4 flex-shrink-0 brightness-0 invert" style="filter: brightness(0) invert(1);">
          <span data-i18n="login_with_google">${t('login_with_google')}</span>
        </button>
        <p class="text-[11px] text-[var(--md-sys-color-on-surface-variant)]">${t('login_google_to_subscribe_pro')}</p>
      </div>
    `;

    document.getElementById('pro-google-login-btn')?.addEventListener('click', async () => {
      try {
        const user = await signInWithGoogle();
        if (user) {
          renderProModalContent();
          renderModalContent();
        }
      } catch (e) {
        await appAlert(t('error_authenticating_google'), { variant: 'warning' });
      }
    });
    return;
  }

  // Avoid tearing down and recreating the Stripe iframe if the same plan is already mounted
  if (mountedProPlan === selectedProPlan && activeStripeCheckoutForm && document.getElementById('checkout-form')?.children?.length > 0) {
    return;
  }

  // Logged in but not Pro -> Render Embedded Stripe Checkout Form
  container.innerHTML = `
    <div id="stripe-checkout-wrapper" class="space-y-3">
      <div id="checkout-form-loading" class="flex flex-col items-center justify-center p-6 text-gray-500 text-xs gap-2">
        <m3-loading-indicator contained size="40px" aria-hidden="true" style="--m3-loading-indicator-color: #3b82f7; --m3-loading-indicator-container-color: #dbeafe;"></m3-loading-indicator>
        <span>${t('loading_stripe_form')}</span>
      </div>
      <div id="checkout-form"></div>
    </div>
  `;
  mountStripeEmbeddedForm(selectedProPlan);
}

export function renderExtraDeckModalContent() {
  const pro = isUserPro(currentUser, userProStatus);
  const priceEl = document.getElementById('extra-deck-modal-price');
  const titleEl = document.getElementById('extra-deck-modal-title');
  const subtitleEl = document.getElementById('extra-deck-modal-subtitle');
  const switchContainer = document.getElementById('extra-deck-switch-pro-container');
  const loginWrapper = document.getElementById('extra-deck-google-login-wrapper');
  const payBtn = document.getElementById('pay-and-generate-btn');
  const loadingIndicator = document.getElementById('pay-and-generate-loading');

  if (priceEl) {
    priceEl.textContent = pro ? 'R$ 0,99' : 'R$ 1,49';
  }
  if (titleEl) {
    titleEl.textContent = pro ? t('extra_deck_title_pro') : t('extra_deck_title');
  }
  if (subtitleEl) {
    subtitleEl.textContent = pro ? t('extra_deck_subtitle_pro') : t('extra_deck_subtitle');
  }
  if (switchContainer) {
    switchContainer.style.display = pro ? 'none' : 'block';
  }

  // Move Login with Google button below the Pro teaser for non-pro users who are not logged in
  if (loginWrapper) {
    if (!pro && !currentUser) {
      const isSubpage = typeof window !== 'undefined' && window.location.pathname.includes('/pages/');
      const googleLogoSrc = isSubpage ? '../assets/img/google_g_logo.svg' : 'assets/img/google_g_logo.svg';
      loginWrapper.innerHTML = `
        <button type="button" id="extra-google-login-btn" class="w-full py-2.5 px-4 rounded-2xl border border-[var(--md-sys-color-outline-variant,#e2e8f0)] hover:bg-[var(--md-sys-color-surface-container-high,#f1f5f9)] text-[var(--md-sys-color-on-surface,#0f172a)] font-semibold text-xs flex items-center justify-center gap-2.5 shadow-2xs transition-colors cursor-pointer bg-white">
          <img src="${googleLogoSrc}" alt="Google" class="w-4 h-4 flex-shrink-0">
          <span data-i18n="login_with_google">${t('login_with_google')}</span>
        </button>
      `;
      document.getElementById('extra-google-login-btn')?.addEventListener('click', async () => {
        try {
          const user = await signInWithGoogle();
          if (user) {
            renderExtraDeckModalContent();
          }
        } catch (e) {
          await appAlert(t('error_authenticating_google'), { variant: 'warning' });
        }
      });
    } else {
      loginWrapper.innerHTML = '';
    }
  }

  // Setup "Pay and generate" button to open standard Stripe checkout without requiring login
  if (payBtn) {
    const newPayBtn = payBtn.cloneNode(true);
    payBtn.parentNode.replaceChild(newPayBtn, payBtn);

    const startExtraDeckCheckout = async () => {
      const extraAmount = pro ? t('dw_amount_extra_deck_pro') : t('dw_amount_extra_deck');
      newPayBtn.disabled = true;
      newPayBtn.classList.add('opacity-50', 'pointer-events-none');
      if (loadingIndicator) loadingIndicator.classList.remove('hidden');

      openPaymentConfirmation({
        phase: 'waiting',
        avatarIcon: 'auto_awesome',
        subject: 'Spaiq Flashcards',
        amountText: extraAmount,
        rows: [
          { label: t('dw_row_item'), value: t('dw_item_extra_deck') },
          { label: t('dw_row_status'), value: t('dw_status_redirect') }
        ],
        statusLabel: t('dw_preparing_stripe')
      });

      try {
        if (typeof window.__saveCurrentGenerationDraft === 'function') {
          try {
            await window.__saveCurrentGenerationDraft();
          } catch (draftErr) {
            console.warn('[Stripe Checkout] Erro ao salvar rascunho de geração:', draftErr);
          }
        }
        const returnUrl = window.location.href;
        const res = await createExtraDeckCheckoutSession(returnUrl);
        if (res && res.url) {
          const parsedCheckoutUrl = new URL(res.url);
          if (parsedCheckoutUrl.protocol === 'https:' && (parsedCheckoutUrl.hostname === 'checkout.stripe.com' || parsedCheckoutUrl.hostname.endsWith('.stripe.com'))) {
            window.location.href = parsedCheckoutUrl.href;
          } else {
            throw new Error(t('checkout_init_error'));
          }
        } else {
          throw new Error(t('checkout_init_error'));
        }
      } catch (err) {
        console.error('[Stripe Checkout Error]:', err);
        updatePaymentConfirmation({
          phase: 'error',
          errorMessage: err.message || t('checkout_init_error'),
          onConfirm: startExtraDeckCheckout
        });
        newPayBtn.disabled = false;
        newPayBtn.classList.remove('opacity-50', 'pointer-events-none');
        if (loadingIndicator) loadingIndicator.classList.add('hidden');
      }
    };

    newPayBtn.addEventListener('click', startExtraDeckCheckout);
  }
}

/**
 * Render modal content according to current state
 */
export function renderModalContent() {
  renderAuthHeader();
  renderDeckSlots();
  renderNotebookSlot();
}

/**
 * Render Header section (Logged out vs Logged in)
 */
function renderAuthHeader() {
  const container = document.getElementById('modal-auth-section');
  if (!container) return;

  if (currentUser) {
    const photo = sanitizeImageUrl(currentUser.photoURL || '');
    const name = escapeHtml(currentUser.displayName || currentUser.email.split('@')[0]);
    const lifetime = isLifetime(currentUser);
    const status = getUserProStatus(currentUser);
    const isPro = isUserPro(currentUser, status);
    const isCamblu = Boolean(isPro && !lifetime && status?.subscription?.provider === 'camblu_clube');
    const headerProBadgeText = lifetime
      ? t('pro_lifetime_badge')
      : (isCamblu ? t('camblu_clube_badge', { tier: getCambluTierLabel(status?.cambluClube?.tier || status?.subscription?.tier).toUpperCase() }) : 'Pro');

    const avatarHtml = buildGoogleProfileAvatarHtml({
      photoUrl: photo,
      displayName: name,
      isPro,
      sizeClass: 'w-9 h-9',
      compact: true,
      fallbackIconClass: 'text-[30px]'
    });
    const proChipHtml = isPro
      ? buildGoogleProChipHtml({ label: headerProBadgeText, compact: true })
      : '';

    container.innerHTML = `
      <div class="flex items-center gap-2 min-w-0 flex-wrap">
        <button type="button" id="modal-open-account-chip" class="group flex items-center gap-2.5 pr-3 pl-1.5 py-1 rounded-full bg-white hover:bg-[#f0f4f9] border border-[#dce3ee] hover:border-[#c2e7ff] shadow-2xs transition cursor-pointer min-w-0 max-w-full" title="${t('account_subscription_title')}">
          ${avatarHtml}
          <div class="text-left min-w-0">
            <div class="flex items-center gap-1.5 min-w-0">
              <p class="font-medium text-xs text-[#1f1f1f] truncate max-w-[115px] sm:max-w-[165px] leading-tight">${name}</p>
              ${proChipHtml}
            </div>
            <p class="text-[11px] text-[#444746] group-hover:text-[#0b57d0] font-medium flex items-center gap-0.5 leading-tight mt-0.5">
              <span class="truncate">${t('account_chip_label')}</span>
              <span class="material-symbols-rounded text-xs leading-none shrink-0">chevron_right</span>
            </p>
          </div>
        </button>
        ${!isPro ? `<button type="button" id="modal-upgrade-pro-btn" class="px-3 py-1.5 rounded-full bg-[#3b82f7] hover:bg-blue-600 text-white text-xs font-bold transition shadow-2xs cursor-pointer flex items-center gap-1"><span class="material-symbols-rounded text-sm leading-none">workspace_premium</span><span>${t('subscribe_pro')}</span></button>` : ''}
      </div>
    `;

    document.getElementById('modal-upgrade-pro-btn')?.addEventListener('click', openProModal);
    document.getElementById('modal-open-account-chip')?.addEventListener('click', () => {
      if (typeof window !== 'undefined' && window.flashcardsOpenAccountModal) {
        window.flashcardsOpenAccountModal();
      } else {
        import('./account-modal.js').then(m => m.openAccountModal());
      }
    });

  } else {
    const isSubpage = typeof window !== 'undefined' && window.location.pathname.includes('/pages/');
    const googleLogoSrc = isSubpage ? '../assets/img/google_g_logo.svg' : 'assets/img/google_g_logo.svg';
    container.innerHTML = `
      <div>
        <button id="modal-login-btn" class="flex items-center gap-2.5 px-4 py-2 bg-white hover:bg-gray-50 active:bg-gray-100 border border-gray-300 rounded-full shadow-sm text-xs sm:text-sm font-semibold text-gray-700 transition cursor-pointer">
          <img src="${googleLogoSrc}" alt="Google" class="w-4 h-4 flex-shrink-0">
          <span>${t('sign_in_google')}</span>
        </button>
        <p class="text-[11px] text-[var(--md-sys-color-on-surface-variant)] mt-1 text-left font-medium" data-i18n="save_decks_cloud_hint">${t('save_decks_cloud_hint')}</p>
      </div>
    `;

    document.getElementById('modal-login-btn')?.addEventListener('click', async () => {
      try {
        const user = await signInWithGoogle();
        if (user) {
          renderModalContent();
        }
      } catch (err) {
        await appAlert(t('error_authenticating_google'), { variant: 'warning' });
      }
    });
  }
}

/**
 * Render Row 1: 3 Deck Slots
 */
function renderDeckSlots() {
  const container = document.getElementById('deck-slots-grid');
  if (!container) return;

  const slots = getLocalSlots();
  container.innerHTML = slots.map((slot, idx) => {
    const hasData = Boolean(slot.deckData && slot.cardCount > 0);
    const isCurrent = Boolean(slot.isCurrent);
    const isFixed = Boolean(slot.isFixed);
    const isExam = Boolean(slot.isExam || slot.mode === 'exam' || (slot.deckData && slot.deckData.decks));

    if (!hasData) {
      return `
        <div class="slot-card-empty border-2 border-dashed border-gray-300 hover:border-blue-500 rounded-2xl p-4 flex flex-col items-center justify-center text-center min-h-[140px] cursor-pointer transition-colors bg-[var(--md-sys-color-surface-container-low)]" data-slot-action="upload" data-slot-idx="${idx}">
          <span class="material-symbols-rounded text-3xl text-gray-400 mb-1">add_circle</span>
          <span class="text-xs font-bold text-gray-600">${t('slot_empty', { num: idx + 1 })}</span>
          <span class="text-[10px] text-gray-400 mt-0.5">${t('click_to_load')}</span>
        </div>
      `;
    }

    const deckCount = (slot.deckData && Array.isArray(slot.deckData.decks)) ? slot.deckData.decks.length : 0;
    const deckNames = (slot.deckData && Array.isArray(slot.deckData.decks)) ? slot.deckData.decks.map(d => escapeHtml(d.name)).join(', ') : '';
    const safeTitle = escapeHtml(slot.title || 'Baralho');

    return `
      <div class="slot-card relative bg-white border ${isCurrent ? (isExam ? 'border-amber-500 shadow-md ring-2 ring-amber-100' : 'border-[#3b82f7] shadow-md ring-2 ring-blue-100') : (isExam ? 'border-amber-200 hover:border-amber-300' : 'border-gray-200')} rounded-2xl p-3 flex flex-col justify-between min-h-[140px] transition-all hover:shadow-lg">
        
        <!-- Top Status Indicators -->
        <div class="flex items-center justify-between gap-1 mb-2">
          ${isCurrent 
            ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${isExam ? 'bg-amber-100 text-amber-900' : 'bg-blue-100 text-blue-800'}">${t('open_now')}</span>` 
            : `<span class="text-[10px] ${isExam ? 'text-amber-800 font-semibold bg-amber-50 px-2 py-0.5 rounded-full' : 'text-gray-400 font-semibold'}">Slot ${idx + 1}${isExam ? ` • ${t('mix_label')}` : ''}</span>`
          }
          <div class="flex items-center gap-1">
            ${isExam ? `<span class="material-symbols-rounded text-sm text-amber-600" title="${t('exam_week_mix')}">bolt</span>` : ''}
            ${isFixed ? `<span class="material-symbols-rounded text-sm ${isExam ? 'text-amber-600' : 'text-[#3b82f7]'}" title="${t('fixed_protected_hint')}">lock</span>` : `<span class="text-[10px] text-gray-400" title="${t('overwritable_hint')}">${t('overwritable')}</span>`}
          </div>
        </div>

        <!-- Deck Content / Title -->
        <div class="cursor-pointer flex-1 my-1" data-slot-action="open" data-slot-idx="${idx}">
          <h4 class="text-sm font-bold text-gray-900 line-clamp-2 leading-tight" title="${deckNames ? `Mistura: ${deckNames}` : safeTitle}">${safeTitle}</h4>
          <p class="text-xs ${isExam ? 'text-amber-800 font-medium' : 'text-gray-500'} mt-1">${Number(slot.cardCount) || 0} cards${isExam && deckCount > 0 ? ` • ${deckCount} ${t('nav_decks').toLowerCase()}` : ''}</p>
        </div>

        <!-- Action Bar: Edit, Delete & Share -->
        <div class="pt-2 mt-1 border-t border-gray-100 flex items-center justify-between">
          <div class="flex items-center gap-1">
            <button type="button" class="p-1.5 rounded-lg text-[#3b82f7] hover:bg-blue-50 active:bg-blue-100 transition cursor-pointer" title="${t('edit_deck_title')}" data-slot-action="edit" data-slot-idx="${idx}">
              <span class="material-symbols-rounded text-lg">edit</span>
            </button>
            <button type="button" class="p-1.5 rounded-lg text-red-500 hover:bg-red-50 active:bg-red-100 transition cursor-pointer" title="${t('delete_from_slot_title')}" data-slot-action="delete" data-slot-idx="${idx}">
              <span class="material-symbols-rounded text-lg">delete</span>
            </button>
          </div>
          <button type="button" class="p-1.5 rounded-lg ${isExam ? 'text-amber-700 hover:bg-amber-50 active:bg-amber-100' : 'text-[#3b82f7] hover:bg-blue-50 active:bg-blue-100'} transition cursor-pointer" title="${t('share_and_pin_title')}" data-slot-action="share" data-slot-idx="${idx}">
            <span class="material-symbols-rounded text-lg">share</span>
          </button>
        </div>

      </div>
    `;
  }).join('');

  if (!container.dataset.delegatedBound) {
    container.dataset.delegatedBound = 'true';
    container.addEventListener('click', (e) => {
      const target = e.target.closest('[data-slot-action]');
      if (!target) return;
      const action = target.dataset.slotAction;
      const slotIdx = Number(target.dataset.slotIdx);
      if (!Number.isInteger(slotIdx)) return;
      if (action === 'upload') window.flashcardsUploadToSlot?.(slotIdx);
      else if (action === 'open') window.flashcardsOpenSlot?.(slotIdx);
      else if (action === 'edit') window.flashcardsEditSlot?.(slotIdx);
      else if (action === 'delete') window.flashcardsDeleteSlot?.(slotIdx);
      else if (action === 'share') window.flashcardsShareSlot?.(slotIdx);
    });
  }
}

/**
 * Render Row 2: Caderno Slot
 */
function renderNotebookSlot() {
  const container = document.getElementById('notebook-slot-container');
  if (!container) return;

  const bindNotebookDelegation = () => {
    if (container.dataset.delegatedBound) return;
    container.dataset.delegatedBound = 'true';
    container.addEventListener('click', (e) => {
      const target = e.target.closest('[data-notebook-action]');
      if (!target) return;
      const action = target.dataset.notebookAction;
      if (action === 'import') window.flashcardsImportNotebookBackup?.();
      else if (action === 'open') window.flashcardsOpenNotebook?.();
      else if (action === 'share') window.flashcardsShareNotebook?.();
      else if (action === 'clear') window.flashcardsClearNotebook?.();
    });
  };

  const notebook = getNotebookSlotData();
  const hasCards = notebook.cardCount > 0;

  if (!hasCards) {
    container.innerHTML = `
      <div class="border border-gray-200 rounded-2xl p-4 flex items-center justify-between bg-[var(--md-sys-color-surface-container-low)]">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center text-blue-600">
            <span class="material-symbols-rounded text-2xl">bookmark</span>
          </div>
          <div class="text-left">
            <p class="text-sm font-bold text-gray-800">${t('notebook')}</p>
            <p class="text-xs text-gray-400">${t('notebook_empty_info')}</p>
          </div>
        </div>
        <button type="button" id="import-notebook-btn" class="p-2 sm:px-3 sm:py-1.5 rounded-xl text-blue-600 hover:bg-blue-50 active:bg-blue-100 transition flex items-center gap-1.5 text-xs font-semibold cursor-pointer" title="${t('import_notebook_backup_title')}" data-notebook-action="import">
          <span class="material-symbols-rounded text-lg">file_upload</span>
          <span class="hidden sm:inline">${t('import_backup_btn')}</span>
        </button>
      </div>
    `;
    bindNotebookDelegation();
    return;
  }

  container.innerHTML = `
    <div class="bg-white border border-blue-200 rounded-2xl p-4 flex items-center justify-between shadow-sm hover:shadow-md transition">
      <div class="flex items-center gap-3 min-w-0 cursor-pointer flex-1" data-notebook-action="open">
        <div class="w-11 h-11 rounded-xl bg-blue-100 flex items-center justify-center text-blue-600 flex-shrink-0">
          <span class="material-symbols-rounded text-2xl">bookmark</span>
        </div>
        <div class="text-left min-w-0">
          <p class="text-sm font-bold text-gray-900 truncate">${t('notebook')}</p>
          <p class="text-xs text-gray-500">${t('cards_for_review', { count: notebook.cardCount })}</p>
        </div>
      </div>

      <!-- Action Bar: Import, Share, Delete -->
      <div class="flex items-center gap-1 flex-shrink-0">
        <button type="button" class="p-2 rounded-xl text-blue-600 hover:bg-blue-50 active:bg-blue-100 transition cursor-pointer" title="${t('import_notebook_backup_title')}" data-notebook-action="import">
          <span class="material-symbols-rounded text-xl">file_upload</span>
        </button>
        <button type="button" class="p-2 rounded-xl text-blue-600 hover:bg-blue-50 active:bg-blue-100 transition cursor-pointer" title="${t('share_notebook_title')}" data-notebook-action="share">
          <span class="material-symbols-rounded text-xl">share</span>
        </button>
        <button type="button" class="p-2 rounded-xl text-red-500 hover:bg-red-50 active:bg-red-100 transition cursor-pointer" title="${t('clear_notebook_title')}" data-notebook-action="clear">
          <span class="material-symbols-rounded text-xl">delete</span>
        </button>
      </div>
    </div>
  `;
  bindNotebookDelegation();
}

// Global window actions for inline onclick triggers
window.flashcardsOpenSlot = function(slotIdx) {
  const slots = getLocalSlots();
  const slot = slots[slotIdx];
  if (slot?.deckData) {
    const now = Date.now();
    slots.forEach((s, idx) => {
      if (!s) return;
      s.isCurrent = (idx === slotIdx);
      if (idx === slotIdx) {
        s.updatedAt = now;
        if (s.deckData && typeof s.deckData === 'object') {
          s.deckData.updatedAt = now;
        }
      }
    });
    saveLocalSlots(slots);
    const isExam = Boolean(slot.isExam || slot.mode === 'exam' || (slot.deckData && slot.deckData.decks));
    if (isExam) {
      localStorage.setItem('flashcardsExam', encodeStoragePayload(slot.deckData));
      localStorage.setItem('flashcardsActiveMode', 'exam');
    } else {
      localStorage.setItem('flashcardsSave', encodeStoragePayload(slot.deckData));
      localStorage.setItem('flashcardsActiveMode', 'normal');
    }
    closeExploreModal();
    window.location.href = ROUTES.GAME;
  }
};

window.flashcardsEditSlot = function(slotIdx) {
  const slots = getLocalSlots();
  const slot = slots[slotIdx];
  if (!slot?.deckData) return;

  const isExam = Boolean(slot.isExam || slot.mode === 'exam' || (slot.deckData && slot.deckData.decks));
  const rawCards = slot.deckData.allQuestions || slot.deckData.questionsPool || [];
  const cleanCards = rawCards.map(c => {
    if (!c || typeof c !== 'object') return c;
    const copy = { ...c };
    delete copy.isBeingCorrected;
    delete copy._lastUserAnswer;
    return copy;
  });

  localStorage.setItem('editing_deck', encodeStoragePayload(cleanCards));
  localStorage.setItem('editing_deck_title', encodeStoragePayload(slot.title || (isExam ? 'Semana de Provas' : 'Baralho')));
  localStorage.setItem('editing_deck_mode', isExam ? 'exam' : 'normal');
  localStorage.setItem('editing_deck_slot_index', String(slotIdx));

  if (isExam) {
    localStorage.setItem('editing_deck_exam_data', encodeStoragePayload(slot.deckData));
  } else {
    localStorage.removeItem('editing_deck_exam_data');
  }

  if (slot.deckData?.isFreeAiTrial || cleanCards.some(c => c && c.isFreeAiTrial)) {
    localStorage.setItem('editing_deck_is_free_trial', 'true');
  } else {
    localStorage.removeItem('editing_deck_is_free_trial');
  }

  // Set as current active slot
  slots.forEach((s, idx) => { s.isCurrent = (idx === slotIdx); });
  saveLocalSlots(slots);

  closeExploreModal();
  window.location.href = ROUTES.GENERATE;
};

window.flashcardsDeleteSlot = async function(slotIdx) {
  if (await appConfirm(t('confirm_remove_deck_from_slot'), { variant: 'danger' })) {
    deleteSlot(slotIdx);
    renderDeckSlots();
  }
};

window.flashcardsShareSlot = async function(slotIdx) {
  const slots = getLocalSlots();
  const slot = slots[slotIdx];
  if (!slot?.deckData) return;

  try {
    const { shareUrl } = await shareDeckToCloud(slot.deckData, slot.title, slotIdx);
    fixSlot(slotIdx, true);
    renderDeckSlots();
    showShareSuccessDialog({ shareUrl, title: slot.title, isNotebook: false });
  } catch (err) {
    if (err.name === 'AbortError') return;
    await appAlert(t('error_sharing_deck'), { variant: 'warning' });
  }
};

window.flashcardsOpenNotebook = function() {
  localStorage.setItem('flashcardsActiveMode', 'notebook');
  closeExploreModal();
  window.location.href = ROUTES.GAME;
};

window.flashcardsClearNotebook = async function() {
  if (await appConfirm(t('confirm_clear_notebook_cards'), { variant: 'danger' })) {
    clearNotebookSlot();
    renderNotebookSlot();
  }
};

window.flashcardsImportNotebookBackup = function() {
  document.getElementById('modal-hidden-notebook-file-input')?.click();
};

window.flashcardsShareNotebook = async function() {
  const notebook = getNotebookSlotData();
  if (!notebook.deckData) return;
  try {
    const { shareUrl } = await shareDeckToCloud(notebook.deckData, 'Caderno', null);
    showShareSuccessDialog({ shareUrl, title: t('notebook'), isNotebook: true });
  } catch (e) {
    await appAlert(t('error_sharing_notebook'), { variant: 'warning' });
  }
};
