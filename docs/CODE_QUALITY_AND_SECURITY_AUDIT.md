# Spaiq Flashcards — Code Quality, Security, Stability & Best Practices Audit

- **Repository:** `cparthur1/spaiq_flashcards` (branch `main`, commit `c9aa926`)
- **Audit Date:** 2026-12-28
- **Scope:** GitHub Code Scanning (CodeQL) import + full manual audit of Cloudflare Worker backend (`worker/`), Firestore Security Rules (`firestore.rules`), Firebase Hosting & CSP (`firebase.json`), Frontend JS (`js/`), HTML/CSS/PWA/SW (`index.html`, `pages/`, `css/`, `sw.js`, `manifest.json`), i18n (`js/i18n.js`), vendor assets (`assets/vendor/`), tests (`tests/`, `worker/test/`), CI/CD (`.github/workflows/`), and utility scripts (`scripts/`).
- **Codebase Size:** ~64,498 lines across core source files (top 6 monoliths alone account for ~32,869 lines / >50%).

> **Deployment Security Notice:** `firebase.json` currently sets `"public": "."` and does **not** ignore `docs/**` or `dev_guidelines/**`. Before pushing or deploying this report to Firebase Hosting (or GitHub Pages), add `"docs/**"`, `"dev_guidelines/**"`, and other non-runtime files to `firebase.json` `"hosting.ignore"` (see [Section 2.3](#high-firebase-hosting-public--exposes-20-internal-files-125-mb)).

---

## Executive Summary

### Severity Overview

| Category | Critical | High | Medium | Low | Total |
|---|---:|---:|---:|---:|---:|
| **GitHub CodeQL Open Alerts (Verified)** | 0 | 15* | 5* | 13* (FP) | **33** |
| **Worker Backend & Billing Security** | 1 | 7 | 7 | 11 | **26** |
| **Firestore Security Rules** | 0 | 1 | 2 | 3 | **6** |
| **Frontend, Supply-Chain & Hosting Security** | 1 | 4 | 5 | 4 | **14** |
| **Stability, Race Conditions & Runtime Bugs** | 1 | 4 | 6 | 2 | **13** |
| **PWA, Performance, CSS, a11y & i18n** | 0 | 6 | 7 | 4 | **17** |
| **Architecture, Testing & CI/CD** | 0 | 1 | 6 | 3 | **10** |

*\*CodeQL breakdown by verified triage: **15 True Positives** (real production flaws), **5 Defense-in-Depth / Partial Mitigations**, and **13 False Positives** (8 test-only fetch mocks, 4 `<img>.src` assignments, 1 detached `<video>` blob URL).*

### Key Strengths Already in Place
- **Strong baseline frontend hygiene:** Zero inline `on*=` event handlers or non-JSON-LD inline `<script>` blocks across all 6 HTML files; zero `eval()`, `new Function()`, `document.write()`, `outerHTML`, or `insertAdjacentHTML`; all external `target="_blank"` anchors include `rel="noopener noreferrer"`.
- **Up-to-date DOMPurify & clean `<dialog>` foundation:** Vendored `DOMPurify 3.5.0` (`assets/vendor/purify.min.js`) patches recent 2026 CVEs; `js/dialogs.js` uses native `<dialog>` with `showModal()`, blur-free `::backdrop`, `@starting-style`, and queued promises.
- **Zero known npm dependency vulnerabilities:** `npm audit` reports `0` vulnerabilities in both root and `worker/`.
- **High historical remediation velocity:** 259 prior CodeQL alerts have already been fixed, `npm run lint` passes with 0 warnings, `js/i18n.js` maintains exact 1,835-key parity across `pt-BR` and `en-US` only, and `sw.js` has 0 broken precache paths.

### Top 6 Immediate Risks (P0)
1. **Firestore OCC ignores `HTTP 400 FAILED_PRECONDITION` + non-atomic Stripe claim-before-grant** (`worker/src/firestore.js:213`, `worker/src/index.js:431-546`) — concurrent quota retries fail instead of retrying, new users can bypass the 1-deck free limit, and transient errors after locking `processed_stripe_sessions/{id}` permanently forfeit a user's paid credit or R$ 67 18-month Pro plan.
2. **Production CSP blocks `html5-qrcode` from `unpkg.com`** (`js/transfer.js:71` vs `firebase.json:41`) — QR session scanning fails to load in production.
3. **Worker writes `stats: null`, breaking client-SDK Firestore sync** (`worker/src/index.js:1160`, `worker/src/firestore.js:416` vs `firestore.rules:124`) — violates `!('stats' in data)` and causes `PERMISSION_DENIED` on subsequent client writes to `/users/{uid}`.
4. **Inverted Gamepad edge detection** (`js/engine/input-controller.js:208`) — holding any gamepad button triggers card flips/ratings at ~60 times/sec instead of once per press.
5. **High-severity verified CodeQL production alerts** — unsanitized DOM-XSS round-trip in highlighter (`js/game.js:7531-7538`, #290/#291), `fileData.fileUri` hostname bypass (`worker/src/index.js:2439`, #297), Prototype Pollution in stats/mix trackers (`js/game.js:706`, `js/stats-tracker.js`, `js/stats-ai.js`, #172–#177/#270), and uncoerced stats `innerHTML` XSS (`js/stats.js:437,1494`, #157/#222).
6. **Known CVEs in vendored/CDN document libraries + 10.65 MB SW precache** — `pdf.js@3.11.174` (CVE-2024-4367) without `isEvalSupported: false`, `katex@0.16.8` (CVE-2024-28244/45/46), unverified CDN `importScripts` of `jspdf@2.5.1`, and a 5.27 MB unsubsetted icon font precached on first visit.

---

## Part 1 — Imported GitHub Code Scanning & Security Posture

### 1.1 Repository Security & CI Configuration Snapshot

| Control | Current State | Risk / Recommendation |
|---|---|---|
| **CodeQL Default Setup** | Enabled (`default` suite, weekly + push on `main`; JS/TS, Python, Actions) | Upgrade query suite from `default` to `security-extended` once the 33 open alerts are resolved. |
| **Secret Scanning & Push Protection** | Enabled (**0 open alerts**) | Enable `secret_scanning_validity_checks` and `secret_scanning_non_provider_patterns`. |
| **Dependabot Alerts & Updates** | **Disabled** (HTTP 403 on API) | Enable Dependabot alerts and automated security PRs for root + `worker/` + GitHub Actions. |
| **`main` Branch Protection** | **Not protected** (HTTP 404) | Require passing CI status checks (`test-and-build`) and block force pushes — direct pushes to `main` immediately deploy to production. |
| **Dual Hosting Deployment** | Both **Firebase Hosting** (`deploy.yml`) and **GitHub Pages** (`pages-build-deployment` + `CNAME` -> `flashcards.camblu.org`) run on push to `main` | Verify which host serves DNS for `flashcards.camblu.org`. GitHub Pages **ignores `firebase.json`**, stripping all CSP/security headers and serving raw repo files (`dev_guidelines/`, `worker/`, etc.). Disable GitHub Pages if Firebase Hosting is authoritative. |
| **CI & Deploy Workflows** | `.github/workflows/ci.yml` runs `node --check` + `npm test`, **not** `npm run lint`; `deploy.yml` does **not** deploy `firestore.rules`; actions use floating tags (`@v0`, `@v3`, `@v4`) | Add `eslint` to `devDependencies` and run `npm run lint` in `ci.yml`; pin third-party GitHub Actions to full commit SHAs; add `firestore.rules` syntax/emulator verification & controlled deploy. |

### 1.2 Complete Triage of All 33 Open GitHub CodeQL Alerts

Severity totals reported by GitHub: **22 High**, **11 Medium**. Verified engineering triage below:

#### A. True Positives — Real Production Issues (15 Alerts)

| # | GitHub Sev | Rule (CWE) | Location | Root Cause & Impact | Concrete Fix |
|---:|---|---|---|---|---|
| **[#297](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/297)** | High | `js/incomplete-url-substring-sanitization` (CWE-20) | `worker/src/index.js:2439` | `p.fileData.fileUri.includes('generativelanguage.googleapis.com')` can be spoofed via query/path/subdomain (e.g. `https://evil.test/?generativelanguage.googleapis.com`), allowing Clube CAMBLU users to force routing onto the owner's AI Studio `GEMINI_API_KEY`. Also exposes unvalidated `fileData.fileUri` pass-through across `/api/ai/{generate,tutor,stats}`. | Parse via `new URL(uri)` and require `protocol === 'https:' && hostname === 'generativelanguage.googleapis.com' && /^\/v1beta\/files\/[A-Za-z0-9._-]+$/.test(pathname)`. Strip/reject any untrusted `fileData.fileUri` in `contents`. |
| **[#291](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/291)**, **[#290](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/290)** | High | `js/xss`, `js/xss-through-dom` (CWE-79, CWE-116) | `js/game.js:7538` | `persistHighlightedContent()` reads `bodyElem.innerHTML` (L7531) and `answerSource.innerHTML` (L7536) unsanitized, saves them to `localStorage` + cloud sync, and writes `ankiAnswerText.innerHTML = currentQuestion.answer` (L7538) without `sanitizeHtml()`. Enables mXSS / persisted DOM XSS across devices. | Sanitize all three sites: `sanitizeHtml(descHtml)` at L7531, `sanitizeHtml(answerSource.innerHTML)` at L7536, and `ankiAnswerText.innerHTML = sanitizeHtml(currentQuestion.answer)` at L7538. |
| **[#222](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/222)** | High | `js/xss` (CWE-79, CWE-116) | `js/stats.js:1494` | `bestStreak` from `statsData.allTime.bestStreakAllTime` (`localStorage`/Firestore) is interpolated uncoerced into `alltimeBestStreak.innerHTML`. Tampered/corrupted stats JSON containing HTML executes script. | Coerce `const bestStreak = Math.max(0, Number(statsData.allTime?.bestStreakAllTime) || 0)` and render via `span.textContent = String(bestStreak)`. |
| **[#157](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/157)** | High | `js/xss` (CWE-79, CWE-116) | `js/stats.js:437-448` | `item.correct` and `item.total` from `byType[key]` (`localStorage`/Firestore) are interpolated into `row.innerHTML` (L443) without `Number()` coercion. If `item.total` is `1` and `item.correct` is an HTML payload, XSS triggers. | Coerce `total = Math.max(0, Number(item.total) || 0)` and `correct = Math.max(0, Number(item.correct) || 0)` (or build DOM with `textContent`). |
| **[#270](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/270)** | Medium | `js/prototype-polluting-assignment` (CWE-471, CWE-915) | `js/game.js:706` | `mixDeckStatsTracker` (L538) is a plain `{}` indexed by deck title (`deckName`). A shared/imported deck named `"__proto__"` resolves to `Object.prototype` (truthy), so L652–653 and L706 (`stats.correctCount = ...`) pollute `Object.prototype`. | Replace `let mixDeckStatsTracker = {}` with `const mixDeckStatsTracker = new Map()` and use `.get()`/`.set()`/`.clear()`. |
| **[#177](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/177)**, **[#176](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/176)**, **[#175](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/175)**, **[#174](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/174)**, **[#173](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/173)** | Medium | `js/prototype-polluting-assignment` (CWE-471, CWE-915) | `js/stats-tracker.js:481, 482, 584, 585, 586` | `sess.strugglingCards` is a plain `{}` keyed by `card.description`. A card with `description: "__proto__"` or `"constructor"` mutates `Object.prototype` / `Object`. **Same unflagged bug exists on `sess.byTopic[cardTopic]` (L421–423) and `sess.cardAnswers[sig]` (L427–441).** | Guard all dynamic keys against `FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])`, check `Object.hasOwn(obj, key)` before reading/writing, and hydrate dynamic maps with `Object.create(null)`. |
| **[#172](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/172)** | Medium | `js/prototype-polluting-assignment` (CWE-471, CWE-915) | `js/stats-ai.js:515` | `topicsMap` (L480) is a plain `{}` keyed by `card.topic`. A card with `topic: "__proto__"` mutates `Object.prototype` at L504, L515, L533–544. **Same unflagged bug affects `subjectsMap[subj]` (L407–436) and `cardTopicsBySignature[sig]` (L492–494).** | Convert `topicsMap`, `subjectsMap`, and `cardTopicMap` to `new Map()`, and guard `cardTopicsBySignature` with `Object.hasOwn` + forbidden-key filtering. |
| **[#235](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/235)**, **[#234](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/234)**, **[#232](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/232)** | High | `js/tainted-format-string` (CWE-134) | `js/share-manager.js:155, 617, 622` | `console.warn(\`[ShareManager] ... (${shareSlug}):\`, err)` passes URL-controlled `shareSlug` (`?share=...`) into the format-string first argument of `console.warn` (`%s`, `%c`, `%o`). | Use a static format string and pass `shareSlug` as a separate parameter: `console.warn('[ShareManager] ...:', shareSlug, err);`, and validate `shareSlug` against `/^[a-zA-Z0-9_-]{4,64}$/` on ingress. |

#### B. Defense-in-Depth & Partial Mitigations (5 Alerts)

| # | GitHub Sev | Rule (CWE) | Location | Verification & Real Residual Issue | Concrete Fix |
|---:|---|---|---|---|---|
| **[#294](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/294)** | High | `js/incomplete-url-scheme-check` (CWE-20, CWE-184) | `js/utils.js:240` | L240 uses a partial denylist before L243–252's allowlist. Manual audit uncovered 4 real gaps in the allowlist: (1) `replace(/[<"']/g, '')` omits `>` and `\x00-\x1F`; (2) `assets/[a-zA-Z0-9_./ -]+` permits `..` traversal; (3) `http(s)://` isn't parsed via `new URL()`; (4) `js/account-modal.js:305` misuses `sanitizeImageUrl` for `<a href>` (`invoiceUrl`), permitting `data:image/...` or `blob:` links. | Drop the L240 denylist for a strict pure allowlist: strip control chars, parse `http(s):` via `new URL()`, reject `..` in `assets/` paths, keep raster `data:image/...;base64,...` only. Create a separate `sanitizeHttpUrl(url)` (`https:` only) for `<a href>` links. |
| **[#279](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/279)**, **[#278](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/278)**, **[#275](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/275)** | High | `js/incomplete-multi-character-sanitization` (CWE-20, CWE-80, CWE-116) | `js/engine/apkg-importer.js:273-275, 338-341` | Downstream `[<>]` stripping (L349–358) and DOMPurify prevent XSS, so exploitability is blocked today. However, regex-based HTML stripping breaks on `>` inside attribute values or unclosed `<script`/`<style`/`<iframe` tags, leaking raw code/CSS text into imported Anki cards (and L338–341 is a `<i>`/`<em>` converter). | Replace regex HTML-to-Markdown conversion with `new DOMParser().parseFromString(rawHtml, 'text/html')`, strip `script, style, iframe, noscript, object, embed, link, meta`, and traverse the DOM tree (keep a non-regex fallback for non-DOM tests). |
| **[#251](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/251)** | High | `js/xss` (CWE-79, CWE-116) | `js/slot-manager.js:600-634` | `newDeckTitle` and `slot.title` are `escapeHtml()`-escaped (L547, L569), **but** `safeNewTitle` is double-escaped (`escapeHtml(t(..., { title: safeNewTitle }))` at L549/553/556), causing `&amp;` rendering bugs, and `t()`/`countLabel` are injected directly into `modal.innerHTML`. | Pass raw `newDeckTitle` into `t()`, build modal nodes with `document.createElement` + `textContent` (matching `js/dialogs.js`), and eliminate double-escaping. |

#### C. False Positives — Clean Up to Achieve Zero-Noise CodeQL (13 Alerts)

| Alerts | Rule | Locations | Why False Positive | Cleanup Action |
|---|---|---|---|---|
| **[#295](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/295)**, **[#293](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/293)**, **[#292](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/292)**, **[#289](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/289)**, **[#288](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/288)**, **[#287](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/287)**, **[#284](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/284)**, **[#283](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/283)** (8 alerts) | `js/incomplete-url-substring-sanitization` | `worker/test/quality-fixes.test.mjs:463,590,761`, `worker/test/security-hardening.test.mjs:236,242,665,668` | Unit-test `globalThis.fetch` mocks routing by `urlStr.includes(...)`. Not production code. | Parse `const { hostname } = new URL(urlStr)` once in test fetch mocks and compare exact `hostname === '...'` (clears all 8 alerts cleanly without dismissing). |
| **[#280](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/280)**, **[#269](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/269)**, **[#265](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/265)**, **[#259](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/259)** (4 alerts) | `js/client-side-unvalidated-url-redirection` | `js/game.js:498`, `js/image-editor-modal.js:351,398,443` | Assigns already `sanitizeImageUrl()`-validated URLs to `<img>` `.src`, not a navigation/redirect or `<script>`/`<iframe>`. | Add `instanceof HTMLImageElement` guards and upgrade `sanitizeImageUrl()` to `new URL()` (per #294). |
| **[#296](https://github.com/cparthur1/spaiq_flashcards/security/code-scanning/296)** (1 alert) | `js/xss-through-dom` | `js/video-processor.js:133` | Assigns `URL.createObjectURL(file)` (`blob:`) to a detached `<video>` never mounted in DOM (used only to draw JPEG frames to `<canvas>`, revoked in `finally` L201). | Add `if (!(file instanceof Blob))` and `objectUrl.startsWith('blob:')` runtime guards; dismiss if CodeQL still flags. |

### 1.3 Audit of Dismissed (3) & Historical Fixed (259) Alerts

- **Dismissed Alerts (#11, #12, #13 — all marked `won't fix` without comment):**
  - **#12 (`js/game.js:1218`) & #13 (`js/generate.js:385`)** (`js/clear-text-storage-of-sensitive-data`): Historical client-side Gemini API key storage was fully decommissioned in favor of the Cloudflare Worker. **Verdict: Safe**, with one minor residual improvement: in `js/game.js:8679`, set the Pro REST Stats API key via `input.value` programmatically and mask it in the cURL snippet until revealed rather than embedding it in `innerHTML`.
  - **#11 (`js/generate.js:835`)** (`js/xss-through-dom`): Historically flagged `addAiChatGeneratingBubble` / `selectCardType`, both of which now use `escapeHtml()` / `sanitizeImageUrl()`. **Verdict: Safe**.
- **Historical Fixed Alerts (259 total):** Mostly `clear-text-storage-of-sensitive-data` (86), `xss-through-dom` (75), `incomplete-multi-character-sanitization` (32), `xss` (20), `prototype-polluting-assignment` (16), and `client-side-unvalidated-url-redirection` (13) — demonstrating steady security hardening over time.

---

## Part 2 — Independent Security Audit

### 2.1 Cloudflare Worker Backend (`worker/`)

#### [CRITICAL] Firestore OCC Ignores `HTTP 400 FAILED_PRECONDITION` & Non-Atomic Stripe Claim-Before-Grant
- **Locations:** `worker/src/firestore.js:213-228, 490-495`, `worker/src/index.js:431-546, 2338-2404`
- **Root Causes:**
  1. Firestore REST API returns **HTTP `400 Bad Request`** with `error.status === "FAILED_PRECONDITION"` (not `409`/`412`) when `currentDocument.updateTime` fails. `firestore.js:213` only checks `res.status === 409 || res.status === 412`. Under concurrent requests, quota OCC retries abort immediately with `503` instead of retrying.
  2. `claimAndGrantExtraGeneration` and `claimAndActivate18MonthPro` (`index.js:431-546`) first create `processed_stripe_sessions/{sessionId}`, then patch `/users/{uid}` in a **separate HTTP request**. If the second write fails (transient 503, conflict exhaustion, or the HTTP 400 bug), the session is permanently locked as claimed and the user **permanently loses their paid credit or R$ 67 18-month Pro plan** even when Stripe retries the webhook.
  3. **First-time user free-deck race (`index.js:2338`):** When `userMeta` is `null`, `patchOpts` is `{}` instead of `{ exists: false }`. Concurrent requests from a brand-new user all read `freeAiDeckUsed: false` and bypass the 1-deck free limit.
- **Fix:**
  - Parse Firestore error JSON in `firestore.js:213, 490` and map `res.status === 409 || res.status === 412 || (res.status === 400 && ['FAILED_PRECONDITION', 'ABORTED', 'ALREADY_EXISTS'].includes(errStatus))` to `err.code = 'CONFLICT'`.
  - Use `{ exists: false }` when `userMeta` is `null` (`index.js:2338`), and avoid firing `ctx.waitUntil` writes against `/users/{uid}` before quota commit completes.
  - Replace two-step claim+grant in `claimAndGrantExtraGeneration` and `claimAndActivate18MonthPro` with a single atomic Firestore REST `documents:commit` batch (precondition `exists: false` on `processed_stripe_sessions/{id}` + atomic `fieldTransforms` increment / subscription update on `users/{uid}`).

#### [HIGH] Stripe Webhook Missing Refund/Dispute Handling, Silent Error Swallowing & Destructive Data Wipe
- **Locations:** `worker/src/index.js:562-633, 912-915, 1853, 2638-2807`
- **Issues:**
  1. `charge.refunded` and `charge.dispute.created` are unhandled — refunded/disputed `pro_18m` or `extra_deck` purchases retain entitlements indefinitely.
  2. `deactivateStripeSubscriptionIfNoFallback` (`index.js:562-633`) does **not** check for an active `pro_18m` package before revoking Pro and calling `clearUserCloudData` (permanently deleting all decks, notebook, stats, API keys). Worse, if the Clube CAMBLU API has a transient outage during `customer.subscription.deleted` (`index.js:589`), `cambluCheck` returns `null` and a Clube member's cloud data is **permanently wiped**.
  3. `customer.subscription.updated` and `invoice.payment_failed` swallow write errors with `.catch(() => {})` (`index.js:2745-2765, 2785-2788`) and return `200 OK`, preventing Stripe retries on transient Firestore/Auth failures.
  4. The `else` branch at `index.js:1853, 2707` grants `pro_monthly` without asserting `session.mode === 'subscription'` or validating expected price/product IDs.
- **Fix:** Handle `charge.refunded` / `charge.dispute.created`; check active `pro_18m` and cached valid CAMBLU status before revoking; replace immediate hard deletion of user decks with a grace period / read-only retention policy; propagate Firestore/Auth failures as HTTP 500 in webhooks so Stripe retries; assert `session.mode === 'subscription'`.

#### [HIGH] `/api/ai/upload-media` Storage DoS (No Rate Limit, Fail-Open Turnstile, Chunked >100 MB Bypass)
- **Locations:** `worker/src/index.js:647-649, 2173-2229`, `worker/src/gemini.js:743-833`
- **Issues:**
  - No rate limiting for authenticated free or anonymous callers.
  - `verifyTurnstileToken` (`index.js:647`) fails open (`{ ok: true, skipped: true }`) when `TURNSTILE_SECRET_KEY` is unset (absent from `wrangler.jsonc` and `.dev.vars.example`).
  - Omitting `Content-Length` (chunked transfer) skips the 100 MB check at `index.js:2201-2205`, allowing unlimited upload bytes that can exhaust the project's 20 GB Google AI Studio Files API storage quota.
  - `uploadMediaToGeminiFilesApi` lacks `AbortSignal.timeout`, polls synchronously for up to 60s, and returns raw Google error bodies (`errText.slice(0, 200)`) at `index.js:2226`.
- **Fix:** Require auth (or strict fail-closed Turnstile + distributed rate limit + smaller anonymous cap), enforce a streaming `TransformStream` byte cap, add `AbortSignal.timeout`, validate `uploadUrl` origin and `fileInfo.name` (`^files/[A-Za-z0-9._-]+$`), and return sanitized error codes.

#### [HIGH] Unlimited Pro AI Endpoints Act as an Unconstrained Gemini Proxy
- **Locations:** `worker/src/index.js:2256-2261, 2446-2620`
- **Issues:**
  - `/api/ai/tutor`, `/api/ai/stats`, `/api/ai/decision`, and `/api/ai/generate` (`isNewDeck: false`) have **no per-user rate limit** and proxy client-controlled `systemInstruction`, `contents`, `toolConfig`, and `googleSearch` directly to Gemini.
  - `/api/ai/tutor` and `/api/ai/stats` accept `reqBody.model: 'flash'` (`gemini-3.8-flash`) via `sanitizeGeminiModel` (`index.js:2522, 2602`) even though their intended model is `flashLite`.
- **Fix:** Enforce per-UID RPM/RPD rate limits on all unlimited AI routes, lock `/api/ai/tutor` and `/api/ai/stats` to `flashLite`, move or strictly bound `systemInstruction` server-side, validate `toolConfig`, and sanitize `fileData.fileUri`.

#### [HIGH] `hasLegacyClaim` Fail-Open Grants Pro While `past_due` or on Firestore Outage
- **Locations:** `worker/src/camblu-clube.js:247-255`, `worker/src/index.js:876-881, 1976-1981`
- **Issues:** `hasLegacyClaim` treats `user.pro === true` as active Pro whenever `existingSub?.status` is not `'canceled'|'inactive'|'expired'` (so `past_due` stays Pro indefinitely). Moreover, `/api/user/status` (`index.js:879`) and `/api/subscription/details` (`index.js:1979`) swallow Firestore read failures and continue with `userDoc = null`, causing `hasLegacyClaim` to fail open as active Pro with `monthlyUsed = 0`.
- **Fix:** Accept only `status === 'active' || status === 'trialing'`; fail closed with `503` on Firestore read errors in `/api/user/status` and `/api/subscription/details`; explicitly set `subscription.status = 'inactive'` when removing a user from `pro_whitelist`.

#### [HIGH] Unauthenticated Checkout Spam & Broken Anonymous `extra_deck` Verification Flow
- **Locations:** `worker/src/index.js:794-868, 1742-1873`
- **Issues:** `/api/create-checkout-session`, `/api/create-extra-deck-session`, and `/api/payment/verify` accept unauthenticated requests with no rate limit or Turnstile. Furthermore, anonymous `extra_deck` purchases verified at `index.js:1836-1851` return `{ paid: true }` without issuing a server-signed single-use generation token — leaving an anonymous buyer with no server-verified way to redeem their paid deck (and vulnerable to IP rate-limit 429s).
- **Fix:** Require Firebase Auth on `/api/create-checkout-session`; rate-limit/Turnstile-gate anonymous checkout if kept; issue a short-lived HMAC-signed single-use redemption token (bound to `session.id`, consumed atomically in Firestore) for anonymous `extra_deck` purchases.

#### [HIGH] API Key Plaintext Storage, Timing-Unsafe Check & 4-Read Amplification DoS on `/api/v1/stats`
- **Locations:** `worker/src/index.js:1186-1357`, `worker/src/firestore.js:524-570`
- **Issues:**
  1. Plaintext `apiKey` is stored on `/users/{uid}` (readable by the client SDK under `firestore.rules:273`) and returned on every `GET /api/user/api-key`, negating `apiKeyHash`.
  2. Comparison at `index.js:1347-1348` uses `===` instead of `crypto.subtle.timingSafeEqual`.
  3. Every invalid `fc_live_<32hex>` request to `/api/v1/stats` triggers **4 unthrottled Firestore reads** (`api_keys/{hash}`, `api_keys/{raw}`, `runQuery users.apiKeyHash`, `runQuery users.apiKey`), creating a cost-amplification DoS. Accepting `?api_key=`/`?key=` in the query string also leaks keys to logs/referrers.
- **Fix:** Move to show-once API keys (store only `apiKeyHash` + masked prefix/last4), compare SHA-256 buffers with `crypto.subtle.timingSafeEqual`, rate-limit `/api/v1/stats` by IP, deprecate query-param keys, and sunset plaintext lookups.

#### [MEDIUM] Additional Worker Security Findings
1. **JWKS `cachedPublicCryptoKeys` bypasses `jwksExpiry` (`worker/src/google-auth.js:167-191`):** A `kid` hit returns the cached `CryptoKey` without checking `Date.now() >= jwksExpiry`, trusting rotated/revoked Google keys for the isolate's lifetime. Also reject oversized JWTs (`> 8192` bytes).
2. **Daily Goal Webhook trigger abuse (`worker/src/index.js:1669-1739`):** Trusts client-supplied `date`, `cardsReviewed`, and `dailyGoal` with no rate limit and no `updateTime` OCC — a Pro user can supply arbitrary dates to use the Worker as an unlimited outbound HTTPS POST relay. Restrict `date` to ±1 day of server UTC date, enforce cooldown + OCC, and sign payloads with an optional HMAC header (`X-Spaiq-Signature`).
3. **`parseJsonBody` OOM buffering (`worker/src/index.js:298-313`):** Chunked requests omitting `Content-Length` are fully buffered via `await request.text()` before checking `maxBytes`, risking isolate OOM (128 MB limit). Stream via `request.body.getReader()` and abort with `413` as soon as cumulative bytes exceed `maxBytes`.
4. **Non-atomic / unconfigured unauthenticated rate limiter (`worker/src/index.js:680-729`, `worker/wrangler.jsonc`):** `TRIAL_RATE_LIMITER` is missing from `wrangler.jsonc`; `caches.default` is per-PoP, non-atomic, and a no-op on `*.workers.dev`; `getClientIpAddress` (`index.js:640`) falls back to spoofable `X-Forwarded-For`. Bind Cloudflare `ratelimits` or a Durable Object in `wrangler.jsonc` and trust only `CF-Connecting-IP` in production.
5. **Camblu Clube indefinite offline fallback (`worker/src/camblu-clube.js:67-71, 128-151, 296-298`):** When `validUntil` is `null` and the CAMBLU API fails, `cachedCamblu.validNotExpired` stays `true` indefinitely with no max-staleness TTL on `checkedAt`. Cap offline grace (e.g., 24h).
6. **Production localhost origins (`index.js:30-39`, `stripe.js:39-48`):** Gate `http://localhost:*` / `127.0.0.1:*` behind an explicit dev env flag instead of enabling them in production.
7. **Raw Stripe error leaked (`index.js:2165`) & inconsistent security headers on auth errors (`index.js:776-790`):** Return generic error codes from `/api/subscription/reactivate` and include `Cache-Control: no-store` + `X-Content-Type-Options: nosniff` on `authenticateUser` error responses.

---

### 2.2 Firestore Security Rules Audit (`firestore.rules`)

**Red-Team Assessment Score: `3.5 / 5`** *(Good ownership isolation, Pro custom-claim gating, and `hasOnly` allowlists — lowered by a real Worker-vs-Rules compatibility breakage and unbounded map/document storage risks.)*

| Audit Criterion | Severity | Finding (`firestore.rules`) | Recommendation |
|---|---|---|---|
| **Business Logic vs. Rules** | **High** | **`stats: null` Worker Mismatch (`L124` vs `worker/src/index.js:1160`, `firestore.js:416`):** Rule requires `!('stats' in data)` on every client update to `/users/{userId}`, but the Worker writes `stats: null` (leaving the key present) instead of deleting the field. Any subsequent client-SDK sync fails `PERMISSION_DENIED`. Similarly, Worker allows `slots.length <= 30` (`index.js:1032`) while `L127` caps `deckSlots.size() <= 10`. | Implement a `DELETE_FIELD` sentinel in `worker/src/firestore.js` (mask field without body value) and align slot array limits across Worker and `firestore.rules`. |
| **Storage Abuse / Resource Exhaustion** | **Medium** | **Unvalidated/unbounded maps on writable collections:** `/shares/{shareSlug}` (`L180`: `deckData is map`), `/decks/{deckId}` (`L145`: `deckData is map`), `/users/{userId}` (`L127-130`: `deckSlots`, `notebookSlot`, `settings`, `dailyStreak`), and `/user_stats/{userId}` (`L160`: `stats is map`) validate only top-level type, not nested structure or element sizes. Any verified Google user (non-Pro included) can create unlimited 1 MiB `/shares/{shareSlug}` docs with arbitrary slugs (only `!shareSlug.matches('^gorit-.*')`, no regex whitelist). | Enforce a slug regex (`^[a-zA-Z0-9_-]{6,64}$`) and required fields (`title`, `deckData`, `createdAt`, `updatedAt`) on Flashcards share `create`; move share creation behind a rate-limited Worker endpoint if storage abuse becomes a concern. |
| **Update Bypass** | **Medium** | **Optional fields on Flashcards share `create` (`L166-185`):** `createdAt`, `title`, and `deckData` are optional on `create`. A user can omit `createdAt` on create and freely mutate it later (`L239` only freezes `createdAt` if present in `resource.data`). Also `allow get: if true` (`L228`) exposes soft-deleted shares (`deleted == true`) and `/decks/{deckId}` `isShared == true` (`L256`) exposes `ownerUid` to unauthenticated readers. | Require `createdAt`, `updatedAt`, `title`, and `deckData` via `hasAll([...])` on Flashcards share `create`; confirm whether soft-deleted shares must return content or only metadata; strip/avoid exposing `ownerUid` on public shared docs where unnecessary. |
| **Authority Source & Field Protection** | **Low** | **`protectedUserFields()` drift (`L65-84`):** Omits newer server-only Worker fields (`apiKeyHash`, `pendingCheckoutSessionId`, `pendingCheckoutPlan`, `pendingCheckoutUpdatedAt`, `updatedAt`). Currently safe thanks to `hasOnly(allowedClientUserSyncFields())`, but the denylist comment/function is stale. Also missing explicit deny block for `/processed_stripe_sessions/{id}` (relying on catch-all `L309`). | Add the 5 missing fields to `protectedUserFields()` and add an explicit `match /processed_stripe_sessions/{id} { allow read, write: if false; }` rule for clarity. |
| **Field-Level vs. Identity-Level Security** | **Pass** | All `hasOnly()` / `diff()` rules on `/users/{userId}`, `/decks/{deckId}`, `/user_stats/{userId}`, and `/shares/{shareSlug}` are properly paired with `isGoogleAuth()` / `isProOwner()` / `resource.data.ownerUid == request.auth.uid`. | Keep pairing ownership checks with schema checks; add `resource != null` guard on `/decks/{deckId}` `delete` (`L266`) for defensive consistency. |
| **Type Safety** | **Low** | `isValidGoritSync` (`L104-120`) validates `subjects` as a `list <= 200` and `isValidGoritSubjectShare` (`L221-222`) validates `contents` as a `list <= 500`, without bounding per-item size. | Document the 1 MiB Firestore document cap and enforce client/server payload caps before write. |

---

### 2.3 Frontend, Supply-Chain & Hosting Security

#### [CRITICAL] Production CSP Blocks `html5-qrcode` (`js/transfer.js:71` vs `firebase.json:41`)
- `js/transfer.js:71` loads `https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js`, but `firebase.json:41` `script-src` only allows `cdn.jsdelivr.net` and `cdnjs.cloudflare.com` (**not `unpkg.com`**; `sw.js:211-217` also omits `unpkg.com`). The QR scanner ("Receber Sessão") breaks in production.
- **Fix:** Switch to `https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js` (or vendor locally) with a verified `sha384` SRI hash.

#### [HIGH] Vendored `pdf.js@3.11.174` Vulnerable to Arbitrary JS Execution (CVE-2024-4367)
- **Locations:** `assets/vendor/pdf.min.js`, `assets/vendor/pdf.worker.min.js`, `js/pdf-worker.js:2, 18`
- PDF.js `< 4.2.67` allows arbitrary JS execution via crafted PDF font matrices when `isEvalSupported` defaults to `true`. `js/pdf-worker.js:18` calls `pdfjsLib.getDocument({ data: arrayBuffer, disableWorker: true })` without `isEvalSupported: false`.
- **Fix:** Upgrade vendored PDF.js to `>= 4.2.67` (latest 4.x/5.x) **and** pass `isEvalSupported: false`.

#### [HIGH] Unverified CDN `importScripts` & Outdated `jsPDF@2.5.1` (Multiple 2025–2026 CVEs)
- **Location:** `js/pdf-worker.js:3` (`importScripts('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js')`)
- `importScripts()` cannot enforce Subresource Integrity, fails offline if uncached, and `jspdf@2.5.1` is affected by `CVE-2025-68428`, `CVE-2026-25755`, `CVE-2026-31938`, `CVE-2026-25535`, `CVE-2026-24043`.
- **Fix:** Upgrade to `jspdf >= 4.2.1` and vendor locally in `assets/vendor/` (lazy-loaded by the worker, not precached on `index.html`).

#### [HIGH] `katex@0.16.8` Affected by 3 Known CVEs (DoS via Untrusted Decks)
- **Locations:** `pages/game.html:55-56`, `pages/generate.html:55-56`, `pages/bulk-add.html:35-36`, `pages/how-to-write-good-flashcards.html:51-52`, `js/utils.js:474`
- Affected by `CVE-2024-28244` (`maxExpand` DoS bypass freezing the main thread before DOMPurify runs), `CVE-2024-28245`, and `CVE-2024-28246` (fixed in `0.16.10+`).
- **Fix:** Upgrade KaTeX CSS+JS to `0.16.11+` with updated `sha384` SRI hashes and pass `maxExpand: 1000, maxSize: 10` at `js/utils.js:474`.

#### [HIGH] Firebase Hosting `"public": "."` Exposes 20 Internal Files (1.25 MB)
- **Location:** `firebase.json:6-18`
- `hosting.ignore` omits `dev_guidelines/**`, `docs/**`, `demo/**`, and root files — publicly serving **20 non-runtime files (1,245.7 KB)** including `dev_guidelines/agent_notebook.txt`, `dev_guidelines/GAME_ARCHITECTURE_AND_RULES.md` (with hardcoded local paths `file:///home/chief_arthur/...`), `docs/mapeamento_funcoes_game.pdf` (965 KB), `package.json`, `package-lock.json`, `changelog.txt` (111 KB), and `css/tailwind-input.css`.
- **Fix:** Add `"dev_guidelines/**"`, `"docs/**"`, `"demo/**"`, `"package.json"`, `"package-lock.json"`, `"tailwind.config.js"`, `"css/tailwind-input.css"`, `"changelog.txt"`, `"readme.md"`, `"CONTRIBUTING.md"`, `"DCO.txt"`, `"CNAME"` to `firebase.json` `"hosting.ignore"`.

#### [HIGH] DOMPurify SVG `<image>` Bypass & Permissive Inline `style` Denylist (`js/utils.js:146-225`)
- `sanitizeHtml()` enables `svg: true` and `afterSanitizeAttributes` validates `A` and `IMG`, **but omits SVG `<image>`** (`href`/`xlink:href`), allowing `<svg><image href="https://tracker.example/x.png"/></svg>` to bypass `sanitizeImageUrl()` and `referrerpolicy="no-referrer"`.
- `sanitizeInlineStyleValue()` (`L146-164`) blocks only 8 CSS properties; attackers can inject `transform: scale(50)`, `width: 99999px`, `opacity: 0`, or `pointer-events: none` in shared decks to deface the UI.
- **Fix:** Forbid SVG `['image', 'use', 'foreignObject']` (or sanitize their `href`/`xlink:href`) and replace `sanitizeInlineStyleValue()` with a strict CSS property **allowlist** (`color`, `background-color`, `font-weight`, `font-style`, `text-decoration`, `text-align`, `vertical-align`, plus KaTeX-safe layout properties).

#### [MEDIUM] Additional Frontend & CSP Hardening Gaps
1. **Chart.js missing SRI & untrusted config spread (`pages/{game,generate,bulk-add}.html`, `js/chart-renderer.js:8,41-46,86-162`):** `chart.js@4.4.7` lacks `integrity="sha384-..."`, and `normalizeChartConfig()` spreads raw `...userOptions`/`...userPlugins` (allowing `devicePixelRatio: 50` canvas OOM DoS from a shared deck's ```` ```chart ```` block). Add SRI and replace spread with a strict option allowlist + dataset/label count caps (`<= 12` datasets, `<= 100` points).
2. **Additional uncoerced stats `innerHTML` sinks (`js/stats.js:807-823, 859-877, 1440-1446, 1586`):** Same pattern as CodeQL #157/#222 (`cardsCount`, `correctCount`, `answeredCount`, `acc`, `totalSessions`, `count`, `diff`). Coerce with `Number(...) || 0` or use `textContent`.
3. **Production CSP & HSTS tightening (`firebase.json:19-45`):** Remove `http://localhost:8787 http://127.0.0.1:8787` from production `connect-src`, drop `http:` from `img-src`, narrow `https://*.firebaseapp.com` in `frame-src` to `https://flashcards-ead57.firebaseapp.com`, add `form-action 'self'; upgrade-insecure-requests`, and add `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
4. **Live Stripe publishable key on `localhost` (`js/config.js:29`), unexpiring Pro localStorage cache (`js/explore-modal.js:40-70`), & always-on debug console (`js/console.js:1-200`):** Use `pk_test_...` on localhost, add a 24h TTL to `spaiq_pro_cache_<uid>`, and gate `console.js` behind `localhost` or `?debug=1`.
5. **`fetchWithAuth` resilience (`js/backend-api.js:11-28`):** Add `AbortController` timeout and a single automatic retry with `getCurrentUserToken(true)` on HTTP `401` (expired token after tab sleep).

---

## Part 3 — Stability, Reliability & Runtime Bugs

| Severity | Issue | Location | Impact & Concrete Fix |
|---|---|---|---|
| **Critical** | **Inverted Gamepad Rising-Edge Detection** | `js/engine/input-controller.js:205-211` | `const wasPressed = !lastGamepadButtonState[key]; return pressed && !wasPressed;` is logically inverted: ignores frame 1, then fires **~60 times/sec** while held, flipping and rating dozens of cards instantly. **Fix:** `const wasPressed = Boolean(lastGamepadButtonState[key]);`. |
| **High** | **Cloud Sync Hydration Race Condition** | `js/slot-manager.js:1200-1203, 1468-1503` | `loadSlotsFromCloud()` sets `cloudHydratedForUid = user.uid` (L1477) *before* `await getCloudSlots()` resolves and never resets it on `catch` (L1499). A concurrent `syncSlotsToCloud()` can overwrite Firestore with stale/empty local slots. **Fix:** Track an in-flight `cloudHydrationPromise` awaited by `syncSlotsToCloud()`, and only mark hydrated after success. |
| **High** | **IndexedDB Connection Leak & Uncommitted Writes** | `js/pending-generation.js:13-28, 87-176` | Opens a new `IDBDatabase` handle per call without ever calling `db.close()` — blocking `indexedDB.deleteDatabase('spaiq_flashcards_db')` during account logout/wipe (`slot-manager.js:2159`). Also resolves on `req.onsuccess` instead of `tx.oncomplete` (data loss risk before Stripe redirect). **Fix:** Await `tx.oncomplete`, set `db.onversionchange = () => db.close()`, and close `db` in `finally`. |
| **High** | **Unhandled `localStorage` `QuotaExceededError`** | 165 of 168 `localStorage.setItem` calls across `js/` | Only 3 calls handle `QuotaExceededError`. Uncaught throws crash `game.js:7566,7586` (highlighter), `generate.js:527-531` (editor auto-sync), `stats.js:1798,1841` (notebook), `bulk-add.js:156`; `game.js:5987` silently drops progress. **Fix:** Route all writes through a `safeLocalStorageSet()` helper in `js/utils.js` with user-visible quota warning. |
| **High** | **Editor Auto-Sync Resets Active Study Progress** | `js/generate.js:501-562` | Every card edit rebuilds `gameState` with `score: 0` and full `questionsPool`, wiping in-progress round score and completed cards when fixing a typo. **Fix:** Reconcile edited/added/removed cards by `card.id` while preserving `score`, `currentStreak`, `currentStep`, and remaining pool. |
| **Medium** | **Worker Streaming Quota Leak & Uncaught AI Errors** | `worker/src/index.js:2466-2476, 2551, 2601`, `worker/src/gemini.js:140,212,302` | Non-audited streaming (`enableCoverageAudit: false, stream: true`) never refunds quota on mid-stream errors/0 cards; `/api/ai/tutor` and `/api/ai/stats` don't wrap `callGemini` in `try/catch` (returning 500 on upstream 429/503); `callGemini` clears the timeout before `await upstreamResponse.json()`. **Fix:** Refund on failed/empty streams, map upstream errors cleanly, keep timeout active through body read. |
| **Medium** | **Stats Tracking Type Gaps & Key Truncation Mismatch** | `js/stats-tracker.js:383-388, 462, 581`, `js/stats.js:415-424` | `select_all`, `image_arrows`, and `voice` are misclassified as `'open'` in `recordAnswer` (and `select_all` is omitted from `stats.js:415-424`). `recordAnswer` truncates `strugglingCards` keys to 350 chars while `recordStatsAiCorrection` uses raw `card.description`, so long cards are never cleared. **Fix:** Share `getStrugglingCardKey(card)` and register all card types. |
| **Medium** | **GDPR Deletion Silent Failures & 500-Doc Cap** | `worker/src/firestore.js:300-305` | `deleteUserDocument` silently swallows query errors (`.catch(() => [])`) and stops at 500 documents, risking orphaned decks/shares after deleting the Auth account. **Fix:** Paginate until empty and fail fast (or retry) on query error before deleting Auth user. |
| **Medium** | **Unguarded `JSON.parse` Calls** | `js/stats.js:1786, 1828`, `js/slot-manager.js:492` | Corrupted `localStorage` JSON crashes "Add to Notebook" and slot reads. **Fix:** Replace with `safeJsonParse(..., fallback)`. |
| **Medium** | **Memory & Timer Leaks** | `js/stats.js:1861`, `js/engine/notifications.js:237`, `js/game.js:6766` | Exported stats Blob URL is never revoked (`URL.revokeObjectURL`); 45s notification polling `setInterval` runs permanently even when notifications are disabled; `headerStatsTickerInterval` is never cleared on `pagehide`. **Fix:** Revoke Blob URL after click, start/stop polling based on `settings.enabled` + `visibilitychange`, clear timers on `pagehide`. |
| **Medium** | **State Desyncs, Unload Sync Abortion & 105 Silent `catch {}` Blocks** | `js/game.js:6028-6039, 7556, 11489, 11528`, `js/explore-modal.js:251`, `js/slot-manager.js:2045` | `beforeunload`/`pagehide` async cloud syncs get aborted mid-flight; `Object.assign(currentQuestion, updatedCurrent)` mutates cards mid-interaction without resetting mode state; cards matched by `description` instead of `card.id`; dual `onAuthChange` wipes race on `spaiq_active_uid`. **Fix:** Use `fetch(..., { keepalive: true })` for unload flush, match by `card.id`, centralize account-switch cleanup, and log unexpected sync exceptions. |

---

## Part 4 — Web Platform, PWA, Performance, Accessibility & i18n

### 4.1 Service Worker & PWA (`sw.js`, `manifest.json`, `firebase.json`)

- **[HIGH] 10.65 MB First-Visit Precache (`sw.js:12-143`):** All 130 `RAW_ASSETS` exist on disk (0 404s), totaling **11.17 MB**:
  - `assets/fonts/material-symbols-rounded.woff2`: **5,272.6 KB** (full variable font, while static scan shows only **124 distinct icon names** used across the app).
  - `assets/vendor/pdf.worker.min.js` + `pdf.min.js`: **1,374.2 KB** precached on `index.html` despite only being used for PDF uploads in `generate.html`.
  - `assets/img/og-image.png` (**316.8 KB** social meta image) + duplicated icon PNGs (`favicon.png`/`icon-512.png` x3 = 252 KB, `logo.png`/`notification-icon.png` x2 = 175 KB).
  - **Fix:** Subset `material-symbols-rounded.woff2` to the ~124 used glyphs (5.27 MB -> ~40–80 KB via `pyftsubset` or Google Fonts `&icon_names=...&display=block`), lazy-cache PDF vendor scripts, and remove `og-image.png` and duplicate images from `RAW_ASSETS`.
- **[HIGH] Missing `Cache-Control` for `/sw.js` & Single-Page Registration (`firebase.json`, `index.html:264`, `pages/*.html`):**
  - `firebase.json` sets no `Cache-Control` headers (risking stale `/sw.js` caching up to 1h).
  - Only `index.html:264` passes `data-register-sw="sw.js"`; `pages/game.html:8` omits the attribute, and the other 4 pages never load `pwa-capture.js`. Users landing via shared links never register the SW.
  - **Fix:** Set `Cache-Control: no-cache, no-store, must-revalidate` for `/sw.js` and `public, max-age=31536000, immutable` for versioned fonts/vendor assets; register `/sw.js` across all pages.
- **[MEDIUM] SW Lifecycle & Offline Bugs (`sw.js:159,170,184,216,237,253,282`, `manifest.json:9`):**
  - Unmonitored `skipWaiting()` + `clients.claim()` with no client `controllerchange` handler risks mixed-version lazy ES module imports.
  - Cache-First branches (`L237`, `L282`) lack `.catch()`, causing unhandled rejections offline.
  - `notificationclick` (`L184`) hardcodes `'/pages/game.html'`, ignoring `BASE_PATH` and `event.notification.data?.url`.
  - `ALLOWED_CDN_HOSTS` (`L216`) includes unused `esm.run` (blocked by CSP).
  - `manifest.json:9` locks `"orientation": "portrait-primary"` (hurting desktop/tablet PWA users) and omits `"id"` and `"scope"`.

### 4.2 CSS Architecture & Performance

- **[HIGH] `css/style.css` Monolith (5,876 Lines, 159 KB) + Prohibited Dark Mode Rules + 200 `!important`s:**
  - Contains **200 `!important` declarations**, **28 permanent `will-change` promotions**, **4 `transition: all` rules**, and **14 prohibited dark-mode selectors** (`html.dark` / `body.dark-theme` at L5430–5700, violating the project's Light-Mode-Only rule).
  - **Fix:** Split into cohesive stylesheets (`tokens.css`, `layout.css`, `primitives.css`, `dialogs.css`, `game.css`, `generate.css`, `stats.css`, `tutorial.css`) imported in cascade order, delete the 14 dark-mode selectors, and prune `!important`/`will-change` overuse.
- **[HIGH] Full-Viewport Modal Overlays Using `backdrop-filter: blur(...)`:**
  - While `dialog.m3-app-dialog::backdrop` (`css/style.css:5131-5144`) is properly blur-free, **6 full-screen `.modal-overlay` backdrops** still use `backdrop-blur-*` (`pages/bulk-add.html:227,282`; `pages/game.html:1002,1424,1568,1599`), causing GPU overdraw/jank on mobile. Replace with clean scrim (`bg-slate-900/50`) and keep subtle frost only on small floating pills/toasts.
- **[MEDIUM] Duplicate Fonts, Render-Blocking Scripts & Missing Image Dimensions:**
  - `index.html:85` and 4 subpages load `Roboto Flex` from Google Fonts **in addition to** self-hosted `assets/fonts/roboto-flex.woff2`; `index.html:84` also loads unused `Inter`.
  - 13 render-blocking `<script>` tags in `<head>` (`js/gtag-init.js`, `js/config.js`, `js/pwa-capture.js`) lack `defer`.
  - 66 static `<img>` tags in `pages/game.html` (35/35) and `pages/generate.html` (31/31) omit `width`/`height` attributes (CLS risk).
- **[LOW] Asset Bloat:** 11 duplicate-content image groups and 20 unused files (~305 KB) in `assets/img/` (`instruction1-3.png`, `notification-icon.png`, `og-image.svg`, `+.svg`, `collapse.svg`, `done.svg`, `new_file.svg`, `save.svg`, `skip.svg`, etc.).

### 4.3 Accessibility (a11y) & HTML Semantics

- **[HIGH] Pinch-to-Zoom Disabled (WCAG 1.4.4 Failure):** `index.html:6` and `pages/game.html:10` set `maximum-scale=1.0, user-scalable=no`. Remove both attributes.
- **[HIGH] 15 Custom Modals Missing Dialog Semantics & Focus Trapping:** 7 modals in `pages/game.html` (L836, 1002, 1424, 1539, 1568, 1599, 1667), 5 in `pages/generate.html` (L329, 545, 645, 1260, 1447), 1 in `pages/bulk-add.html` (L282), and 2 dynamic PWA install modals (`js/engine/pwa-install.js:72-243`) lack `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, Escape handling, and focus traps. Migrate to native `<dialog>` (`showModal()`).
- **[MEDIUM] Form Labels, Icon Buttons, Keyboard Access & Landmarks:**
  - **47 unassociated `<label>` elements** (29 in `generate.html`, 13 in `game.html`, 4 in `bulk-add.html`, 1 in `index.html`).
  - **10 icon-only `<button>`s missing `aria-label`** (6 in `game.html`, 4 in `generate.html`, plus `#pwa-ios-modal-x`/`#pwa-android-modal-x`).
  - **10 clickable `<div>`s without `role="button"`/`tabindex="0"`** (7 in `generate.html` mode cards/dropzones, `#deck-select-trigger` in `game.html:281`, `#exam-drop-zone` in `index.html:212`, `#upload-dropzone` in `bulk-add.html:98`).
  - Missing `<main>` landmarks on `index.html`, `pages/game.html`, `pages/generate.html`, and heading-level skips (`h1 -> h3`/`h4`).
- **[LOW] `js/dialogs.js` Polish (`L162, 178, 196`, `css/style.css:5088-5089`):** Change dialog title from `<h1>` to `<h2>`, add `aria-label` to `promptInput`, and add `max-h-[inherit]` + `overflow-y-auto min-h-0` on dialog body so long messages cannot clip action buttons.

### 4.4 Internationalization (`js/i18n.js` — 4,164 Lines)

- **Verified:** Strictly `pt-BR` and `en-US` only; exact 1,835-key parity; 0 duplicate keys; 0 missing JS `t()` keys.
- **Defects to Fix:**
  1. **[HIGH] Empty `pt-BR` value:** `confirm_restore_notebook_backup` (`js/i18n.js:1371`) is `""` — Portuguese users see a blank confirmation modal! Populate with Portuguese translation matching `en-US` (`L3281`).
  2. **[MEDIUM] Broken HTML key:** `pages/game.html:135` references `data-i18n-aria-label="toggle_speech_cards"`, which does not exist in `js/i18n.js` (renders literal key). Add to both locales and extend `tests/i18n.test.mjs` to validate HTML `data-i18n*` attributes and non-empty values.
  3. **[MEDIUM] Placeholder mismatch:** `pace_remaining_cards` has `{count}`, `{suffix}`, `{suffix_pl}` in `pt-BR` (`L1242`) vs `{count}`, `{suffix}` in `en-US` (`L3152`).
  4. **[LOW] Untranslated keys & internal model label:** Translate `sign_in_google` (`L1107`), `reactivating_ellipsis` (`L1166`), `ai_powered` (`L675`) in `pt-BR` and `camblu_tier_*` (`L3065-3068`) in `en-US`; rename `gemini_flash_badge: "Flash Thinking"` (`L1771, L3681`) to `"IA Pensando"` / `"AI Thinking"` so internal AI model names are never surfaced in UI.

---

## Part 5 — Code Quality, Modular Architecture, Testing & Tooling

### 5.1 Monolith Modularization Blueprint

| Monolith | Current LOC | Proposed Modular Split |
|---|---:|---|
| `js/game.js` | **11,555** | `js/game/{state,flowchart-mode,voice-mode,anki-mode,highlighter,card-animations,image-lightbox,settings-modal,card-edit-modal,header-stats,trophy-toast,exam-mix}.js` + thin `js/game.js` orchestrator (~800 LOC) |
| `js/generate.js` | **6,722** | `js/generate/{state,upload-pipeline,parsers,ai-stream-parser,ai-chat-agent,card-creator,inline-edit-modal,deck-list-renderer,sandbox-preview}.js` |
| `css/style.css` | **5,876** | `css/{tokens,layout,primitives,dialogs,game,generate,stats,tutorial}.css` imported via barrel preserving cascade order |
| `worker/src/index.js` | **2,807** | `worker/src/lib/{http,ssrf,rate-limit,entitlement}.js` + `worker/src/routes/{billing,sync,stats-api,webhooks,ai}.js` + thin `worker/src/index.js` router (~120 LOC) |
| `js/slot-manager.js` | **2,175** | `js/sync/{local-slots,slot-replacement-dialog,merge-engine,cloud-sync,realtime-listener,session-cleanup}.js` (decouple DOM modal from storage layer) |
| `js/stats.js` | **1,935** | `js/stats/{session-view,heatmap,history-view,struggling-view,ai-insights-view}.js` |
| `js/bulk-add.js` | **1,798** | `js/bulk-add/{source-loader,transfer-animations,notebook-overview-modal,card-edit-modal}.js` |

### 5.2 Duplicated, Dead & Fragile Code Inventory

- **Worker duplicates & dead code:**
  - `getServiceAccount` duplicated in `worker/src/index.js:376` and `worker/src/firestore.js:77`.
  - `sanitizeReturnUrl` + `ALLOWED_ORIGINS` duplicated (with drift) in `index.js:30,88` and `stripe.js:39,50`.
  - `fetchWithTimeout` duplicated in `google-auth.js:23` and `firestore.js:10`.
  - Dead/redundant branches: duplicate `if (!isNewDeck)` (`index.js:2408`), duplicate `(groups[1] === 0xff9b || groups[1] === 0xff9b)` (`index.js:189-192`), nested `if (refreshLive || syncClaim)` (`camblu-clube.js:205`), non-existent `session.sessionId` (`stripe.js:268`).
  - Edge cases: `toFirestoreFields` (`firestore.js:100-113`) serializes `NaN`/`Infinity` to `{ doubleValue: null }` (Firestore 400); `assertValidFirestoreId` (`firestore.js:63-72`) misses `.`, `__.*__`, control chars, and length limits; missing `encodeURIComponent(projectId)` in `google-auth.js:355,384,421,458`; unguarded `ctx.waitUntil` at `index.js:914,1386,1724`.
- **Frontend dead code:** `js/config.js:1-26` still contains obsolete Tailwind Play CDN warning suppression and `window.tailwind.config` left over from before `css/tailwind.min.css` compilation.
- **Utility scripts (`scripts/`):** `scripts/convert_to_pdf.py` loads unpinned `mermaid@10` (`L25`), uses `securityLevel: 'loose'` (`L194`), and Chrome `--no-sandbox` (`L237`); `scripts/generate_doc.py:485-491` writes hardcoded local `file:///home/chief_arthur/...` paths; `scripts/sync_track_progress.py:149,205` runs unauthenticated when `FLASHCARDS_WEBHOOK_TOKEN` is unset.

### 5.3 Testing, Tooling & Repo Hygiene Gaps

1. **Node 22+ hard requirement undocumented (`tests/test-env.mjs:1`, `package.json`):** `registerHooks` from `node:module` requires Node `>= 22.15.0` and crashes on Node 20 (`v20.19.2`), while `package.json` has no `"engines"` field and omits `"type": "module"` (triggering Node ESM reparsing warnings). Either declare `"engines": { "node": ">=22.15.0" }` or refactor `test-env.mjs` to async `module.register()` / dependency injection.
2. **Non-portable lint command (`package.json:10`, `.github/workflows/ci.yml`):** `"lint"` hardcodes `/usr/bin/eslint` without listing `eslint` in `devDependencies`, and `ci.yml` never runs `npm run lint`. Add `eslint` to `devDependencies` with an `eslint.config.js` and enforce it in CI.
3. **Worker test isolation bug (`worker/test/quality-fixes.test.mjs:758`):** Mocks `/documents/app_config/lifetime_pro` instead of `/documents/app_config/pro_whitelist` — only passes today because an earlier test primes module-level `cachedLifetimeEmails` for 60s.
4. **Low frontend test coverage (~9% of modules):** Only 4 suites (`i18n`, `notebook-scheduler`, `slot-merge`, `utils`) cover 44 JS modules. High-value additions: `input-controller.js`, `stats-tracker.js`, `stats-ai.js`, `apkg-importer.js`, `chart-renderer.js`, `transfer.js`, `slot-manager.js`, `pending-generation.js`, `scheduler.js`, `share-manager.js`, and HTML `data-i18n*` validation in `tests/i18n.test.mjs`.
5. **`.gitignore` gaps:** Add `.env`, `.env.*`, `!.env.example`, `.firebase/` (currently untracked), and `docs/temp_render.html`.

---

## Part 6 — Prioritized Remediation Roadmap

### P0 — Immediate (Production Breakage, Data Loss & Critical/High Security)
- [x] Fix Firestore OCC HTTP `400 FAILED_PRECONDITION` handling (`worker/src/firestore.js`), `{ exists: false }` for new users (`index.js`), and session-claim rollback on failure for `claimAndGrantExtraGeneration` & `claimAndActivate18MonthPro` (`index.js`).
- [x] Replace `stats: null` with true `DELETE_FIELD` in `worker/src/firestore.js` and `worker/src/index.js` so client-SDK writes satisfy `firestore.rules:124`.
- [x] Switch `html5-qrcode@2.3.8` in `js/transfer.js:71` from `unpkg.com` to `cdn.jsdelivr.net` (with verified SRI) so production CSP stops blocking QR scanning.
- [x] Fix inverted gamepad edge detection in `js/engine/input-controller.js:208`.
- [x] Remediate all **15 verified True Positive CodeQL alerts**:
  - `worker/src/index.js` (#297 — strict `URL` validation of `fileData.fileUri`)
  - `js/game.js` (#290, #291 — `sanitizeHtml` in `persistHighlightedContent`)
  - `js/stats.js` (#157, #222 — numeric coercion / `textContent`)
  - `js/game.js` (#270), `js/stats-tracker.js` (#173–#177), `js/stats-ai.js` (#172) (`Map` / `Object.hasOwn` + forbidden-key guard)
  - `js/share-manager.js` (#232, #234, #235 — static format string)
- [x] Expand `firebase.json` `"hosting.ignore"` to stop serving `dev_guidelines/**`, `docs/**`, `demo/**`, `package*.json`, `changelog.txt` *(remaining: confirm/disable duplicate GitHub Pages deployment if Firebase Hosting is authoritative)*.
- [x] Fix empty `pt-BR.confirm_restore_notebook_backup` (`js/i18n.js`) and missing `toggle_speech_cards` key (`pages/game.html:135`).

### P1 — Urgent (Security Hardening, CVEs & High Stability Bugs)
- [x] Upgrade `katex` to `0.16.11` (with verified SRI + `maxExpand: 1000, maxSize: 10`), pass `isEvalSupported: false` to `pdfjsLib.getDocument()`, and add SRI to `chart.js@4.4.7` + allowlist `normalizeChartConfig`. *(Remaining: upgrade vendored `assets/vendor/pdf.min.js` `>= 4.2.67` and vendor `jspdf >= 4.2.1`.)*
- [x] Harden Stripe webhooks: add `charge.refunded`/`charge.dispute.created`, protect `pro_18m`/CAMBLU users from `clearUserCloudData`, stop swallowing webhook errors, assert `session.mode === 'subscription'`.
- [x] Harden `/api/ai/upload-media` (rate limit, streaming 100 MB byte cap, timeouts, origin/name validation), fix `hasLegacyClaim` fail-open & `/api/user/status` fail-closed, and fix `cachedPublicCryptoKeys` expiry check. *(Remaining: per-UID rate limits & model lock on unlimited Pro AI routes.)*
- [x] Harden `sanitizeImageUrl()` (#294) + add `sanitizeHttpUrl()`, tighten `sanitizeInlineStyleValue()` to an allowlist, and block SVG `<image>`/`<use>`/`<foreignObject>` in DOMPurify.
- [x] Fix `cloudHydratedForUid` sync race (`js/slot-manager.js`), `pending-generation.js` IndexedDB `db.close()`/`tx.oncomplete`, `generate.js` score/pool preservation on edit, and introduce `safeLocalStorageSet` for `QuotaExceededError`.
- [x] Add `Cache-Control` headers for `/sw.js`, tighten production CSP + add HSTS, update `firestore.rules` (`protectedUserFields`, explicit `/processed_stripe_sessions` deny), and clear remaining 18 CodeQL Defense-in-Depth & False Positive alerts (#251, #275, #278, #279, #294, #283–#296).

### P2 — Short-Term (Performance, Accessibility, Reliability & DevOps)
- [ ] Subset `material-symbols-rounded.woff2` (5.27 MB -> ~50 KB) and trim duplicate images *(partially done: removed `pdf*.js` and `og-image.png` from `sw.js` precache, fixed SW offline `.catch()` and `notificationclick` URL, registered SW on `pages/game.html`, updated `manifest.json`)*.
- [ ] Migrate remaining custom modals to native `<dialog>` with focus trapping, associate 47 `<label>`s, add `aria-label` to icon buttons, and make clickable `<div>`s keyboard-accessible *(partially done: removed `user-scalable=no`/`maximum-scale=1.0`, removed `backdrop-blur-*` from modal overlays, polished `js/dialogs.js`, deleted 14 dead dark-mode CSS rules)*.
- [ ] Migrate API keys to show-once hash-only + `/api/v1/stats` IP rate limit and bind Cloudflare `ratelimits` in `wrangler.jsonc` *(partially done: constant-time API key comparison, `/api/user/webhook/trigger` ±1-day date window + OCC, `parseJsonBody` streaming byte cap)*.
- [x] Fix `stats-tracker.js` missing card types & 350-char key mismatch, unguarded `JSON.parse` in `stats.js`/`slot-manager.js`, Blob URL revocation, and notification polling pause. *(Remaining: GDPR deletion pagination for >500 docs.)*
- [x] Enable GitHub Dependabot (`vulnerability-alerts`, `automated-security-fixes`, `.github/dependabot.yml`), add GitHub docs (`SECURITY.md`, PR/Issue templates, updated `readme.md`/`CONTRIBUTING.md`), update `.gitignore`, fix `worker/test/quality-fixes.test.mjs:758`, and make `tests/test-env.mjs` Node 20.6+ compatible. *(Remaining: enable `main` branch protection, add `eslint` to `devDependencies` + `ci.yml`, pin GitHub Actions to commit SHAs.)*

### P3 — Medium-Term (Architecture & Long-Term Maintainability)
- [ ] Split monoliths (`js/game.js`, `js/generate.js`, `css/style.css`, `worker/src/index.js`, `js/slot-manager.js`, `js/stats.js`, `js/bulk-add.js`) into cohesive feature modules and remove duplicate/unused images & fonts.
- [ ] Expand automated frontend test coverage across remaining state engines, parsers, and sync paths.
