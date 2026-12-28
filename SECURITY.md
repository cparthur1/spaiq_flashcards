# Security Policy

## Supported Versions

Spaiq Flashcards is continuously deployed from the `main` branch. Security fixes are applied to the latest production release only:

| Version / Branch | Supported |
| :--- | :--- |
| `main` (Production at `flashcards.camblu.org`) | :white_check_mark: Yes |
| Older commits / forks | :x: No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Pull Requests.**

Instead, please report them privately using one of the following channels:

1. **GitHub Private Vulnerability Reporting (Preferred):**
   Navigate to the repository's **Security** tab -> **Advisories** -> **Report a vulnerability** (`https://github.com/cparthur1/spaiq_flashcards/security/advisories/new`).
2. **Direct Maintainer Contact:**
   If private advisories are unavailable, contact the repository maintainer directly via their GitHub profile email.

### What to Include in a Report
- Affected component (Frontend `js/`, Cloudflare Worker `worker/src/`, `firestore.rules`, `firebase.json` CSP, or Service Worker `sw.js`).
- Clear reproduction steps or a minimal proof of concept (PoC).
- Potential impact (e.g., XSS, unauthorized Firestore read/write, quota/billing bypass, SSRF).
- Any suggested remediation or patch.

### Response Timeline
- **Acknowledgement:** Within **72 hours** of receiving the report.
- **Triage & Assessment:** Within **7 days**.
- **Fix & Coordinated Disclosure:** Critical/High issues are prioritized for immediate patching on `main`, followed by a public advisory once deployed.

---

## Security Architecture Highlights

- **Zero Client-Side AI Secrets:** All Google Gemini API keys, Firebase Admin credentials, and Stripe secret keys live exclusively in the Cloudflare Worker (`worker/`), never in browser storage or frontend bundles.
- **Defense-in-Depth HTML Sanitization:** Markdown, KaTeX math, and imported Anki (`.apkg`) content are sanitized via `DOMPurify` with strict URL scheme allowlists and inline style filtering before rendering.
- **Firestore Rules Isolation:** User sync documents (`/users/{uid}`, `/decks/{deckId}`, `/user_stats/{uid}`) are isolated to verified Google Pro owners via custom claims and field-level allowlists (`firestore.rules`). Server-managed billing, quota, API key, and webhook fields cannot be mutated by clients.
- **Automated Scanning:** GitHub CodeQL, Secret Scanning (with Push Protection), and Dependabot security updates run continuously on this repository.
