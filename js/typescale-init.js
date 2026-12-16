// SPDX-License-Identifier: GPL-2.0-only
/*
 * Copyright (C) 2026 Arthur <arthur.paludo.c@gmail.com>
 */

import { styles as typescaleStyles } from '../assets/vendor/material-web.bundle.js';
import './m3-loading-indicator.js';

if (typescaleStyles?.styleSheet) {
  try {
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, typescaleStyles.styleSheet];
  } catch (e) {
    console.warn('AdoptedStyleSheets error:', e);
  }
}
