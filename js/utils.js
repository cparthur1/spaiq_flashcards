// --- SHARED UTILITIES ---

export const NOTEBOOK_STORAGE_KEY = ['flashcards', 'Notebook'].join('');

/**
 * Serializa e codifica dados de armazenamento local de forma segura.
 * @param {*} value
 * @returns {string}
 */
export function encodeStoragePayload(value) {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Normalizes a string for comparison by removing accents, 
 * parenthetical asides, and special characters.
 */
export function normalizeString(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/\(.*?\)/g, '')
        .replace(/[*_`$#]/g, '')
        .trim()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/-/g, ' ');
}

/**
 * Calculates Levenshtein-based similarity between two strings.
 * Returns a value between 0 and 1.
 */
export function calculateSimilarity(s1, s2) {
    const str1 = String(s1 ?? '');
    const str2 = String(s2 ?? '');
    if (str1 === str2) return 1.0;

    let longer = str1.length >= str2.length ? str1 : str2;
    let shorter = str1.length < str2.length ? str1 : str2;
    const lLen = longer.length;
    const sLen = shorter.length;
    if (lLen === 0) return 1.0;

    const prev = new Int32Array(sLen + 1);
    const curr = new Int32Array(sLen + 1);

    for (let j = 0; j <= sLen; j++) prev[j] = j;

    for (let i = 1; i <= lLen; i++) {
        curr[0] = i;
        const code1 = longer.charCodeAt(i - 1);
        for (let j = 1; j <= sLen; j++) {
            const indicator = code1 === shorter.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + indicator);
        }
        prev.set(curr);
    }

    return (lLen - prev[sLen]) / lLen;
}

/**
 * Retorna um número pseudo-aleatório no intervalo [0, 1) criptograficamente seguro.
 */
export function secureRandom() {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        const arr = new Uint32Array(1);
        crypto.getRandomValues(arr);
        return arr[0] / (0xffffffff + 1);
    }
    return 0.5;
}

/**
 * Gera um identificador único seguro com prefixo opcional.
 */
export function generateSecureId(prefix = 'id') {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return `${prefix}_${crypto.randomUUID()}`;
    }
    const rand = Math.floor(secureRandom() * 0xffffffff).toString(36);
    return `${prefix}_${Date.now()}_${rand}`;
}

/**
 * Shuffles an array in place using cryptographically secure randomness.
 */
export function shuffleArray(array) {
    if (!Array.isArray(array)) return [];
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(secureRandom() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

const stripHtmlCache = new Map();
const MAX_STRIP_HTML_CACHE = 1000;

/**
 * Remove recursivamente todas as tags HTML prevenindo bypass por aninhamento.
 * @param {string} input - Texto contendo tags HTML
 * @returns {string} - Texto limpo sem tags HTML
 */
export function stripHtml(input) {
    if (!input || typeof input !== 'string') return '';
    if (!input.includes('<')) return input.trim();

    const cached = stripHtmlCache.get(input);
    if (cached !== undefined) return cached;

    let sanitized = input;
    let prev;
    do {
        prev = sanitized;
        sanitized = sanitized.replace(/<[^<>]*>/g, '');
    } while (sanitized !== prev);
    const result = sanitized.trim();

    if (stripHtmlCache.size >= MAX_STRIP_HTML_CACHE) {
        const firstKey = stripHtmlCache.keys().next().value;
        stripHtmlCache.delete(firstKey);
    }
    stripHtmlCache.set(input, result);
    return result;
}

/**
 * Escapa meta-caracteres HTML para inserção segura em nós de texto.
 * @param {string} str - Texto a ser escapado
 * @returns {string} - Texto seguro com entidades HTML
 */
export function escapeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

let domPurifyHooksRegistered = false;

export function safeLocalStorageSet(key, value) {
    try {
        localStorage.setItem(key, value);
        return { ok: true, quotaExceeded: false };
    } catch (err) {
        const isQuota = Boolean(
            err && (
                err.name === 'QuotaExceededError' ||
                err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
                err.code === 22 ||
                err.code === 1014
            )
        );
        console.warn('[Storage] Falha ao gravar em localStorage:', key, err?.message || err);
        return { ok: false, quotaExceeded: isQuota, error: err };
    }
}

function sanitizeInlineStyleValue(styleValue) {
    if (!styleValue || typeof styleValue !== 'string') return '';
    // Strict CSS property allowlist (safe highlight/text styling + KaTeX inline layout)
    const declarations = styleValue.split(';');
    const safeDecls = [];
    const allowedPropRe = /^(?:color|background-color|font-weight|font-style|font-size|font-family|text-decoration|text-align|vertical-align|margin|margin-top|margin-right|margin-bottom|margin-left|padding|padding-top|padding-right|padding-bottom|padding-left|height|min-height|width|min-width|top|left|right|bottom|border-bottom|border-top|border-color|border-width|border-style|border-radius|line-height|letter-spacing|display)$/i;
    const unsafeValRe = /url\s*\(|expression\s*\(|javascript:|vbscript:|@import|calc\s*\([^)]*9999/i;

    for (const rawDecl of declarations) {
        const colonIdx = rawDecl.indexOf(':');
        if (colonIdx <= 0) continue;
        const prop = rawDecl.slice(0, colonIdx).trim();
        const val = rawDecl.slice(colonIdx + 1).trim();
        if (!prop || !val || val.length > 120) continue;
        if (!allowedPropRe.test(prop) || unsafeValRe.test(val)) continue;
        safeDecls.push(`${prop}: ${val}`);
    }
    return safeDecls.join('; ');
}

function ensureDomPurifyHooks() {
    if (domPurifyHooksRegistered || typeof DOMPurify === 'undefined' || typeof DOMPurify.addHook !== 'function') {
        return;
    }
    domPurifyHooksRegistered = true;

    DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
        if (data.attrName === 'style') {
            const safeStyle = sanitizeInlineStyleValue(data.attrValue);
            if (!safeStyle) {
                data.keepAttr = false;
            } else {
                data.attrValue = safeStyle;
            }
        }
    });

    DOMPurify.addHook('afterSanitizeAttributes', (node) => {
        if (!node || !node.tagName) return;
        const tag = node.tagName.toUpperCase();
        if (tag === 'A') {
            const href = node.getAttribute('href') || '';
            const trimmedHref = href.trim().toLowerCase();
            if (trimmedHref && !trimmedHref.startsWith('http://') && !trimmedHref.startsWith('https://') && !trimmedHref.startsWith('#') && !trimmedHref.startsWith('/')) {
                node.removeAttribute('href');
            }
            if (node.getAttribute('target') === '_blank') {
                node.setAttribute('rel', 'noopener noreferrer');
            }
        } else if (tag === 'IMG') {
            const src = node.getAttribute('src') || '';
            const safeSrc = sanitizeImageUrl(src);
            if (!safeSrc) {
                node.removeAttribute('src');
            } else {
                node.setAttribute('src', safeSrc);
                node.setAttribute('referrerpolicy', 'no-referrer');
            }
        }
    });
}

/**
 * Sanitiza HTML preservando elementos seguros (MathML, SVG, <mark>) com protecao rigorosa contra XSS e CSS injection.
 * @param {string} html
 * @param {Object} [extraConfig]
 * @returns {string}
 */
export function sanitizeHtml(html, extraConfig = {}) {
    if (!html || typeof html !== 'string') return '';
    if (typeof DOMPurify !== 'undefined' && typeof DOMPurify.sanitize === 'function') {
        ensureDomPurifyHooks();
        const addTags = ['semantics', 'annotation', 'mark', ...(extraConfig.ADD_TAGS || [])];
        const addAttr = ['target', 'rel', 'referrerpolicy', 'class', 'style', 'aria-hidden', 'columnspacing', 'columnalign', 'rowspacing', 'data-chart-config', ...(extraConfig.ADD_ATTR || [])];
        const forbidTags = ['image', 'use', 'foreignObject', ...(extraConfig.FORBID_TAGS || [])];
        return DOMPurify.sanitize(html, {
            USE_PROFILES: { html: true, mathMl: true, svg: true },
            ...extraConfig,
            ADD_TAGS: addTags,
            ADD_ATTR: addAttr,
            FORBID_TAGS: forbidTags
        });
    }
    return escapeHtml(html);
}

/**
 * Valida e sanitiza URLs HTTP(S) para links externos (<a href>).
 * @param {string} url
 * @returns {string}
 */
export function sanitizeHttpUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim().replace(/[\x00-\x1F\x7F]/g, '');
    if (!trimmed) return '';
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            return parsed.href;
        }
    } catch {
        return '';
    }
    return '';
}

/**
 * Valida e sanitiza URLs de imagens contra esquemas maliciosos (javascript:, SVG data URI, etc.).
 * Permite estritamente allowlist: http, https, blob, data:image/{png,jpeg,jpg,gif,webp,avif,bmp,ico};base64 e caminhos relativos seguros de assets.
 * @param {string} url - URL ou URI da imagem
 * @returns {string} - URL sanitizada ou string vazia se insegura
 */
export function sanitizeImageUrl(url) {
    if (!url || typeof url !== 'string') return '';
    const trimmed = url.trim().replace(/[\x00-\x1F\x7F]/g, '');
    if (!trimmed) return '';

    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|ico);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
        return trimmed.replace(/[<>"']/g, '');
    }

    if (/^(?:\.\.?\/)?assets\/[a-zA-Z0-9_./ -]+$/.test(trimmed)) {
        const withoutPrefix = trimmed.replace(/^\.\.?\//, '');
        if (!withoutPrefix.includes('..')) {
            return trimmed.replace(/[<>"']/g, '');
        }
        return '';
    }

    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            return parsed.href.replace(/[<>"']/g, '');
        }
        if (parsed.protocol === 'blob:') {
            return trimmed.replace(/[<>"']/g, '');
        }
    } catch {
        return '';
    }
    return '';
}


/**
 * Retries a function with exponential backoff.
 */
export async function callWithRetry(fn, retries = 3, delay = 1000) {
    try {
        return await fn();
    } catch (error) {
        if (retries <= 0) throw error;
        // Solo reintentar si es error de red o 429/503
        console.warn(`Erro na API, tentando novamente em ${delay}ms... Restam ${retries} tentativas.`);
        await new Promise(resolve => setTimeout(resolve, delay));
        return callWithRetry(fn, retries - 1, delay * 2);
    }
}
/**
 * Centralized routing configuration.
 * Dynamically adjusts paths based on current location (root vs /pages/).
 */
const isSubpage = typeof window !== 'undefined' && window.location ? window.location.pathname.includes('/pages/') : false;
const prefix = isSubpage ? '../' : '';

export const ROUTES = {
    HOME: prefix + 'index.html',
    GAME: prefix + 'pages/game.html',
    GENERATE: prefix + 'pages/generate.html',
    STATS: prefix + 'pages/stats.html',
    BULK_ADD: prefix + 'pages/bulk-add.html'
};

/**
 * Garante que os itens de histórico em uma sessão de chat ou array do Gemini usem os papéis (roles) válidos:
 * - Converte respostas de ferramentas para role 'user' estruturado conforme esperado pela API Gemini.
 * - Remove itens órfãos que antecedam a primeira mensagem de usuário.
 * @param {Object|Array} target - ChatSession ou array de histórico
 */
export function sanitizeChatHistory(target) {
    const list = Array.isArray(target)
        ? target
        : (target && Array.isArray(target._history) ? target._history : null);
    if (!list) return;

    list.forEach(item => {
        if (!item || !Array.isArray(item.parts)) return;
        const hasFunctionResponse = item.parts.some(p => p && !!p.functionResponse);
        if (hasFunctionResponse || item.role === 'function') {
            item.role = 'user';
        }
    });

    // Garante que o primeiro item seja de papel 'user' se o histórico não estiver vazio
    while (list.length > 0 && list[0].role !== 'user') {
        list.shift();
    }
}

/**
 * Compresses an image file or Data URL to a maximum dimension and returns a JPEG Data URL.
 * @param {File|Blob|string} imageInput - File, Blob, or URL string
 * @param {number} maxDimension - Max width or height in pixels (default 800)
 * @param {number} quality - Compression quality 0.0 to 1.0 (default 0.85)
 * @returns {Promise<string>} Base64 Data URL
 */
export function compressImageFile(imageInput, maxDimension = 800, quality = 0.85) {
    return new Promise((resolve, reject) => {
        if (!imageInput) {
            resolve('');
            return;
        }

        const processLoadedImage = (img) => {
            let width = img.width;
            let height = img.height;

            if (width > maxDimension || height > maxDimension) {
                if (width > height) {
                    height = Math.round((height * maxDimension) / width);
                    width = maxDimension;
                } else {
                    width = Math.round((width * maxDimension) / height);
                    height = maxDimension;
                }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
            ctx.drawImage(img, 0, 0, width, height);

            import('./squoosh-codec.js')
                .then(({ encodeCanvasJpegWithSquoosh }) => encodeCanvasJpegWithSquoosh(canvas, quality))
                .then((squooshDataUrl) => {
                    resolve(squooshDataUrl || canvas.toDataURL('image/jpeg', quality));
                })
                .catch(() => {
                    resolve(canvas.toDataURL('image/jpeg', quality));
                });
        };

        if (typeof imageInput === 'string') {
            const safeInputUrl = sanitizeImageUrl(imageInput);
            if (!safeInputUrl) {
                resolve('');
                return;
            }
            if (safeInputUrl.startsWith('data:') && safeInputUrl.length < 50000) {
                // Short enough data URL, no re-compression needed
                resolve(safeInputUrl);
                return;
            }
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => processLoadedImage(img);
            img.onerror = () => resolve(safeInputUrl); // fallback to original string if error
            img.src = safeInputUrl;
        } else if (imageInput instanceof File || imageInput instanceof Blob) {
            const reader = new FileReader();
            reader.onload = (e) => {
                const safeResultUrl = sanitizeImageUrl(e.target?.result || '');
                if (!safeResultUrl) {
                    resolve('');
                    return;
                }
                const img = new Image();
                img.onload = () => processLoadedImage(img);
                img.onerror = (err) => reject(err);
                img.src = safeResultUrl;
            };
            reader.onerror = (err) => reject(err);
            reader.readAsDataURL(imageInput);
        } else {
            resolve('');
        }
    });
}

let markedOptionsInitialized = false;
const mathMarkdownCache = new Map();
const MAX_MATH_MARKDOWN_CACHE = 300;

/**
 * Parses Markdown and renders LaTeX math formulas (KaTeX).
 * Supports inline ($...$, \(...\)) and block ($$...$$, \[...\]) math.
 * Preserves HTML tags (including highlighter <mark> elements) and code blocks.
 */
export function renderMathAndMarkdown(text) {
    if (!text) return '';

    const canCache = typeof marked !== 'undefined' && typeof katex !== 'undefined' && typeof DOMPurify !== 'undefined';
    if (canCache) {
        const cached = mathMarkdownCache.get(text);
        if (cached !== undefined) return cached;
    }

    if (!markedOptionsInitialized && typeof marked !== 'undefined' && typeof marked.setOptions === 'function') {
        marked.setOptions({ gfm: true, breaks: true });
        markedOptionsInitialized = true;
    }

    const mathBlocks = [];
    const chartBlocks = [];

    // 0. Temporarily extract ```chart / ```chartjs fenced blocks before Markdown parsing
    let placeholderText = text.replace(/```(?:chartjs|chart)\s*\r?\n([\s\S]*?)```/gi, (match, rawJson) => {
        const trimmed = String(rawJson || '').trim();
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const placeholder = `%%CHART_BLOCK_${chartBlocks.length}%%`;
                chartBlocks.push(encodeURIComponent(JSON.stringify(parsed)));
                return `\n${placeholder}\n`;
            }
        } catch (_) {
            // Keep original fenced code block if JSON is invalid
        }
        return match;
    });

    // 1. Temporarily extract block math (\[...\] and $$...$$)
    placeholderText = placeholderText.replace(/\\\[([\s\S]*?)\\\]/g, (match, math) => {
        const placeholder = `%%BLOCK_MATH_${mathBlocks.length}%%`;
        mathBlocks.push({ type: 'BLOCK', text: math });
        return placeholder;
    });
    placeholderText = placeholderText.replace(/\$\$([\s\S]*?)\$\$/g, (match, math) => {
        const placeholder = `%%BLOCK_MATH_${mathBlocks.length}%%`;
        mathBlocks.push({ type: 'BLOCK', text: math });
        return placeholder;
    });

    // 2. Temporarily extract inline math (\(...\) and $...$)
    placeholderText = placeholderText.replace(/\\\(([\s\S]*?)\\\)/g, (match, math) => {
        const placeholder = `%%INLINE_MATH_${mathBlocks.length}%%`;
        mathBlocks.push({ type: 'INLINE', text: math });
        return placeholder;
    });
    placeholderText = placeholderText.replace(/\$(?!\s)((?:\\\$|[^$])+?)(?<!\s)\$/g, (match, math) => {
        const placeholder = `%%INLINE_MATH_${mathBlocks.length}%%`;
        mathBlocks.push({ type: 'INLINE', text: math });
        return placeholder;
    });

    // 3. Parse Markdown
    let html = typeof marked !== 'undefined' ? marked.parse(placeholderText) : placeholderText;

    // 4. Extract code blocks from HTML to prevent rendering math inside them
    const codeBlocks = [];
    html = html.replace(/<pre><code[\s\S]*?<\/code><\/pre>/gi, (match) => {
        const placeholder = `%%CODE_BLOCK_${codeBlocks.length}%%`;
        codeBlocks.push(match);
        return placeholder;
    });
    html = html.replace(/<code[\s\S]*?<\/code>/gi, (match) => {
        const placeholder = `%%CODE_BLOCK_${codeBlocks.length}%%`;
        codeBlocks.push(match);
        return placeholder;
    });

    // 5. Restore math blocks and render them with KaTeX
    if (typeof katex !== 'undefined') {
        html = html.replace(/%%(BLOCK|INLINE)_MATH_(\d+)%%/g, (match, type, index) => {
            const mathItem = mathBlocks[parseInt(index, 10)];
            if (!mathItem) return match;
            try {
                return katex.renderToString(mathItem.text, {
                    displayMode: type === 'BLOCK',
                    throwOnError: false,
                    maxExpand: 1000,
                    maxSize: 10
                });
            } catch (err) {
                console.error("KaTeX error:", err);
                return match;
            }
        });
    } else {
        html = html.replace(/%%(BLOCK|INLINE)_MATH_(\d+)%%/g, (match, type, index) => {
            const mathItem = mathBlocks[parseInt(index, 10)];
            if (!mathItem) return match;
            return type === 'BLOCK' ? `$$${mathItem.text}$$` : `$${mathItem.text}$`;
        });
    }

    // 6. Restore code blocks
    html = html.replace(/%%CODE_BLOCK_(\d+)%%/g, (match, index) => {
        return codeBlocks[parseInt(index, 10)] || '';
    });

    // 7. Restore any remaining math placeholders
    html = html.replace(/%%(BLOCK|INLINE)_MATH_(\d+)%%/g, (match, type, index) => {
        const mathItem = mathBlocks[parseInt(index, 10)];
        if (!mathItem) return match;
        return type === 'BLOCK' ? `$$${mathItem.text}$$` : `$${mathItem.text}$`;
    });

    // 7b. Restore Chart.js host placeholders
    if (chartBlocks.length > 0) {
        html = html.replace(/(?:<p>\s*)?%%CHART_BLOCK_(\d+)%%(?:\s*<\/p>)?/g, (match, index) => {
            const encoded = chartBlocks[parseInt(index, 10)];
            if (!encoded) return '';
            return `<div class="spaiq-chart-host" data-chart-config="${encoded}"></div>`;
        });
    }

    // 8. Sanitize HTML via DOMPurify to prevent XSS (preserving KaTeX MathML, SVG, and <mark> elements)
    const sanitizedResult = sanitizeHtml(html);

    if (canCache) {
        if (mathMarkdownCache.size >= MAX_MATH_MARKDOWN_CACHE) {
            const firstKey = mathMarkdownCache.keys().next().value;
            mathMarkdownCache.delete(firstKey);
        }
        mathMarkdownCache.set(text, sanitizedResult);
    }

    return sanitizedResult;
}

// --- MATERIAL YOU EXPRESSIVE MOTION HELPERS ---
const m3MotionTokens = new WeakMap();

function nextM3MotionToken(el) {
    const next = (m3MotionTokens.get(el) || 0) + 1;
    m3MotionTokens.set(el, next);
    return next;
}

/**
 * Checks whether animations should run based on OS preference and app setting.
 * @returns {boolean}
 */
export function prefersMotionEnabled() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return false;
    if (document.body?.classList.contains('reduce-motion')) return false;
    try {
        if (localStorage.getItem('flashcardsAnimationsEnabled') === 'false') return false;
    } catch {
        // Ignore storage restrictions
    }
    return true;
}

/**
 * Opens an element cleanly, cancelling any in-flight M3 exit transition.
 * @param {HTMLElement|null} el
 * @param {{ addClasses?: string[], removeClasses?: string[] }} [options]
 */
export function openWithMotion(el, { addClasses = [], removeClasses = [] } = {}) {
    if (!el) return;
    nextM3MotionToken(el);
    el.removeAttribute('data-m3-closing');
    if (removeClasses.length > 0) {
        el.classList.remove(...removeClasses);
    }
    if (addClasses.length > 0) {
        el.classList.add(...addClasses);
    }
    el.classList.remove('hidden');
}

/**
 * Plays a Material You Expressive exit animation before hiding an element with `.hidden`.
 * Safe against rapid close -> reopen races via token validation.
 * @param {HTMLElement|null} el
 * @param {{ addClasses?: string[], removeClasses?: string[], fallbackMs?: number, onClosed?: Function|null }} [options]
 * @returns {Promise<void>}
 */
export async function closeWithMotion(
    el,
    { addClasses = ['hidden'], removeClasses = [], fallbackMs = 190, onClosed = null } = {}
) {
    if (!el) {
        if (typeof onClosed === 'function') onClosed();
        return;
    }

    if (el.classList.contains('hidden')) {
        nextM3MotionToken(el);
        el.removeAttribute('data-m3-closing');
        if (removeClasses.length > 0) el.classList.remove(...removeClasses);
        if (typeof onClosed === 'function') onClosed();
        return;
    }

    // Avoid restarting an exit animation if already closing
    if (el.hasAttribute('data-m3-closing')) {
        return;
    }

    if (!prefersMotionEnabled() || typeof el.getAnimations !== 'function') {
        nextM3MotionToken(el);
        el.removeAttribute('data-m3-closing');
        if (addClasses.length > 0) el.classList.add(...addClasses);
        if (removeClasses.length > 0) el.classList.remove(...removeClasses);
        if (typeof onClosed === 'function') onClosed();
        return;
    }

    const token = nextM3MotionToken(el);
    el.setAttribute('data-m3-closing', '');

    const collectFiniteAnims = (target) => {
        if (!target || typeof target.getAnimations !== 'function') return [];
        try {
            return target.getAnimations().filter((anim) => {
                const iterations = anim.effect?.getComputedTiming?.().iterations;
                return iterations !== Infinity;
            });
        } catch {
            return [];
        }
    };

    const animations = [
        ...collectFiniteAnims(el),
        ...collectFiniteAnims(el.firstElementChild)
    ];

    if (animations.length > 0) {
        await Promise.race([
            Promise.allSettled(animations.map((anim) => anim.finished)),
            new Promise((resolve) => setTimeout(resolve, fallbackMs))
        ]);
    } else {
        await new Promise((resolve) => setTimeout(resolve, Math.min(160, fallbackMs)));
    }

    if (m3MotionTokens.get(el) !== token) {
        return;
    }

    el.removeAttribute('data-m3-closing');
    if (addClasses.length > 0) el.classList.add(...addClasses);
    if (removeClasses.length > 0) el.classList.remove(...removeClasses);
    if (typeof onClosed === 'function') onClosed();
}

/**
 * Opens a modal overlay with M3 Shared Axis Z / elevation entrance.
 * @param {HTMLElement|null} modal
 * @param {{ displayClass?: string }} [options]
 */
export function openModalWithMotion(modal, { displayClass = '' } = {}) {
    openWithMotion(modal, {
        addClasses: displayClass ? [displayClass] : []
    });
}

/**
 * Closes a modal overlay with M3 Emphasized Accelerate exit before hiding.
 * @param {HTMLElement|null} modal
 * @param {{ removeDisplayClass?: string, fallbackMs?: number, onClosed?: Function|null }} [options]
 * @returns {Promise<void>}
 */
export function closeModalWithMotion(
    modal,
    { removeDisplayClass = '', fallbackMs = 190, onClosed = null } = {}
) {
    return closeWithMotion(modal, {
        addClasses: ['hidden'],
        removeClasses: removeDisplayClass ? [removeDisplayClass] : [],
        fallbackMs,
        onClosed
    });
}

/**
 * Triggers a one-shot Material You Expressive spring pop class on an element.
 * @param {HTMLElement|null} el
 * @param {string} [className]
 * @param {number} [durationMs]
 */
export function triggerSpringPop(el, className = 'm3-bookmark-pop', durationMs = 380) {
    if (!el || !prefersMotionEnabled()) return;
    el.classList.remove(className);
    if (el._m3PopTimeout) {
        clearTimeout(el._m3PopTimeout);
        el._m3PopTimeout = null;
    }
    requestAnimationFrame(() => {
        if (!el) return;
        el.classList.add(className);
        el._m3PopTimeout = setTimeout(() => {
            el.classList.remove(className);
            el._m3PopTimeout = null;
        }, durationMs);
    });
}

/**
 * Resolves a relative asset path depending on whether the current page is inside /pages/.
 * @param {string} relativePath - Path relative to project root (e.g. 'assets/img/pro_tier_wave.svg')
 * @returns {string}
 */
export function getAssetUrl(relativePath) {
    const clean = String(relativePath || '').replace(/^\/+/, '');
    const isSubpage = typeof window !== 'undefined' && window.location.pathname.includes('/pages/');
    return isSubpage ? `../${clean}` : clean;
}

/**
 * Builds the Google-style Pro tier wave chip HTML.
 * @param {{ label?: string, compact?: boolean, className?: string }} [options]
 * @returns {string}
 */
export function buildGoogleProChipHtml({ label = 'Pro', compact = false, className = '' } = {}) {
    const waveSrc = escapeHtml(getAssetUrl('assets/img/pro_tier_wave.svg'));
    const safeLabel = escapeHtml(label || 'Pro');
    const classes = ['kykVM', compact ? 'kykVM--sm' : '', className].filter(Boolean).join(' ');
    return `<div class="${classes}" aria-hidden="true"><img src="${waveSrc}" class="oU5yj" alt="" role="presentation"><span class="YzbLde">${safeLabel}</span></div>`;
}

/**
 * Builds a user profile avatar with the Google subscriber gradient ring when isPro is true.
 * @param {{ photoUrl?: string, displayName?: string, isPro?: boolean, sizeClass?: string, compact?: boolean, fallbackIconClass?: string }} [options]
 * @returns {string}
 */
export function buildGoogleProfileAvatarHtml({
    photoUrl = '',
    displayName = '',
    isPro = false,
    sizeClass = 'w-16 h-16',
    compact = false,
    fallbackIconClass = 'text-5xl'
} = {}) {
    const safePhoto = sanitizeImageUrl(photoUrl || '');
    const ringSrc = escapeHtml(getAssetUrl('assets/img/pro_avatar_ring.png'));
    const wrapClasses = [
        'google-pro-avatar-wrap',
        sizeClass,
        isPro ? 'is-pro' : '',
        compact ? 'google-pro-avatar-wrap--sm' : ''
    ].filter(Boolean).join(' ');

    const avatarInner = safePhoto
        ? `<img src="${escapeHtml(safePhoto)}" referrerpolicy="no-referrer" class="google-pro-avatar-img ${isPro ? '' : 'border border-[#dadce0]'}" alt="${escapeHtml(displayName || 'Avatar')}">`
        : `<span class="material-symbols-rounded ${fallbackIconClass} leading-none text-[#3b82f7]">account_circle</span>`;

    const ringOverlay = isPro
        ? `<img src="${ringSrc}" alt="" aria-hidden="true" class="google-pro-avatar-ring">`
        : '';

    return `<div class="${wrapClasses}">${avatarInner}${ringOverlay}</div>`;
}

/**
 * Safely parses JSON returning a fallback on malformed strings.
 * @param {string|null|undefined} raw
 * @param {*} [fallback]
 * @returns {*}
 */
export function safeJsonParse(raw, fallback = null) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
}

/**
 * Strictly validates 6-digit hex color strings to block SVG/HTML attribute injection.
 * @param {*} color
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeHexColor(color, fallback = '#3b82f7') {
    const str = typeof color === 'string' ? color.trim() : '';
    return /^#[0-9a-fA-F]{6}$/.test(str) ? str : fallback;
}

const VALID_CARD_TYPES = new Set([
    'open',
    'open_double',
    'fill',
    'multiple_choice',
    'select_all',
    'anki',
    'flowchart',
    'divisor',
    'divider',
    'note'
]);

/**
 * Canonical card normalizer shared across deck import, bulk-add, AI generation, and game restore.
 * Enforces card schema, preserves stable IDs, clears invalid fields, and protects against prototype keys.
 * @param {*} rawCard
 * @param {{ index?: number, existingCard?: Object|null, preserveId?: boolean }} [options]
 * @returns {Object|null}
 */
export function normalizeCard(rawCard, { index = 0, existingCard = null, preserveId = true } = {}) {
    if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) return null;

    let rawType = String(rawCard.type || existingCard?.type || 'open').trim().toLowerCase();
    if (rawType === 'select-all' || rawType === 'selectall' || rawType === 'marcar_todas') {
        rawType = 'select_all';
    }
    const type = VALID_CARD_TYPES.has(rawType) ? (rawType === 'divider' ? 'divisor' : rawType) : 'open';

    const existingId = preserveId ? (existingCard?.id || rawCard.id) : null;
    const id = (typeof existingId === 'string' && existingId.trim()) ? existingId.trim() : generateSecureId(`c${index}`);

    const cleanImage = sanitizeImageUrl(rawCard.image || rawCard.img || '');
    let cleanArrows = null;
    if (Array.isArray(rawCard.imageArrows) && rawCard.imageArrows.length > 0) {
        const sanitizedArrows = rawCard.imageArrows
            .filter(a => a && typeof a === 'object')
            .slice(0, 40)
            .map(a => ({
                x1: Math.min(100, Math.max(0, Number(a.x1) || 0)),
                y1: Math.min(100, Math.max(0, Number(a.y1) || 0)),
                x2: Math.min(100, Math.max(0, Number(a.x2) || 0)),
                y2: Math.min(100, Math.max(0, Number(a.y2) || 0)),
                color: sanitizeHexColor(a.color, '#3b82f7')
            }));
        if (sanitizedArrows.length > 0) cleanArrows = sanitizedArrows;
    }

    let cleanCrop = null;
    if (rawCard.imageCrop && typeof rawCard.imageCrop === 'object') {
        const x = Math.min(99, Math.max(0, Number(rawCard.imageCrop.x) || 0));
        const y = Math.min(99, Math.max(0, Number(rawCard.imageCrop.y) || 0));
        const width = Math.min(100 - x, Math.max(1, Number(rawCard.imageCrop.width) || 100));
        const height = Math.min(100 - y, Math.max(1, Number(rawCard.imageCrop.height) || 100));
        cleanCrop = { x, y, width, height };
    }

    if (type === 'divisor' || type === 'note') {
        return {
            id,
            type,
            text: String(rawCard.text ?? rawCard.title ?? rawCard.description ?? ''),
            subject: String(rawCard.subject || ''),
            topic: String(rawCard.topic || '')
        };
    }

    const card = {
        id,
        type,
        description: String(rawCard.description ?? rawCard.question ?? rawCard.front ?? ''),
        subject: String(rawCard.subject || ''),
        topic: String(rawCard.topic || '')
    };

    if (rawCard.explanation) card.explanation = String(rawCard.explanation);
    if (rawCard.tip) card.tip = String(rawCard.tip);
    if (cleanImage) card.image = cleanImage;
    if (cleanArrows) card.imageArrows = cleanArrows;
    if (cleanCrop) card.imageCrop = cleanCrop;
    if (rawCard.imageShowNumbers !== undefined) card.imageShowNumbers = Boolean(rawCard.imageShowNumbers);
    if (Number.isFinite(Number(rawCard.difficulty))) card.difficulty = Number(rawCard.difficulty);

    if (type === 'multiple_choice') {
        card.options = Array.isArray(rawCard.options)
            ? rawCard.options.map(o => String(o ?? '')).filter(Boolean).slice(0, 10)
            : [];
        const rawCorrect = rawCard.correctOptionIndex !== undefined ? rawCard.correctOptionIndex : rawCard.correct;
        const parsedIdx = Number(rawCorrect);
        card.correctOptionIndex = (Number.isInteger(parsedIdx) && parsedIdx >= 0 && parsedIdx < card.options.length) ? parsedIdx : 0;
        card.answer = String(rawCard.answer ?? card.options[card.correctOptionIndex] ?? '');
    } else if (type === 'select_all') {
        card.options = Array.isArray(rawCard.options)
            ? rawCard.options.map(o => String(o ?? '')).filter(Boolean).slice(0, 10)
            : [];
        const rawIndices = Array.isArray(rawCard.correctOptionIndices)
            ? rawCard.correctOptionIndices
            : (Array.isArray(rawCard.correctIndices) ? rawCard.correctIndices : null);
        let validIndices = [];
        if (rawIndices) {
            validIndices = [...new Set(
                rawIndices
                    .map(v => Number(v))
                    .filter(idx => Number.isInteger(idx) && idx >= 0 && idx < card.options.length)
            )].sort((a, b) => a - b);
        }
        if (validIndices.length === 0 && Array.isArray(rawCard.correctAnswers) && rawCard.correctAnswers.length > 0) {
            const normSet = new Set(rawCard.correctAnswers.map(a => String(a ?? '').trim().toLowerCase()).filter(Boolean));
            validIndices = card.options
                .map((opt, idx) => normSet.has(opt.trim().toLowerCase()) ? idx : -1)
                .filter(idx => idx !== -1);
        }
        if (validIndices.length === 0 && typeof rawCard.answer === 'string' && rawCard.answer.trim()) {
            const parts = rawCard.answer.split(';').map(p => p.trim().toLowerCase()).filter(Boolean);
            const normSet = new Set(parts);
            validIndices = card.options
                .map((opt, idx) => normSet.has(opt.trim().toLowerCase()) ? idx : -1)
                .filter(idx => idx !== -1);
        }
        if (validIndices.length === 0 && card.options.length > 0) {
            validIndices = [0];
        }
        card.correctOptionIndices = validIndices;
        card.answer = String(
            rawCard.answer && String(rawCard.answer).trim()
                ? rawCard.answer
                : validIndices.map(i => card.options[i]).filter(Boolean).join('; ')
        );
    } else if (type === 'open_double') {
        card.answers = Array.isArray(rawCard.answers)
            ? rawCard.answers.map(a => String(a ?? '')).slice(0, 6)
            : [String(rawCard.answer ?? ''), String(rawCard.answer2 ?? '')];
        card.answer = String(rawCard.answer ?? card.answers[0] ?? '');
    } else if (type === 'fill') {
        card.answers = Array.isArray(rawCard.answers)
            ? rawCard.answers.map(a => String(a ?? ''))
            : (rawCard.answer ? [String(rawCard.answer)] : []);
        card.answer = String(rawCard.answer ?? card.answers[0] ?? '');
    } else if (type === 'flowchart') {
        card.flowchart = rawCard.flowchart ?? null;
        if (rawCard.steps) card.steps = rawCard.steps;
        if (rawCard.edges) card.edges = rawCard.edges;
        if (rawCard.answer !== undefined) card.answer = String(rawCard.answer ?? '');
    } else {
        card.answer = String(rawCard.answer ?? rawCard.back ?? '');
    }

    // Preserve FSRS & scheduler state if present on card
    for (const schedKey of ['dueStep', 'fsrsState', 'fsrsReps', 'fsrsLapses', 'fsrsDifficulty', 'fsrsStability', 'fsrsLastReviewed', 'streak', 'interval', 'nextReview', 'lastReviewed', 'ease']) {
        if (rawCard[schedKey] !== undefined) {
            card[schedKey] = rawCard[schedKey];
        }
    }

    return card;
}

/**
 * Normalizes an array of cards via normalizeCard(), filtering out invalid entries.
 * @param {Array} cards
 * @param {{ preserveId?: boolean }} [options]
 * @returns {Array<Object>}
 */
export function normalizeDeckCards(cards, { preserveId = true } = {}) {
    if (!Array.isArray(cards)) return [];
    const normalized = [];
    for (let i = 0; i < cards.length; i++) {
        const card = normalizeCard(cards[i], { index: i, preserveId });
        if (card) normalized.push(card);
    }
    return normalized;
}

/**
 * Parses structured TXT flashcard text using the canonical Spaiq TXT syntax
 * (`(type) ...` / `[type]: ...` / `answer : question`, plus optional `{cloze}` blanks).
 * Shared parser between Generate and Bulk Add pages.
 * @param {string} rawText
 * @param {{ onFlowchartLine?: (body: string) => Object|null, includeDivisor?: boolean }} [options]
 * @returns {Array<Object>}
 */
export function parseStructuredTxtCards(rawText, { onFlowchartLine = null, includeDivisor = true } = {}) {
    if (!rawText || typeof rawText !== 'string') return [];
    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const parsedCards = [];

    for (const line of lines) {
        if (line.startsWith('#') || line.startsWith('//')) continue;

        if (includeDivisor) {
            const divisorMatch = line.match(/^(?:divisor|divider)\s*:\s*(.*)$/i) || line.match(/^[([]\s*(?:divisor|divider)\s*[\])]:?\s*(.*)$/i);
            if (divisorMatch) {
                const divText = divisorMatch[1].trim();
                if (divText) {
                    parsedCards.push(normalizeCard({ type: 'divisor', text: divText }, { index: parsedCards.length }));
                }
                continue;
            }
        }

        const flowchartMatch = line.match(/^[([]\s*(?:flowchart|fluxograma|flow)\s*[\])]:?\s*(.*)$/i);
        const openDoubleMatch = line.match(/^[([]\s*(?:open[_-]?double|duplo|double)\s*[\])]:?\s*(.*)$/i);
        const fillMatch = line.match(/^[([]\s*(?:fill|preencher|lacunas?|cloze)\s*[\])]:?\s*(.*)$/i);
        const selectAllMatch = line.match(/^[([]\s*(?:select[_-]?all|marcar[_-]?todas|selecione[_-]?todas)\s*[\])]:?\s*(.*)$/i);
        const mcMatch = line.match(/^[([]\s*(?:multiple[_-]?choice|multipla[_-]?escolha|mc)\s*[\])]:?\s*(.*)$/i);
        const ankiMatch = line.match(/^[([]\s*(?:anki[_-]?like|anki)\s*[\])]:?\s*(.*)$/i);
        const openMatch = line.match(/^[([]\s*(?:open|tradicional|aberta?)\s*[\])]:?\s*(.*)$/i);

        if (flowchartMatch && typeof onFlowchartLine === 'function') {
            const parsedFlow = onFlowchartLine(flowchartMatch[1].trim());
            if (parsedFlow) parsedCards.push(normalizeCard(parsedFlow, { index: parsedCards.length }));
        } else if (fillMatch) {
            const content = fillMatch[1].trim();
            const braceRegex = /\{([^{}]+)\}/g;
            const braceAnswers = [];
            let m;
            while ((m = braceRegex.exec(content)) !== null) {
                const v = m[1].trim();
                if (v) braceAnswers.push(v);
            }
            if (braceAnswers.length > 0) {
                const description = content.replace(/\{([^{}]+)\}/g, (full, inner) => inner.trim() ? '_' : full).trim();
                parsedCards.push(normalizeCard({ type: 'fill', description, answers: braceAnswers, answer: braceAnswers.join('; ') }, { index: parsedCards.length }));
            } else if (content.includes(':')) {
                const idx = content.indexOf(':');
                const part1 = content.substring(0, idx).trim();
                const part2 = content.substring(idx + 1).trim();
                const blankRegex = /(?:\[\s*_{1,}\s*\]|(?<![a-zA-Z0-9\u00C0-\u017F])_{1,}(?![a-zA-Z0-9\u00C0-\u017F]))/;
                let answersPart = part1;
                let description = part2;
                if (blankRegex.test(part1) && !blankRegex.test(part2)) {
                    description = part1;
                    answersPart = part2;
                }
                const answers = answersPart.split(';').map(a => a.trim()).filter(Boolean);
                if (description && answers.length > 0) {
                    parsedCards.push(normalizeCard({ type: 'fill', description, answers, answer: answers.join('; ') }, { index: parsedCards.length }));
                }
            }
        } else if (openDoubleMatch) {
            const content = openDoubleMatch[1].trim();
            const idx = content.indexOf(':');
            if (idx !== -1) {
                const [a1, a2] = content.substring(0, idx).split(';').map(s => s.trim());
                const desc = content.substring(idx + 1).trim();
                if (desc && (a1 || a2)) {
                    const card = normalizeCard({ type: 'open_double', description: desc, answers: [a1 || '', a2 || ''], answer: a1 || '' }, { index: parsedCards.length });
                    if (card) {
                        card.answer2 = a2 || '';
                        parsedCards.push(card);
                    }
                }
            }
        } else if (selectAllMatch) {
            const content = selectAllMatch[1].trim();
            const idx = content.indexOf(':');
            if (idx !== -1) {
                const correctList = content.substring(0, idx).split(';').map(s => s.trim()).filter(Boolean);
                const desc = content.substring(idx + 1).trim();
                if (correctList.length > 0 && desc) {
                    const options = [...correctList];
                    while (options.length < Math.max(4, correctList.length + 1)) {
                        options.push(`Opção ${options.length + 1}`);
                    }
                    const correctOptionIndices = correctList.map((_, i) => i);
                    parsedCards.push(normalizeCard({
                        type: 'select_all',
                        description: desc,
                        answer: correctList.join('; '),
                        options,
                        correctOptionIndices
                    }, { index: parsedCards.length }));
                }
            }
        } else if (mcMatch) {
            const content = mcMatch[1].trim();
            const idx = content.indexOf(':');
            if (idx !== -1) {
                const ans = content.substring(0, idx).trim();
                const desc = content.substring(idx + 1).trim();
                if (ans && desc) {
                    parsedCards.push(normalizeCard({
                        type: 'multiple_choice',
                        description: desc,
                        answer: ans,
                        options: [ans, 'Opção 2', 'Opção 3', 'Opção 4'],
                        correctOptionIndex: 0
                    }, { index: parsedCards.length }));
                }
            }
        } else if (ankiMatch) {
            const content = ankiMatch[1].trim();
            const idx = content.indexOf(':');
            if (idx !== -1) {
                const front = content.substring(0, idx).trim();
                const back = content.substring(idx + 1).trim();
                if (front && back) {
                    parsedCards.push(normalizeCard({ type: 'anki', description: front, answer: back }, { index: parsedCards.length }));
                }
            }
        } else {
            const content = openMatch ? openMatch[1].trim() : line;
            const idx = content.indexOf(':');
            if (idx !== -1) {
                const ans = content.substring(0, idx).trim();
                const desc = content.substring(idx + 1).trim();
                if (ans && desc) {
                    parsedCards.push(normalizeCard({ type: 'open', description: desc, answer: ans }, { index: parsedCards.length }));
                }
            }
        }
    }
    return parsedCards.filter(Boolean);
}

/**
 * Validates and normalizes JSON backup/deck payloads (array of cards or { allQuestions/cards/questionsPool }).
 * @param {*} parsedJson
 * @returns {{ valid: boolean, cards: Array<Object>, meta?: Object }}
 */
export function parseDeckBackupPayload(parsedJson) {
    if (!parsedJson || typeof parsedJson !== 'object') {
        return { valid: false, cards: [] };
    }
    const rawArray = Array.isArray(parsedJson)
        ? parsedJson
        : (Array.isArray(parsedJson.allQuestions)
            ? parsedJson.allQuestions
            : (Array.isArray(parsedJson.cards)
                ? parsedJson.cards
                : (Array.isArray(parsedJson.questionsPool) ? parsedJson.questionsPool : null)));
    if (!rawArray) {
        return { valid: false, cards: [] };
    }
    const cards = normalizeDeckCards(rawArray, { preserveId: true });
    if (cards.length === 0) {
        return { valid: false, cards: [] };
    }
    return { valid: true, cards, meta: Array.isArray(parsedJson) ? null : parsedJson };
}





