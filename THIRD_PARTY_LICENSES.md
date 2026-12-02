<!-- SPDX-License-Identifier: GPL-2.0-only -->
# Third-Party Licenses & Vendored Notices

First-party source files in **Flashcards AI** are licensed under the **GNU General Public License v2.0 (`GPL-2.0-only`)** unless otherwise noted (see [LICENSE](./LICENSE) and [dev_guidelines/COPYRIGHT_AND_LICENSING.md](./dev_guidelines/COPYRIGHT_AND_LICENSING.md)).

Self-hosted vendor bundles inside [`assets/vendor/`](./assets/vendor/) and optional runtime CDN libraries retain their own upstream licenses and copyright notices:

| Component | Location / Channel | Version | Upstream License | Notice / Compatibility Note |
| :--- | :--- | :--- | :--- | :--- |
| **@material/web** (`material-web.bundle.js`) | `assets/vendor/material-web.bundle.js` | Built bundle | **Apache-2.0** | Copyright Google LLC. Loaded as a self-contained browser UI web-component library; see [COPYRIGHT_AND_LICENSING.md](./dev_guidelines/COPYRIGHT_AND_LICENSING.md#5-third-party-code-and-license-compatibility) regarding Apache-2.0 vs `GPL-2.0-only` redistribution considerations. |
| **DOMPurify** (`purify.min.js`) | `assets/vendor/purify.min.js` | `3.5.0` | **MPL-2.0 OR Apache-2.0** (dual-licensed) | Copyright Cure53 and contributors (`github.com/cure53/DOMPurify`). Selected dual-license upstream package; unmodified minified library artifact preserved with upstream header. |
| **PDF.js** (`pdf.min.js`, `pdf.worker.min.js`) | `assets/vendor/pdf.min.js`, `assets/vendor/pdf.worker.min.js` | `3.11.174` | **Apache-2.0** | Copyright Mozilla Foundation (`github.com/mozilla/pdf.js`). Runs in isolated dedicated Worker ([js/pdf-worker.js](./js/pdf-worker.js)) for client-side PDF rasterization/compression. |
| **Marked** | jsDelivr CDN (`marked@15.0.12`, SRI pinned) | `15.0.12` | **MIT** | Markdown rendering; permissive GPLv2-compatible license. |
| **KaTeX** | jsDelivr CDN (`katex@0.16.8`, SRI pinned) | `0.16.8` | **MIT** | Math typesetting; permissive GPLv2-compatible license. |
| **mammoth.js / JSZip / sql.js / fzstd / qrcodejs / html5-qrcode / jsPDF / LZString** | Dynamically loaded CDN scripts (SRI pinned where supported) | Pinned in JS loaders | **BSD-2-Clause / MIT / Apache-2.0 / GPLv3 dual** | Loaded on demand for optional `.docx`, `.apkg`, QR transfer, and PDF export features. |
| **Roboto Flex / Material Symbols Rounded / Bitcount Prop Single** | `assets/fonts/` & Google Fonts | Webfonts | **SIL OFL 1.1 / Apache-2.0** | Typography assets; fonts are distributed cleanly under font-specific open licenses. |

---

## Downstream Redistributor Guidance

- Any original modifications to first-party source files under `js/`, `worker/`, `css/`, `pages/`, `scripts/`, and `index.html` must comply with **`GPL-2.0-only`** and the **Developer Certificate of Origin (`DCO.txt`)**.
- Third-party vendor artifacts stored in `assets/vendor/` retain their original license headers intact and are tracked separately here for clear provenance and compliance audits.
