// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.deferredPrompt = e;
});

const swPath = document.currentScript?.dataset?.registerSw;
if (swPath && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(swPath)
      .then((registration) => console.log('SW registrado: ', registration.scope))
      .catch((err) => console.log('SW falhou: ', err));
  });
}
