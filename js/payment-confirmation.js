// SPDX-License-Identifier: GPL-2.0-only
/**
 * js/payment-confirmation.js
 * Distortion Waves Payment Confirmation Dialog (Spaiq Flashcards)
 * - Native top-layer <dialog> with zero backdrop blur
 * - Continuous chromatic pulse distortion while waiting for Stripe confirmation
 * - Upward iridescent wave sweep with SVG liquid displacement on confirmation
 * - Deterministic sparkle coordinates (zero Math.random()) and reduced-motion support
 */

import { t, getCurrentLanguage } from './i18n.js';

const SWEEP_SWAP_MS = 460;
const SWEEP_TOTAL_MS = 1880;
const SVG_NS = 'http://www.w3.org/2000/svg';

// Deterministic positions so rendering never relies on Math.random()
const SPARKLES = [
  { x: '12%', y: '78%', size: '3px', color: '#a5f3fc', delay: '60ms' },
  { x: '21%', y: '66%', size: '2px', color: '#ffffff', delay: '180ms' },
  { x: '29%', y: '84%', size: '3.5px', color: '#f0abfc', delay: '40ms' },
  { x: '37%', y: '56%', size: '2.5px', color: '#fde047', delay: '260ms' },
  { x: '44%', y: '73%', size: '2px', color: '#ffffff', delay: '130ms' },
  { x: '52%', y: '61%', size: '3.5px', color: '#86efac', delay: '90ms' },
  { x: '59%', y: '82%', size: '2.5px', color: '#c4b5fd', delay: '220ms' },
  { x: '67%', y: '69%', size: '3px', color: '#f9a8d4', delay: '150ms' },
  { x: '75%', y: '58%', size: '2px', color: '#ffffff', delay: '310ms' },
  { x: '84%', y: '76%', size: '3.5px', color: '#67e8f9', delay: '110ms' },
  { x: '90%', y: '63%', size: '2.5px', color: '#fde68a', delay: '280ms' },
  { x: '16%', y: '44%', size: '2.5px', color: '#bef264', delay: '360ms' },
  { x: '31%', y: '34%', size: '3px', color: '#93c5fd', delay: '410ms' },
  { x: '48%', y: '41%', size: '2px', color: '#ffffff', delay: '340ms' },
  { x: '63%', y: '32%', size: '3px', color: '#f9a8d4', delay: '460ms' },
  { x: '79%', y: '38%', size: '2.5px', color: '#7dd3fc', delay: '390ms' },
  { x: '25%', y: '22%', size: '2px', color: '#fef08a', delay: '500ms' },
  { x: '71%', y: '20%', size: '2.5px', color: '#f0abfc', delay: '530ms' }
];

let filterSeq = 0;
let instance = null;

function isReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function formatConfirmationTime(date = new Date()) {
  const locale = getCurrentLanguage() === 'en-US' ? 'en-US' : 'pt-BR';
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

export function waitAtLeast(startMs, minMs = 1250) {
  const elapsed = Date.now() - startMs;
  const remaining = Math.max(0, minMs - elapsed);
  return remaining > 0 ? new Promise((resolve) => window.setTimeout(resolve, remaining)) : Promise.resolve();
}

function createSpinnerElement(color) {
  const spinner = document.createElement('m3-loading-indicator');
  spinner.setAttribute('size', '18px');
  spinner.setAttribute('aria-hidden', 'true');
  spinner.style.setProperty('--m3-loading-indicator-color', color);
  return spinner;
}

function createDialogInstance() {
  filterSeq += 1;
  const filterId = `dw-warp-spaiq-${filterSeq}`;
  const titleId = `dw-title-spaiq-${filterSeq}`;

  const dialog = document.createElement('dialog');
  dialog.className = 'dw-dialog';
  dialog.setAttribute('aria-labelledby', titleId);

  // Hidden SVG filter definitions for liquid displacement warp
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.cssText = 'position:absolute;pointer-events:none;overflow:hidden;';

  const defs = document.createElementNS(SVG_NS, 'defs');
  const filter = document.createElementNS(SVG_NS, 'filter');
  filter.setAttribute('id', filterId);
  filter.setAttribute('x', '-8%');
  filter.setAttribute('y', '-8%');
  filter.setAttribute('width', '116%');
  filter.setAttribute('height', '116%');
  filter.setAttribute('color-interpolation-filters', 'sRGB');

  const turb = document.createElementNS(SVG_NS, 'feTurbulence');
  turb.setAttribute('type', 'fractalNoise');
  turb.setAttribute('baseFrequency', '0.012 0.055');
  turb.setAttribute('numOctaves', '2');
  turb.setAttribute('seed', '11');
  turb.setAttribute('result', 'noise');

  const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
  disp.setAttribute('in', 'SourceGraphic');
  disp.setAttribute('in2', 'noise');
  disp.setAttribute('scale', '0');
  disp.setAttribute('xChannelSelector', 'R');
  disp.setAttribute('yChannelSelector', 'G');

  filter.appendChild(turb);
  filter.appendChild(disp);
  defs.appendChild(filter);
  svg.appendChild(defs);
  dialog.appendChild(svg);

  // Card shell
  const card = document.createElement('div');
  card.className = 'dw-card';
  card.dataset.phase = 'waiting';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'dw-close-btn';
  const closeIcon = document.createElement('span');
  closeIcon.className = 'material-symbols-rounded';
  closeIcon.setAttribute('aria-hidden', 'true');
  closeIcon.textContent = 'close';
  closeBtn.appendChild(closeIcon);
  card.appendChild(closeBtn);

  // Overlay distortion wave layers
  const overlay = document.createElement('div');
  overlay.className = 'dw-overlay';
  overlay.dataset.phase = 'idle';
  overlay.setAttribute('aria-hidden', 'true');

  const pulseAura = document.createElement('div');
  pulseAura.className = 'dw-pulse-aura';
  const pulseBand = document.createElement('div');
  pulseBand.className = 'dw-pulse-band';
  const sweepBand = document.createElement('div');
  sweepBand.className = 'dw-sweep-band';
  const sweepChroma = document.createElement('div');
  sweepChroma.className = 'dw-sweep-chroma';
  sweepBand.appendChild(sweepChroma);
  const cornerGlow = document.createElement('div');
  cornerGlow.className = 'dw-corner-glow';

  const sparklesWrap = document.createElement('div');
  sparklesWrap.className = 'dw-sparkles';
  for (const sp of SPARKLES) {
    const dot = document.createElement('span');
    dot.className = 'dw-sparkle';
    dot.style.setProperty('--sp-x', sp.x);
    dot.style.setProperty('--sp-y', sp.y);
    dot.style.setProperty('--sp-size', sp.size);
    dot.style.setProperty('--sp-color', sp.color);
    dot.style.setProperty('--sp-delay', sp.delay);
    sparklesWrap.appendChild(dot);
  }

  const edgeBeam = document.createElement('div');
  edgeBeam.className = 'dw-edge-beam';

  overlay.append(pulseAura, pulseBand, sweepBand, cornerGlow, sparklesWrap, edgeBeam);
  card.appendChild(overlay);

  // Inner content affected by SVG warp filter
  const content = document.createElement('div');
  content.className = 'dw-card-content';

  const header = document.createElement('div');
  header.className = 'dw-header';

  const avatarStage = document.createElement('div');
  avatarStage.className = 'dw-avatar-stage';

  const avatarRing = document.createElement('div');
  avatarRing.className = 'dw-avatar-ring';
  const avatarIconEl = document.createElement('span');
  avatarIconEl.className = 'material-symbols-rounded';
  avatarIconEl.setAttribute('aria-hidden', 'true');
  avatarIconEl.textContent = 'workspace_premium';
  avatarRing.appendChild(avatarIconEl);

  const checkCircle = document.createElement('div');
  checkCircle.className = 'dw-check-circle';
  checkCircle.dataset.visible = 'false';
  checkCircle.setAttribute('aria-hidden', 'true');
  const checkIcon = document.createElement('span');
  checkIcon.className = 'material-symbols-rounded';
  checkIcon.textContent = 'check';
  checkCircle.appendChild(checkIcon);

  const errorCircle = document.createElement('div');
  errorCircle.className = 'dw-error-circle';
  errorCircle.setAttribute('aria-hidden', 'true');
  errorCircle.hidden = true;
  const errorIcon = document.createElement('span');
  errorIcon.className = 'material-symbols-rounded';
  errorIcon.textContent = 'priority_high';
  errorCircle.appendChild(errorIcon);

  avatarStage.append(avatarRing, checkCircle, errorCircle);

  const subtitle = document.createElement('p');
  subtitle.id = titleId;
  subtitle.className = 'dw-subtitle';

  const amount = document.createElement('strong');
  amount.className = 'dw-amount';

  header.append(avatarStage, subtitle, amount);

  const detailsBox = document.createElement('div');
  detailsBox.className = 'dw-details-box';
  detailsBox.setAttribute('role', 'list');

  const statusLine = document.createElement('div');
  statusLine.className = 'dw-status-line';
  statusLine.setAttribute('role', 'status');
  statusLine.setAttribute('aria-live', 'polite');
  statusLine.hidden = true;
  const statusText = document.createElement('span');
  statusLine.append(createSpinnerElement('#93c5fd'), statusText);

  const errorNote = document.createElement('p');
  errorNote.className = 'dw-error-note';
  errorNote.setAttribute('role', 'alert');
  errorNote.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'dw-actions';

  const primaryBtn = document.createElement('button');
  primaryBtn.type = 'button';
  primaryBtn.className = 'dw-primary-btn';

  const secondaryBtn = document.createElement('button');
  secondaryBtn.type = 'button';
  secondaryBtn.className = 'dw-secondary-btn';
  secondaryBtn.hidden = true;

  actions.append(primaryBtn, secondaryBtn);
  content.append(header, detailsBox, statusLine, errorNote, actions);
  card.appendChild(content);
  dialog.appendChild(card);

  const state = {
    dialog,
    card,
    closeBtn,
    overlay,
    content,
    turb,
    disp,
    filterId,
    avatarRing,
    avatarIconEl,
    checkCircle,
    errorCircle,
    subtitle,
    amount,
    detailsBox,
    statusLine,
    statusText,
    errorNote,
    primaryBtn,
    secondaryBtn,
    phase: 'waiting',
    visualPhase: 'waiting',
    showConfirmedCopy: false,
    isWaveLocking: false,
    currentDistortionPhase: 'idle',
    rafId: 0,
    swapTimer: 0,
    finishTimer: 0,
    closeTimer: 0,
    props: {}
  };

  const stopWarp = () => {
    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    state.currentDistortionPhase = 'idle';
    state.disp.setAttribute('scale', '0');
    state.turb.setAttribute('baseFrequency', '0.012 0.055');
    state.content.style.filter = '';
  };

  const startWarp = (distortionPhase) => {
    if (distortionPhase === state.currentDistortionPhase) return;
    stopWarp();
    state.currentDistortionPhase = distortionPhase;
    if (distortionPhase === 'idle' || isReducedMotion()) return;

    state.content.style.filter = `url(#${state.filterId})`;
    const start = window.performance.now();

    const tick = (now) => {
      const elapsed = now - start;
      if (distortionPhase === 'waiting') {
        const cycle = (elapsed % 2100) / 2100;
        const pulse = Math.pow(Math.sin(cycle * Math.PI), 2);
        const ripple = Math.sin(elapsed / 260) * 0.004;
        const freqX = (0.008 + pulse * 0.009 + ripple * 0.5).toFixed(4);
        const freqY = (0.036 + pulse * 0.032 + ripple).toFixed(4);
        const scale = (1.5 + pulse * 10.5).toFixed(2);
        state.turb.setAttribute('baseFrequency', `${freqX} ${freqY}`);
        state.disp.setAttribute('scale', scale);
        state.rafId = window.requestAnimationFrame(tick);
        return;
      }

      // Dramatic upward confirmation wave (0 -> 24 -> 0 in ~1180ms)
      const progress = Math.min(1, elapsed / 1180);
      const envelope = Math.sin(progress * Math.PI);
      const sharpPeak = Math.pow(envelope, 1.35);
      const freqX = (0.008 + sharpPeak * 0.018).toFixed(4);
      const freqY = (0.042 + sharpPeak * 0.058).toFixed(4);
      const scale = (sharpPeak * 24).toFixed(2);
      state.turb.setAttribute('baseFrequency', `${freqX} ${freqY}`);
      state.disp.setAttribute('scale', scale);

      if (progress < 1) {
        state.rafId = window.requestAnimationFrame(tick);
      } else {
        stopWarp();
      }
    };

    state.rafId = window.requestAnimationFrame(tick);
  };

  const clearPhaseTimers = () => {
    if (state.swapTimer) {
      window.clearTimeout(state.swapTimer);
      state.swapTimer = 0;
    }
    if (state.finishTimer) {
      window.clearTimeout(state.finishTimer);
      state.finishTimer = 0;
    }
  };

  const render = () => {
    const p = state.props;
    const isWaiting = state.visualPhase === 'waiting';
    const isSweeping = state.visualPhase === 'sweeping';
    const isError = state.visualPhase === 'error';
    const confirmedVisible = state.showConfirmedCopy;
    state.isWaveLocking = isWaiting || (isSweeping && !confirmedVisible);

    state.card.dataset.phase = state.visualPhase;
    const distortionPhase = isWaiting ? 'waiting' : isSweeping ? 'sweeping' : 'idle';
    state.overlay.dataset.phase = distortionPhase;

    if (state.isWaveLocking) {
      state.dialog.setAttribute('aria-busy', 'true');
    } else {
      state.dialog.removeAttribute('aria-busy');
    }

    state.closeBtn.hidden = state.isWaveLocking;
    state.closeBtn.setAttribute('aria-label', p.closeAriaLabel || t('dw_close_dialog'));

    // Avatar / Check / Error emblem
    if (p.avatarAccent) {
      state.avatarRing.style.setProperty('--dw-avatar-accent', p.avatarAccent);
    } else {
      state.avatarRing.style.removeProperty('--dw-avatar-accent');
    }

    state.avatarRing.dataset.hidden = String(confirmedVisible || isError);
    state.checkCircle.dataset.visible = String(confirmedVisible);
    state.checkCircle.setAttribute('aria-hidden', String(!confirmedVisible));
    state.errorCircle.hidden = !isError;

    const existingImg = state.avatarRing.querySelector('img');
    if (p.avatarUrl && !p._avatarFailed) {
      if (!existingImg || existingImg.getAttribute('src') !== p.avatarUrl) {
        state.avatarRing.innerHTML = '';
        const img = document.createElement('img');
        img.src = p.avatarUrl;
        img.alt = '';
        img.setAttribute('aria-hidden', 'true');
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => {
          state.props._avatarFailed = true;
          render();
        }, { once: true });
        state.avatarRing.appendChild(img);
      }
    } else {
      if (existingImg || !state.avatarIconEl.isConnected) {
        state.avatarRing.innerHTML = '';
        state.avatarRing.appendChild(state.avatarIconEl);
      }
      state.avatarIconEl.textContent = p.avatarIcon || 'workspace_premium';
    }

    // Subtitle & Amount
    const preText = isError
      ? (p.errorPreLabel || t('dw_error_pre_label'))
      : confirmedVisible
        ? (p.confirmedPreLabel || t('dw_confirmed_pre_label'))
        : (p.preLabel || t('dw_waiting_pre_label'));

    state.subtitle.textContent = '';
    state.subtitle.append(document.createTextNode(`${preText} `));
    const strongSubject = document.createElement('strong');
    strongSubject.textContent = p.subject || 'Spaiq Flashcards';
    state.subtitle.appendChild(strongSubject);

    state.amount.textContent = p.amountText || '';
    state.amount.hidden = !p.amountText;

    // Summary rows
    state.detailsBox.setAttribute('aria-label', p.summaryAriaLabel || t('dw_summary_aria'));
    const baseRows = Array.isArray(p.rows) ? p.rows : [];
    const displayRows = (confirmedVisible && p.confirmedRow)
      ? baseRows.map((row, idx) => (idx === Math.min(1, baseRows.length - 1) ? p.confirmedRow : row))
      : baseRows;

    state.detailsBox.innerHTML = '';
    for (const row of displayRows) {
      const rowEl = document.createElement('div');
      rowEl.className = 'dw-detail-row';
      rowEl.setAttribute('role', 'listitem');
      const label = document.createElement('span');
      label.className = 'dw-detail-label';
      label.textContent = row.label || '';
      const value = document.createElement('span');
      value.className = 'dw-detail-value';
      value.textContent = row.value || '';
      rowEl.append(label, value);
      state.detailsBox.appendChild(rowEl);
    }

    // Status line during waiting
    state.statusLine.hidden = !isWaiting;
    state.statusText.textContent = p.statusLabel || t('dw_waiting_stripe');

    // Error alert box
    state.errorNote.hidden = !(isError && p.errorMessage);
    state.errorNote.textContent = p.errorMessage || '';

    // Actions
    state.primaryBtn.innerHTML = '';
    state.secondaryBtn.hidden = true;

    if (confirmedVisible) {
      state.primaryBtn.disabled = false;
      state.primaryBtn.textContent = p.doneLabel || t('dw_done');
      if (p.secondaryDoneLabel && typeof p.onSecondaryDone === 'function') {
        state.secondaryBtn.hidden = false;
        state.secondaryBtn.textContent = p.secondaryDoneLabel;
      }
    } else if (isError) {
      state.primaryBtn.disabled = false;
      if (typeof p.onConfirm === 'function') {
        state.primaryBtn.hidden = false;
        state.primaryBtn.textContent = p.retryLabel || t('dw_retry');
        state.secondaryBtn.hidden = false;
        state.secondaryBtn.textContent = p.closeLabel || t('close');
      } else {
        state.primaryBtn.hidden = false;
        state.primaryBtn.textContent = p.closeLabel || t('close');
      }
    } else if (state.isWaveLocking) {
      state.primaryBtn.hidden = false;
      state.primaryBtn.disabled = true;
      const busyLabel = document.createElement('span');
      busyLabel.textContent = p.busyLabel || t('dw_confirming');
      state.primaryBtn.append(createSpinnerElement('#0d1117'), busyLabel);
    } else {
      state.primaryBtn.hidden = false;
      state.primaryBtn.disabled = false;
      state.primaryBtn.textContent = p.confirmLabel || t('dw_confirm');
    }

    startWarp(distortionPhase);
  };

  const applyPhase = (nextPhase) => {
    const prevPhase = state.phase;
    state.phase = nextPhase;
    clearPhaseTimers();

    if (nextPhase === 'confirmed' && prevPhase !== 'confirmed' && state.dialog.open) {
      if (isReducedMotion()) {
        state.visualPhase = 'confirmed';
        state.showConfirmedCopy = true;
        render();
        return;
      }

      state.visualPhase = 'sweeping';
      state.showConfirmedCopy = false;
      render();

      state.swapTimer = window.setTimeout(() => {
        state.showConfirmedCopy = true;
        render();
      }, SWEEP_SWAP_MS);

      state.finishTimer = window.setTimeout(() => {
        state.visualPhase = 'confirmed';
        state.showConfirmedCopy = true;
        render();
      }, SWEEP_TOTAL_MS);
      return;
    }

    state.visualPhase = nextPhase;
    state.showConfirmedCopy = nextPhase === 'confirmed';
    render();
  };

  const closeInternal = () => {
    clearPhaseTimers();
    stopWarp();
    if (state.closeTimer) {
      window.clearTimeout(state.closeTimer);
      state.closeTimer = 0;
    }
    if (!state.dialog.open) return;
    if (typeof state.dialog.close === 'function') {
      const supportsAllowDiscrete = Boolean(
        window.CSS?.supports?.('transition-behavior', 'allow-discrete') &&
        window.CSS?.supports?.('overlay', 'auto')
      );
      if (!supportsAllowDiscrete) {
        state.dialog.setAttribute('data-closing', '');
        state.closeTimer = window.setTimeout(() => {
          state.dialog.removeAttribute('data-closing');
          if (state.dialog.open) state.dialog.close();
        }, 145);
      } else {
        state.dialog.close();
      }
    }
  };

  const requestClose = () => {
    if (state.isWaveLocking) return;
    const onClose = state.props.onClose;
    closeInternal();
    if (typeof onClose === 'function') onClose();
  };

  closeBtn.addEventListener('click', requestClose);

  dialog.addEventListener('cancel', (e) => {
    if (state.isWaveLocking) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    requestClose();
  });

  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && !state.isWaveLocking) {
      requestClose();
    }
  });

  primaryBtn.addEventListener('click', () => {
    const p = state.props;
    if (state.showConfirmedCopy) {
      const onDone = p.onDone;
      closeInternal();
      if (typeof onDone === 'function') onDone();
      return;
    }
    if (state.visualPhase === 'error') {
      if (typeof p.onConfirm === 'function') {
        p.onConfirm();
      } else {
        requestClose();
      }
      return;
    }
    if (!state.isWaveLocking && typeof p.onConfirm === 'function') {
      p.onConfirm();
    }
  });

  secondaryBtn.addEventListener('click', () => {
    const p = state.props;
    if (state.showConfirmedCopy && typeof p.onSecondaryDone === 'function') {
      const fn = p.onSecondaryDone;
      closeInternal();
      fn();
      return;
    }
    requestClose();
  });

  document.body.appendChild(dialog);

  state.applyPhase = applyPhase;
  state.render = render;
  state.closeInternal = closeInternal;
  state.stopWarp = stopWarp;
  state.clearPhaseTimers = clearPhaseTimers;
  return state;
}

