// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

window.dataLayer = window.dataLayer || [];
window.gtag = window.gtag || function gtag() {
  window.dataLayer.push(arguments);
};
window.gtag('js', new Date());
window.gtag('config', 'G-6JNRDNHL0N');

const adsConversionTarget = document.currentScript?.dataset?.adsConversion;
if (adsConversionTarget) {
  window.gtag('event', 'conversion', { send_to: adsConversionTarget });
}
