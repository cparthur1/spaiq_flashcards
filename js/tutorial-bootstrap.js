// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

(function () {
  try {
    const scriptEl = document.currentScript;
    const mode = scriptEl?.dataset?.page || 'index';
    const homeHref = scriptEl?.dataset?.homeHref || (mode === 'index' ? 'index.html' : '../index.html');
    const tutorialSrc = scriptEl?.dataset?.tutorialSrc || (mode === 'index' ? 'js/tutorial.js' : '../js/tutorial.js');

    if (mode === 'index') {
      const hasShareParam = new URLSearchParams(window.location.search).has('share');
      if (hasShareParam) return;
    }

    const isForceReplay = sessionStorage.getItem('flashcards_tutorial_force_replay') === 'true';
    const isCompleted = localStorage.getItem('flashcards_tutorial_completed') === 'true';
    const activeStep = localStorage.getItem('flashcards_tutorial_step');
    const isSharedNewUser = mode === 'game' && (
      sessionStorage.getItem('flashcards_shared_new_user_tutorial') === 'true' ||
      activeStep === 'SHARED_ASK' ||
      activeStep === 'SHARED_TEACH'
    );

    const setReplayHelper = () => {
      window.replayTutorial = function () {
        localStorage.removeItem('flashcards_tutorial_completed');
        localStorage.removeItem('flashcards_tutorial_step');
        sessionStorage.setItem('flashcards_tutorial_force_replay', 'true');
        window.location.href = homeHref;
      };
    };

    if (isCompleted && !isForceReplay && !isSharedNewUser) {
      setReplayHelper();
      return;
    }

    if (!activeStep && !isForceReplay && !isSharedNewUser) {
      const hasPlayed = Boolean(
        localStorage.getItem('flashcardsSave') ||
        localStorage.getItem('flashcardsExam') ||
        localStorage.getItem('flashcardsNotebook') ||
        localStorage.getItem('flashcardsActiveMode') ||
        localStorage.getItem('flashcards_stats') ||
        localStorage.getItem('flashcardsStats') ||
        localStorage.getItem('flashcards_daily_streak') ||
        localStorage.getItem('flashcards_deck_slots') ||
        localStorage.getItem('flashcards_slots_manifest')
      );
      if (hasPlayed) {
        localStorage.setItem('flashcards_tutorial_completed', 'true');
        setReplayHelper();
        return;
      }
    }

    const script = document.createElement('script');
    script.type = 'module';
    script.src = tutorialSrc;
    script.defer = true;
    document.head.appendChild(script);
  } catch (e) {}
})();