function getInstance() {
  if (!instance && typeof document !== 'undefined' && document.body) {
    instance = createDialogInstance();
  }
  return instance;
}

/**
 * Opens or updates the Distortion Waves payment confirmation dialog.
 */
export function openPaymentConfirmation(options = {}) {
  const inst = getInstance();
  if (!inst) return null;

  const nextPhase = options.phase || 'waiting';
  const wasOpen = inst.dialog.open;

  inst.props = { ...options, _avatarFailed: false };

  if (!wasOpen) {
    if (inst.closeTimer) {
      window.clearTimeout(inst.closeTimer);
      inst.closeTimer = 0;
    }
    inst.dialog.removeAttribute('data-closing');
    inst.phase = nextPhase;
    inst.visualPhase = nextPhase;
    inst.showConfirmedCopy = nextPhase === 'confirmed';
    inst.dialog.showModal();
    inst.render();
  } else {
    inst.applyPhase(nextPhase);
  }
  return inst.dialog;
}

/**
 * Updates props and optionally transitions phase (e.g., waiting -> confirmed triggers wave sweep).
 */
export function updatePaymentConfirmation(partial = {}) {
  const inst = getInstance();
  if (!inst) return;

  const avatarChanged = Object.prototype.hasOwnProperty.call(partial, 'avatarUrl') &&
    partial.avatarUrl !== inst.props.avatarUrl;
  inst.props = {
    ...inst.props,
    ...partial,
    _avatarFailed: avatarChanged ? false : inst.props._avatarFailed
  };

  if (partial.phase) {
    inst.applyPhase(partial.phase);
  } else {
    inst.render();
  }
}

export function closePaymentConfirmation() {
  if (!instance) return;
  instance.closeInternal();
}

export function isPaymentConfirmationOpen() {
  return Boolean(instance?.dialog?.open);
}
