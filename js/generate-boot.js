// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

(function () {
  try {
    if (!localStorage.getItem('editing_deck')) return;
    const pref = localStorage.getItem('flashcards_language');
    const navLang = (navigator.language || '').toLowerCase();
    const lang = (pref === 'en-US' || pref === 'pt-BR')
      ? pref
      : ((navLang.startsWith('pt') || navLang.startsWith('es')) ? 'pt-BR' : 'en-US');
    const isEn = lang === 'en-US';

    const loader = document.createElement('div');
    loader.id = 'shared-deck-loader';
    loader.className = 'is-visible';
    loader.setAttribute('role', 'status');
    loader.setAttribute('aria-live', 'polite');

    const card = document.createElement('div');
    card.className = 'shared-loader-card';

    const stack = document.createElement('div');
    stack.className = 'shared-loader-stack';
    stack.setAttribute('aria-hidden', 'true');
    stack.innerHTML =
      '<div class="shared-loader-mini-card card-back"></div>' +
      '<div class="shared-loader-mini-card card-mid"></div>' +
      '<div class="shared-loader-mini-card card-front"><span class="material-symbols-rounded">style</span></div>';

    const titleEl = document.createElement('h2');
    titleEl.className = 'shared-loader-title';
    titleEl.textContent = isEn ? 'Loading deck...' : 'Carregando deck...';

    const subEl = document.createElement('p');
    subEl.className = 'shared-loader-subtitle';
    subEl.textContent = isEn ? 'Opening the flashcard editor' : 'Abrindo o editor de flashcards';

    const track = document.createElement('div');
    track.className = 'shared-loader-track';
    track.setAttribute('aria-hidden', 'true');
    track.innerHTML = '<div class="shared-loader-bar"></div>';

    card.append(stack, titleEl, subEl, track);
    loader.appendChild(card);
    document.body.appendChild(loader);
  } catch (e) {}
})();
