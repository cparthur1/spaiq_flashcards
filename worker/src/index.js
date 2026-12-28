// SPDX-License-Identifier: GPL-2.0-only
/**
 * Flashcards WebApp - Cloudflare Worker Backend
 * Provides:
 * 1. Secure Gemini AI Proxy (without exposing server API keys to client)
 * 2. Stripe Payment Processing (R$ 4,99/mês Pro, R$ 67,00 pacote 18 meses, R$ 1,49 geração extra/avulsa)
 * 3. Webhook Handlers with Firebase Admin OAuth2 token minting
 * 4. User Quota & Pro Claim Management
 */

import { verifyFirebaseIdToken, setFirebaseUserProClaim, deleteFirebaseUser, getFirebaseUserByEmail, getFirebaseUserByUid } from './google-auth.js';
import { AI_MODELS_CONFIG, resolveModelConfig, callGemini, callGeminiDecision, callGeminiWithCoverageAudit, uploadMediaToGeminiFilesApi } from './gemini.js';
import { DELETE_FIELD, getUserDocument, getUserDocumentWithMeta, updateUserDocument, deleteUserDocument, getDocument, setDocument, createDocumentOnce, deleteDeckDocument, clearUserCloudData, deleteDocument, findUserByApiKey, sha256Hex } from './firestore.js';
import { fetchCambluClubeStatus, getCachedCambluClubeStatus, resolveUserEntitlement } from './camblu-clube.js';
import {
  PRO_PLAN_MONTHLY,
  PRO_PLAN_18_MONTHS,
  PRO_18M_DURATION_MONTHS,
  addMonthsIso,
  getStripeClient,
  createSubscription,
  createExtraGenerationPayment,
  checkCustomerProStatusInStripe,
  getSubscriptionDetails,
  cancelSubscription,
  reactivateSubscription,
  deleteStripeCustomer
} from './stripe.js';

const ALLOWED_ORIGINS = [
  'https://flashcards.camblu.org',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];

const ALLOWED_CORS_ORIGINS = [
  ...ALLOWED_ORIGINS,
  'https://gorit.camblu.org'
];

const WHITELIST_CACHE_TTL_MS = 60 * 1000;
let cachedLifetimeEmails = null;
let lifetimeCacheExpiry = 0;

/**
 * Fetches the Lifetime Pro email whitelist from server-only Firestore document `app_config/pro_whitelist`.
 * Cached briefly per isolate (60s) to avoid redundant Firestore reads while keeping console edits fast to propagate.
 */
async function getLifetimeProEmails(serviceAccount) {
  if (!serviceAccount) return [];
  const now = Date.now();
  if (cachedLifetimeEmails && now < lifetimeCacheExpiry) {
    return cachedLifetimeEmails;
  }
  try {
    const doc = await getDocument(serviceAccount, 'app_config', 'pro_whitelist');
    const rawList = Array.isArray(doc?.emails) ? doc.emails : [];
    const normalized = rawList
      .map(e => String(e || '').toLowerCase().trim())
      .filter(e => e.includes('@'));
    cachedLifetimeEmails = normalized;
    lifetimeCacheExpiry = now + WHITELIST_CACHE_TTL_MS;
    return normalized;
  } catch (err) {
    console.warn('[Whitelist] Falha ao ler app_config/pro_whitelist no Firestore:', err?.message || err);
    return cachedLifetimeEmails || [];
  }
}

function isAiStudioFileUri(rawUri) {
  if (typeof rawUri !== 'string') return false;
  try {
    const parsed = new URL(rawUri);
    return parsed.protocol === 'https:' &&
      parsed.hostname === 'generativelanguage.googleapis.com' &&
      /^\/v1beta\/files\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function sanitizeContentsFileUris(contents) {
  if (!Array.isArray(contents)) return { ok: true, hasAiStudioFileData: false };
  let hasAiStudioFileData = false;
  for (const turn of contents) {
    if (!Array.isArray(turn?.parts)) continue;
    for (const part of turn.parts) {
      if (part && typeof part === 'object' && part.fileData && typeof part.fileData === 'object') {
        const uri = part.fileData.fileUri;
        if (!isAiStudioFileUri(uri)) {
          return { ok: false, hasAiStudioFileData: false };
        }
        hasAiStudioFileData = true;
      }
    }
  }
  return { ok: true, hasAiStudioFileData };
}

async function constantTimeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = a.length ^ b.length;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

function isDateWithinServerWindow(dateStr, maxDaysSkew = 1) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsedMs = Date.parse(`${dateStr}T12:00:00.000Z`);
  if (!Number.isFinite(parsedMs)) return false;
  const nowDayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
  return Math.abs(parsedMs - nowDayMs) <= maxDaysSkew * 24 * 60 * 60 * 1000;
}

function sanitizeGeminiModel(requestedModel, fallbackTier = 'flashLite', { allowDecision = false } = {}) {
  return resolveModelConfig(requestedModel, fallbackTier, { allowDecision }).model;
}

function isDecisionModel(modelName) {
  return Boolean(modelName && modelName === (AI_MODELS_CONFIG.models?.decision || 'gemini-decision-1'));
}

function getSafeOrigin(request) {
  const origin = request.headers.get('Origin');
  return ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
}

function sanitizeReturnUrl(candidateUrl, request) {
  const fallback = `${getSafeOrigin(request)}/?session_id={CHECKOUT_SESSION_ID}`;
  if (!candidateUrl || typeof candidateUrl !== 'string') return fallback;
  try {
    const parsed = new URL(candidateUrl);
    if (!ALLOWED_ORIGINS.includes(parsed.origin)) {
      return fallback;
    }
    return candidateUrl;
  } catch {
    return fallback;
  }
}

function redactUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}/[redacted]`;
  } catch {
    return '[invalid-url]';
  }
}

function ipv4BytesToInt(octets) {
  return (((octets[0] << 24) >>> 0) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function isBlockedIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 "This" network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

function parseIpv4Literal(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(n => Number(n));
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function parseIpv6Groups(rawHost) {
  const clean = rawHost.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!clean.includes(':')) return null;

  let working = clean;
  // Expand trailing embedded IPv4 dotted quad (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Literal(tail);
    if (!octets) return 'INVALID';
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = working.split('::');
  if (dblParts.length > 2) return 'INVALID';
  let groups;
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(':') : [];
    const right = dblParts[1] ? dblParts[1].split(':') : [];
    const fillCount = 8 - (left.length + right.length);
    if (fillCount < 1) return 'INVALID';
    groups = [...left, ...Array(fillCount).fill('0'), ...right];
  } else {
    groups = working.split(':');
  }
  if (groups.length !== 8) return 'INVALID';
  const parsed = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  if (parsed.some(v => v < 0 || v > 0xffff)) return 'INVALID';
  return parsed;
}

function isBlockedIpv6Groups(groups) {
  const isAllZeroPrefix = (n) => groups.slice(0, n).every(g => g === 0);
  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) return true;
  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or IPv4-translated ::ffff:0:0:0/96
  if (
    (isAllZeroPrefix(5) && groups[5] === 0xffff) ||
    isAllZeroPrefix(6) ||
    (isAllZeroPrefix(4) && groups[4] === 0xffff && groups[5] === 0)
  ) {
    const octets = [(groups[6] >> 8) & 0xff, groups[6] & 0xff, (groups[7] >> 8) & 0xff, groups[7] & 0xff];
    return isBlockedIpv4Octets(octets);
  }
  // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    return true; // disallow NAT64 synthesis destinations outright
  }
  // Unique local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 & multicast ff00::/8
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xff00) === 0xff00) return true;
  // Discard-only 100::/64 & doc 2001:db8::/32
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // Teredo 2001::/32 & 6to4 2002::/16 (can tunnel private IPv4)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;
  if (groups[0] === 0x2002) {
    const octets = [(groups[1] >> 8) & 0xff, groups[1] & 0xff, (groups[2] >> 8) & 0xff, groups[2] & 0xff];
    if (isBlockedIpv4Octets(octets)) return true;
  }
  return false;
}

/**
 * Validate user-configured webhook URL to prevent SSRF against internal/private networks
 */
export function validateWebhookUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'URL ausente.' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 2048) {
    return { valid: false, reason: 'URL muito longa.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'Formato de URL inválido.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'A URL do webhook deve utilizar HTTPS (https://).' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Credenciais embutidas na URL não são permitidas.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { valid: false, reason: 'Apenas a porta padrão HTTPS (443) é permitida.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    !host.includes('.') && !host.includes(':') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.nip.io') ||
    host.endsWith('.sslip.io') ||
    host.endsWith('.xip.io')
  ) {
    return { valid: false, reason: 'Endereços de rede privada ou local não são permitidos.' };
  }

  const ipv4Octets = parseIpv4Literal(host);
  if (ipv4Octets) {
    if (isBlockedIpv4Octets(ipv4Octets) || ipv4BytesToInt(ipv4Octets) === 0) {
      return { valid: false, reason: 'Endereços IP privados ou reservados não são permitidos.' };
    }
    return { valid: true, url: parsed.toString() };
  }

  if (host.includes(':') || host.startsWith('[')) {
    const groups = parseIpv6Groups(host);
    if (groups === 'INVALID' || (Array.isArray(groups) && isBlockedIpv6Groups(groups))) {
      return { valid: false, reason: 'Endereços IPv6 privados, mapeados ou reservados não são permitidos.' };
    }
  }

  return { valid: true, url: parsed.toString() };
}

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin');
  const allowedOrigin = ALLOWED_CORS_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];

  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-Turnstile-Token, X-File-Name',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function jsonResponse(data, status = 200, corsHeaders = {}, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders,
      ...extraHeaders
    }
  });
}

async function parseJsonBody(request, corsHeaders, maxBytes = 10 * 1024 * 1024, { allowEmpty = false } = {}) {
  const declaredLen = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return {
      ok: false,
      response: jsonResponse({ error: 'payload_too_large', message: 'Tamanho da requisição excede o limite permitido.' }, 413, corsHeaders)
    };
  }
  let text = '';
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let totalBytes = 0;
    try {
      let chunk = await reader.read();
      while (!chunk.done) {
        if (chunk.value) {
          totalBytes += chunk.value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return {
              ok: false,
              response: jsonResponse({ error: 'payload_too_large', message: 'Tamanho da requisição excede o limite permitido.' }, 413, corsHeaders)
            };
          }
          text += decoder.decode(chunk.value, { stream: true });
        }
        chunk = await reader.read();
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  } else {
    text = await request.text();
    const actualBytes = new TextEncoder().encode(text).byteLength;
    if (actualBytes > maxBytes) {
      return {
        ok: false,
        response: jsonResponse({ error: 'payload_too_large', message: 'Tamanho da requisição excede o limite permitido.' }, 413, corsHeaders)
      };
    }
  }
  if (!text.trim()) {
    if (allowEmpty) return { ok: true, data: {} };
    return {
      ok: false,
      response: jsonResponse({ error: 'invalid_json', message: 'Corpo JSON obrigatório ou inválido.' }, 400, corsHeaders)
    };
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        response: jsonResponse({ error: 'invalid_json', message: 'Objeto JSON inválido.' }, 400, corsHeaders)
      };
    }
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ error: 'invalid_json', message: 'JSON malformado na requisição.' }, 400, corsHeaders)
    };
  }
}

function sanitizeGenerationConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return undefined;
  const clean = {};
  if (typeof rawConfig.temperature === 'number' && Number.isFinite(rawConfig.temperature)) {
    clean.temperature = Math.max(0, Math.min(2, rawConfig.temperature));
  }
  if (typeof rawConfig.topP === 'number' && Number.isFinite(rawConfig.topP)) {
    clean.topP = Math.max(0, Math.min(1, rawConfig.topP));
  }
  if (typeof rawConfig.topK === 'number' && Number.isFinite(rawConfig.topK)) {
    clean.topK = Math.max(1, Math.min(100, Math.trunc(rawConfig.topK)));
  }
  if (typeof rawConfig.maxOutputTokens === 'number' && Number.isFinite(rawConfig.maxOutputTokens)) {
    clean.maxOutputTokens = Math.max(1, Math.min(65536, Math.trunc(rawConfig.maxOutputTokens)));
  }
  if (rawConfig.responseMimeType === 'application/json' || rawConfig.responseMimeType === 'text/plain') {
    clean.responseMimeType = rawConfig.responseMimeType;
  }
  if (rawConfig.thinkingConfig && typeof rawConfig.thinkingConfig === 'object' && !Array.isArray(rawConfig.thinkingConfig)) {
    const tc = {};
    if (typeof rawConfig.thinkingConfig.thinkingLevel === 'string') {
      const lvl = rawConfig.thinkingConfig.thinkingLevel.toUpperCase();
      if (['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'].includes(lvl)) tc.thinkingLevel = lvl;
    }
    if (typeof rawConfig.thinkingConfig.includeThoughts === 'boolean') {
      tc.includeThoughts = rawConfig.thinkingConfig.includeThoughts;
    }
    if (typeof rawConfig.thinkingConfig.thinkingBudget === 'number' && Number.isFinite(rawConfig.thinkingConfig.thinkingBudget)) {
      tc.thinkingBudget = Math.max(0, Math.min(24576, Math.trunc(rawConfig.thinkingConfig.thinkingBudget)));
    }
    if (Object.keys(tc).length > 0) clean.thinkingConfig = tc;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

const webhookTestRateLimit = new Map();
const WEBHOOK_TEST_COOLDOWN_MS = 10000;

function getServiceAccount(env) {
  if (env.FIREBASE_SERVICE_ACCOUNT_OBJ) return env.FIREBASE_SERVICE_ACCOUNT_OBJ;
  if (!env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('Configuração FIREBASE_SERVICE_ACCOUNT não definida');
  }
  return typeof env.FIREBASE_SERVICE_ACCOUNT === 'string'
    ? JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)
    : env.FIREBASE_SERVICE_ACCOUNT;
}

/**
 * Selects the appropriate Gemini API key and provider based on entitlement source.
 * Clube CAMBLU subscribers route to CAMBLU's dedicated Google Cloud (Vertex AI Express Mode) key.
 */
function resolveGeminiClientConfig(env, entitlement) {
  const cambluKey = typeof env?.CAMBLU_GEMINI_API_KEY === 'string' ? env.CAMBLU_GEMINI_API_KEY.trim() : '';
  if (entitlement?.proSource === 'camblu_clube' && cambluKey) {
    return {
      apiKey: cambluKey,
      provider: 'vertex'
    };
  }
  return {
    apiKey: env?.GEMINI_API_KEY,
    provider: 'aistudio'
  };
}

async function getEntitlement({
  env,
  serviceAccount = null,
  user = null,
  userDoc = null,
  ctx = null,
  refreshLive = false,
  allowStripeLookup = false,
  syncClaim = false
}) {
  const lifetimeEmails = serviceAccount ? await getLifetimeProEmails(serviceAccount) : [];
  return await resolveUserEntitlement({
    env,
    serviceAccount,
    user,
    userDoc,
    ctx,
    refreshLive,
    allowStripeLookup,
    syncClaim,
    lifetimeEmails,
    checkStripeFn: checkCustomerProStatusInStripe,
    setProClaimFn: setFirebaseUserProClaim,
    updateUserDocFn: updateUserDocument
  });
}

async function claimAndGrantExtraGeneration({ serviceAccount, uid, sessionId }) {
  const claim = await createDocumentOnce(serviceAccount, 'processed_stripe_sessions', sessionId, {
    uid,
    type: 'extra_deck',
    claimedAt: new Date().toISOString()
  });

  if (!claim.created) {
    const existingDoc = await getUserDocument(serviceAccount, uid).catch(() => null);
    return {
      grantedNow: false,
      extraGenerations: existingDoc?.extraGenerations || 0,
      userDoc: existingDoc
    };
  }

  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const meta = await getUserDocumentWithMeta(serviceAccount, uid);
      const userDoc = meta?.data || null;
      const paidSessions = Array.isArray(userDoc?.paidSessionIds) ? [...userDoc.paidSessionIds] : [];
      const currentExtras = Number(userDoc?.extraGenerations) || 0;
      if (paidSessions.includes(sessionId)) {
        return { grantedNow: false, extraGenerations: currentExtras, userDoc };
      }
      const nextExtras = currentExtras + 1;
      paidSessions.push(sessionId);
      try {
        await updateUserDocument(
          serviceAccount,
          uid,
          {
            extraGenerations: nextExtras,
            paidSessionIds: paidSessions,
            updatedAt: new Date().toISOString()
          },
          meta?.updateTime ? { updateTime: meta.updateTime } : { exists: false }
        );
        return {
          grantedNow: true,
          extraGenerations: nextExtras,
          userDoc: { ...(userDoc || {}), extraGenerations: nextExtras, paidSessionIds: paidSessions }
        };
      } catch (err) {
        if (err?.code === 'CONFLICT' && attempt < 3) continue;
        throw err;
      }
    }
    throw new Error('Falha de concorrência ao creditar geração extra após múltiplas tentativas.');
  } catch (err) {
    // Release session claim lock on failure so Stripe webhook / verify retry can grant the paid credit
    await deleteDocument(serviceAccount, 'processed_stripe_sessions', sessionId).catch(() => {});
    throw err;
  }
}

function isPro18mSession(session) {
  return Boolean(
    session?.metadata?.plan === PRO_PLAN_18_MONTHS ||
    session?.metadata?.type === PRO_PLAN_18_MONTHS
  );
}

async function claimAndActivate18MonthPro({ serviceAccount, uid, session }) {
  const nowDate = new Date();
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();

  const claim = await createDocumentOnce(serviceAccount, 'processed_stripe_sessions', session.id, {
    uid,
    type: PRO_PLAN_18_MONTHS,
    claimedAt: nowIso
  });

  if (!claim.created) {
    const existingDoc = await getUserDocument(serviceAccount, uid).catch(() => null);
    if (existingDoc?.subscription?.status === 'active') {
      await setFirebaseUserProClaim(serviceAccount, uid, true).catch(() => {});
    }
    return {
      activatedNow: false,
      subscription: existingDoc?.subscription || null
    };
  }

  const existingDoc = await getUserDocument(serviceAccount, uid).catch(() => null);
  const existingSub = existingDoc?.subscription;
  const existingValidMs = existingSub?.plan === PRO_PLAN_18_MONTHS && existingSub?.status === 'active' && existingSub?.validUntil
    ? Date.parse(existingSub.validUntil)
    : NaN;
  const startBase = Number.isFinite(existingValidMs) && existingValidMs > nowMs
    ? new Date(existingValidMs)
    : nowDate;
  const validUntil = addMonthsIso(startBase, PRO_18M_DURATION_MONTHS);

  const subscription = {
    status: 'active',
    plan: PRO_PLAN_18_MONTHS,
    billingType: 'one_time',
    provider: 'stripe',
    checkoutSessionId: session.id,
    paymentIntentId: typeof session.payment_intent === 'string'
      ? session.payment_intent
      : (session.payment_intent?.id || ''),
    customerId: typeof session.customer === 'string'
      ? session.customer
      : (session.customer?.id || existingSub?.customerId || ''),
    purchasedAt: nowIso,
    validUntil,
    currentPeriodEnd: validUntil.slice(0, 10),
    cancelAtPeriodEnd: false,
    updatedAt: nowIso
  };

  try {
    await Promise.all([
      setFirebaseUserProClaim(serviceAccount, uid, true),
      updateUserDocument(serviceAccount, uid, { subscription })
    ]);
  } catch (err) {
    // Release session claim lock on failure so Stripe webhook / verify retry can activate the paid 18-month package
    await deleteDocument(serviceAccount, 'processed_stripe_sessions', session.id).catch(() => {});
    throw err;
  }

  return { activatedNow: true, subscription };
}

function sanitizeTools(rawTools) {
  if (!Array.isArray(rawTools)) return undefined;
  const safe = [];
  for (const tool of rawTools.slice(0, 4)) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
    if (tool.googleSearch && typeof tool.googleSearch === 'object') {
      safe.push({ googleSearch: {} });
    } else if (tool.google_search && typeof tool.google_search === 'object') {
      safe.push({ google_search: {} });
    }
  }
  return safe.length > 0 ? safe : undefined;
}

async function deactivateStripeSubscriptionIfNoFallback({ serviceAccount, stripe, env, uid, customerId }) {
  let resolvedUid = uid;
  if (!resolvedUid && customerId && env.STRIPE_SECRET_KEY) {
    try {
      const customer = await stripe.customers.retrieve(customerId);
      if (customer && customer.email) {
        const email = (customer.email || '').toLowerCase().trim();
        if (email) {
          const userRecord = await getFirebaseUserByEmail(serviceAccount, email).catch(() => null);
          if (userRecord?.uid) {
            resolvedUid = userRecord.uid;
          }
        }
      }
    } catch (e) {
      console.warn('[Stripe Webhook] Falha ao recuperar cliente cancelado:', e.message);
    }
  }

  if (!resolvedUid) return;

  const [authUser, existingUserDoc] = await Promise.all([
    getFirebaseUserByUid(serviceAccount, resolvedUid).catch(() => null),
    getUserDocument(serviceAccount, resolvedUid).catch(() => null)
  ]);

  // Never revoke Pro or wipe cloud decks if the user has an active unexpired 18-month one-time package
  const existingSub = existingUserDoc?.subscription;
  const existingOneTimeValidUntil = existingSub?.plan === PRO_PLAN_18_MONTHS && existingSub?.status === 'active'
    ? Date.parse(existingSub.validUntil || '')
    : NaN;
  if (Number.isFinite(existingOneTimeValidUntil) && existingOneTimeValidUntil > Date.now()) {
    console.log(`[Stripe Webhook] Assinatura recorrente encerrada, mas UID ${resolvedUid} mantém pacote Pro 18 meses ativo até ${existingSub.validUntil}.`);
    return;
  }

  const email = (authUser && authUser.emailVerified && authUser.hasGoogleProvider)
    ? (authUser.email || '').toLowerCase().trim()
    : '';
  const lifetimeEmails = await getLifetimeProEmails(serviceAccount);
  const isLifetime = Boolean(email && lifetimeEmails.includes(email));
  const cambluCheck = (!isLifetime && email) ? await fetchCambluClubeStatus(email, env).catch(() => null) : null;
  const cachedCamblu = (!isLifetime && (!cambluCheck || !cambluCheck.ok))
    ? getCachedCambluClubeStatus(existingUserDoc)
    : { validNotExpired: false };

  if (isLifetime) {
    const nowIso = new Date().toISOString();
    await setFirebaseUserProClaim(serviceAccount, resolvedUid, true);
    await updateUserDocument(serviceAccount, resolvedUid, {
      email,
      subscription: {
        status: 'active',
        plan: 'pro_lifetime',
        provider: 'whitelist',
        updatedAt: nowIso
      }
    }).catch(() => {});
    console.log(`[Stripe Webhook] Assinatura Stripe encerrada, mas usuário ${resolvedUid} mantém Pro Vitalício.`);
  } else if (cambluCheck?.ok && cambluCheck.isEligiblePro) {
    const nowIso = new Date().toISOString();
    await setFirebaseUserProClaim(serviceAccount, resolvedUid, true);
    await updateUserDocument(serviceAccount, resolvedUid, {
      subscription: {
        status: 'active',
        plan: `camblu_clube_${cambluCheck.tier}`,
        provider: 'camblu_clube',
        tier: cambluCheck.tier,
        tierCode: cambluCheck.tierCode,
        tierName: cambluCheck.tierName,
        validUntil: cambluCheck.validUntil,
        monthlyIncluded: cambluCheck.monthlyIncluded,
        checkedAt: nowIso,
        updatedAt: nowIso
      }
    });
    console.log(`[Stripe Webhook] Assinatura Stripe encerrada, mantido Pro via Clube CAMBLU (${cambluCheck.tier}) para UID: ${resolvedUid}`);
  } else if (!cambluCheck?.ok && cachedCamblu.validNotExpired) {
    console.warn(`[Stripe Webhook] API Clube CAMBLU indisponível para UID ${resolvedUid}; preservando Pro em cache sem apagar dados.`);
  } else {
    await setFirebaseUserProClaim(serviceAccount, resolvedUid, false);
    await updateUserDocument(serviceAccount, resolvedUid, {
      'subscription.status': 'canceled',
      'subscription.cancelAtPeriodEnd': false,
      'subscription.canceledAt': new Date().toISOString()
    });
    // Non-Pro user: wipe all saved cloud decks & notebook from backend database
    await clearUserCloudData(serviceAccount, resolvedUid);
    console.log(`[Stripe Webhook] Pro desativado e dados de nuvem apagados para UID: ${resolvedUid}`);
  }
}

const UNAUTH_TRIAL_WINDOW_MS = 60 * 60 * 1000;
const UNAUTH_TRIAL_MAX_PER_WINDOW = 3;
const unauthTrialRateMap = new Map();

function getClientIpAddress(request) {
  const raw = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '';
  const first = raw.split(',')[0].trim();
  return first || 'unknown';
}

export async function verifyTurnstileToken(env, token, clientIp = 'unknown') {
  const secret = env?.TURNSTILE_SECRET_KEY;
  if (!secret) {
    return { ok: true, skipped: true };
  }
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (cleanToken.length < 10) {
    return { ok: false, error: 'turnstile_required', message: 'Verificação anti-robô obrigatória para continuar o teste gratuito.' };
  }
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', cleanToken);
  if (clientIp && clientIp !== 'unknown') {
    form.set('remoteip', clientIp);
  }
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { ok: false, error: 'turnstile_failed', message: 'Falha ao validar verificação anti-robô. Tente novamente.' };
    }
    const data = await res.json().catch(() => null);
    if (!data?.success) {
      return { ok: false, error: 'turnstile_failed', message: 'Verificação anti-robô inválida ou expirada. Tente novamente.' };
    }
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, error: 'turnstile_failed', message: 'Tempo esgotado ao validar verificação anti-robô.' };
  }
}

export async function consumeUnauthenticatedTrialRateLimit(request, env) {
  const clientIp = getClientIpAddress(request);

  if (env?.TRIAL_RATE_LIMITER && typeof env.TRIAL_RATE_LIMITER.limit === 'function') {
    try {
      const rlRes = await env.TRIAL_RATE_LIMITER.limit({ key: `trial:${clientIp}` });
      if (!rlRes?.success) {
        return { ok: false, clientIp, retryAfterSeconds: 300 };
      }
    } catch {}
  }

  const maxPerWindow = Math.max(1, Number(env?.TRIAL_RATE_LIMIT_MAX || UNAUTH_TRIAL_MAX_PER_WINDOW) || UNAUTH_TRIAL_MAX_PER_WINDOW);
  const now = Date.now();
  const windowBucket = Math.floor(now / UNAUTH_TRIAL_WINDOW_MS);
  const resetSeconds = Math.max(1, Math.ceil(((windowBucket + 1) * UNAUTH_TRIAL_WINDOW_MS - now) / 1000));

  // Try Worker Cache API across edge isolate restarts when available
  if (typeof caches !== 'undefined' && caches?.default && clientIp !== 'unknown') {
    try {
      const cacheKey = new Request(`https://rate-limit.internal/unauth-trial/${encodeURIComponent(clientIp)}/${windowBucket}`);
      const cached = await caches.default.match(cacheKey);
      const count = cached ? (Number(await cached.text()) || 0) : 0;
      if (count >= maxPerWindow) {
        return { ok: false, clientIp, retryAfterSeconds: resetSeconds };
      }
      await caches.default.put(cacheKey, new Response(String(count + 1), {
        headers: { 'Cache-Control': `max-age=${resetSeconds}` }
      }));
      return { ok: true, clientIp, remaining: maxPerWindow - (count + 1) };
    } catch {}
  }

  // Isolate fallback rate-limit tracker (pruned cleanly)
  if (unauthTrialRateMap.size > 5000) {
    for (const [k, v] of unauthTrialRateMap.entries()) {
      if (!v || v.bucket !== windowBucket) unauthTrialRateMap.delete(k);
    }
  }
  const entry = unauthTrialRateMap.get(clientIp);
  if (!entry || entry.bucket !== windowBucket) {
    unauthTrialRateMap.set(clientIp, { bucket: windowBucket, count: 1 });
    return { ok: true, clientIp, remaining: maxPerWindow - 1 };
  }
  if (entry.count >= maxPerWindow) {
    return { ok: false, clientIp, retryAfterSeconds: resetSeconds };
  }
  entry.count += 1;
  return { ok: true, clientIp, remaining: maxPerWindow - entry.count };
}

export default {
  async fetch(request, env, ctx) {
    const corsHeaders = getCorsHeaders(request);

    const url = new URL(request.url);
    const path = url.pathname;

    const isPublicStatsPath = path === '/api/v1/stats' || path === '/api/stats';
    const publicCorsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
      'Access-Control-Max-Age': '86400'
    };

    // Handle CORS Preflight
    if (request.method === 'OPTIONS') {
      if (isPublicStatsPath) {
        return new Response(null, { status: 204, headers: publicCorsHeaders });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      // 1. Health Check
      if (path === '/' || path === '/health') {
        return jsonResponse({
          status: 'ok',
          service: 'flashcards-backend',
          version: '1.0.0',
          time: new Date().toISOString()
        }, 200, corsHeaders);
      }



      // 2. Stripe Webhook (No client auth, called directly by Stripe servers)
      if ((path === '/api/webhook/stripe' || path === '/api/webhook') && request.method === 'POST') {
        return await handleStripeWebhook(request, env);
      }

      // Helper to authenticate user for protected routes
      async function authenticateUser() {
        const authHeader = request.headers.get('Authorization') || '';
        if (!authHeader.startsWith('Bearer ')) {
          throw new Response(JSON.stringify({ error: 'unauthorized', message: 'Token de autenticação ausente' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
        const token = authHeader.substring(7);
        const projectId = env.FIREBASE_PROJECT_ID || 'flashcards-ead57';
        try {
          return await verifyFirebaseIdToken(token, projectId);
        } catch (authErr) {
          throw new Response(JSON.stringify({ error: 'unauthorized', message: authErr.message || 'Token inválido ou expirado' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json', ...corsHeaders }
          });
        }
      }

      // 2.2 Create Stripe Embedded Checkout Form Session (Monthly R$ 4,99/mês or 18-Month Package R$ 67,00)
      if (path === '/api/create-checkout-session' && request.method === 'POST') {
        let user = null;
        let customerId = null;
        try {
          user = await authenticateUser();
          const serviceAccount = getServiceAccount(env);
          const userDoc = await getUserDocument(serviceAccount, user.uid).catch(() => null);
          customerId = userDoc?.subscription?.customerId || null;
        } catch (e) {
          // Authentication is optional for initial checkout session creation, but links user if logged in
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 64 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data || {};
        const requestedPlan = body.plan === PRO_PLAN_18_MONTHS ? PRO_PLAN_18_MONTHS : PRO_PLAN_MONTHLY;

        let returnUrl = `${getSafeOrigin(request)}/?session_id={CHECKOUT_SESSION_ID}`;
        if (typeof body.returnUrl === 'string' && body.returnUrl.trim()) {
          const sanitizedBase = sanitizeReturnUrl(body.returnUrl, request);
          const sep = sanitizedBase.includes('?') ? '&' : '?';
          returnUrl = `${sanitizedBase}${sep}session_id={CHECKOUT_SESSION_ID}`;
        }

        try {
          const session = await createSubscription({ env, user, returnUrl, customerId, plan: requestedPlan });
          return jsonResponse({
            client_secret: session.client_secret,
            sessionId: session.sessionId,
            plan: session.plan
          }, 200, corsHeaders);
        } catch (err) {
          console.error('[Stripe] Erro ao criar checkout session:', err.message);
          return jsonResponse({
            error: 'stripe_error',
            message: 'Não foi possível iniciar o checkout no momento.'
          }, 500, corsHeaders);
        }
      }

      // 2.3 Create Stripe Embedded Checkout Session for Deck Generation (R$ 0,99 for Pro, R$ 1,49 for Non-Pro)
      if ((path === '/api/create-extra-deck-session' || path === '/api/payment/extra-deck-session') && request.method === 'POST') {
        let user = null;
        let isPro = false;
        let customerId = null;
        try {
          user = await authenticateUser();
          let serviceAccount = null;
          let userDoc = null;
          try {
            serviceAccount = getServiceAccount(env);
            userDoc = await getUserDocument(serviceAccount, user.uid);
            customerId = userDoc?.subscription?.customerId || null;
          } catch (e) {}
          const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });
          isPro = entitlement.isPro;
        } catch (e) {
          // Authentication is optional for initial checkout session creation, but links user if logged in
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 64 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const returnUrl = sanitizeReturnUrl(body.returnUrl, request);
        try {
          const session = await createExtraGenerationPayment({ env, user, isPro, returnUrl, customerId });
          return jsonResponse({ url: session.url, client_secret: session.client_secret, sessionId: session.sessionId }, 200, corsHeaders);
        } catch (err) {
          console.error('[Stripe] Erro ao criar extra deck checkout session:', err.message);
          return jsonResponse({
            error: 'stripe_error',
            message: 'Não foi possível iniciar o pagamento avulso no momento.'
          }, 500, corsHeaders);
        }
      }

      // 3. User Pro Status & Quota
      if (path === '/api/user/status' && request.method === 'GET') {
        const user = await authenticateUser();
        let userDoc = null;
        let serviceAccount = null;

        try {
          serviceAccount = getServiceAccount(env);
          userDoc = await getUserDocument(serviceAccount, user.uid);
        } catch (docErr) {
          console.error('[Status] Falha ao ler documento do Firestore:', docErr.message);
          return jsonResponse({
            error: 'service_unavailable',
            message: 'Não foi possível validar o status da sua conta no momento. Tente novamente.'
          }, 503, corsHeaders);
        }

        const entitlement = await getEntitlement({
          env,
          serviceAccount,
          user,
          userDoc,
          ctx,
          refreshLive: true,
          allowStripeLookup: true,
          syncClaim: true
        });

        const resolvedDoc = entitlement.userDoc || userDoc;
        const isPro = entitlement.isPro;
        const isLifetime = entitlement.isLifetime;
        const monthlyIncluded = isLifetime ? 9999 : (isPro ? entitlement.monthlyIncluded : 0);

        const currentMonth = new Date().toISOString().slice(0, 7); // e.g. "2026-10"
        const lastReset = resolvedDoc?.quotaLastResetMonth || '';
        let monthlyUsed = resolvedDoc?.monthlyGenerationsUsed || 0;
        if (lastReset !== currentMonth) {
          monthlyUsed = 0;
        }
        const extraGenerations = resolvedDoc?.extraGenerations || 0;
        const remainingIncluded = isLifetime ? 9999 : Math.max(0, monthlyIncluded - monthlyUsed);
        const freeTrialRemaining = resolvedDoc?.freeAiDeckUsed ? 0 : 1;
        const totalRemaining = isPro
          ? (isLifetime ? 9999 : remainingIncluded + extraGenerations)
          : (extraGenerations + freeTrialRemaining);

        if (!isPro && serviceAccount && ((resolvedDoc?.deckSlots && resolvedDoc.deckSlots.length > 0) || resolvedDoc?.notebookSlot)) {
          // User is not Pro: ensure all saved cloud decks & slots are wiped from backend
          ctx?.waitUntil?.(clearUserCloudData(serviceAccount, user.uid));
        }

        return jsonResponse({
          uid: user.uid,
          email: user.email,
          isPro,
          isLifetimePro: isLifetime,
          proSource: entitlement.proSource,
          cambluClube: entitlement.cambluClube,
          freeAiDeckUsed: Boolean(resolvedDoc?.freeAiDeckUsed),
          monthlyGenerationsUsed: isPro ? monthlyUsed : 0,
          monthlyIncluded,
          extraGenerations,
          remainingGenerations: totalRemaining,
          subscription: entitlement.subscription || null
        }, 200, corsHeaders);
      }

      // 3.1 Cloud Sync: Get User Slots, Decks and Notebook (Exclusive to Pro)
      if (path === '/api/user/slots' && request.method === 'GET') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const rawUserDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc: rawUserDoc, ctx, syncClaim: true });
        const userDoc = rawUserDoc;

        if (!entitlement.isPro) {
          // If non-pro user has any data remaining in Firestore, wipe it!
          if (serviceAccount && ((userDoc?.deckSlots && userDoc.deckSlots.length > 0) || userDoc?.notebookSlot)) {
            await clearUserCloudData(serviceAccount, user.uid);
          }
          return jsonResponse({
            isPro: false,
            syncDisabled: true,
            deckSlots: [],
            notebookSlot: null,
            stats: DELETE_FIELD,
            settings: null,
            dailyStreak: null,
            activeMode: null,
            message: 'A sincronização em nuvem está desativada para usuários não-Pro.'
          }, 200, corsHeaders);
        }

        if (!userDoc) {
          return jsonResponse({ isPro: true, deckSlots: null, notebookSlot: null, stats: null, settings: null, dailyStreak: null, activeMode: null }, 200, corsHeaders);
        }

        const deckSlots = userDoc.deckSlots || [];
        // Populate full deckData for each slot, notebook, and separated user_stats in parallel (strictly enforcing ownerUid)
        const [, notebookDoc, userStatsDoc] = await Promise.all([
          Promise.all(
            deckSlots.map(async (slot) => {
              if (slot.deckId && !String(slot.deckId).startsWith('notebook_')) {
                const deckDoc = await getDocument(serviceAccount, 'decks', slot.deckId).catch(() => null);
                if (deckDoc && deckDoc.ownerUid === user.uid) {
                  slot.deckData = deckDoc.deckData;
                }
              }
            })
          ),
          getDocument(serviceAccount, 'decks', `notebook_${user.uid}`).catch(() => null),
          getDocument(serviceAccount, 'user_stats', user.uid).catch(() => null)
        ]);

        const notebookData = (notebookDoc && notebookDoc.ownerUid === user.uid) ? notebookDoc.deckData : null;
        const resolvedStats = (userStatsDoc && userStatsDoc.ownerUid === user.uid) ? userStatsDoc.stats : null;

        return jsonResponse({
          isPro: true,
          deckSlots,
          notebookSlot: {
            title: userDoc.notebookSlot?.title || 'Caderno',
            cardCount: userDoc.notebookSlot?.cardCount || 0,
            deckData: notebookData,
            updatedAt: userDoc.notebookSlot?.updatedAt || 0,
            deletedAt: userDoc.notebookSlot?.deletedAt || null
          },
          stats: resolvedStats,
          settings: userDoc.settings || null,
          dailyStreak: userDoc.dailyStreak || null,
          activeMode: userDoc.activeMode || null,
          lastSyncedAt: userDoc.lastSyncedAt || 0
        }, 200, corsHeaders);
      }

      // 3.2 Cloud Sync: Save User Slots, Decks and Notebook (Exclusive to Pro)
      if (path === '/api/user/slots' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);

        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          if (serviceAccount) {
            await clearUserCloudData(serviceAccount, user.uid);
          }
          return jsonResponse({
            error: 'A sincronização em nuvem é exclusiva para assinantes Pro.',
            syncDisabled: true
          }, 403, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 25 * 1024 * 1024);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const {
          slots = [],
          notebookData = null,
          stats = {},
          settings = {},
          dailyStreak = null,
          activeMode = null,
          clientSyncId = null
        } = body;

        if (!Array.isArray(slots) || slots.length > 30) {
          return jsonResponse({ error: 'invalid_payload', message: 'Estrutura de slots inválida ou excede o limite.' }, 400, corsHeaders);
        }

        const now = Date.now();
        const deckOps = [];
        const syncErrors = [];

        // 1. Clean up any previously saved deck documents that were removed or cleared (verify ownership first)
        const prevSlots = userDoc?.deckSlots || [];
        const activeDeckIds = new Set(slots.filter(s => s && s.deckId && s.deckData).map(s => s.deckId));
        for (const prev of prevSlots) {
          if (prev?.deckId && !activeDeckIds.has(prev.deckId) && !String(prev.deckId).startsWith('notebook_')) {
            deckOps.push(
              getDocument(serviceAccount, 'decks', prev.deckId)
                .then(existingPrev => {
                  if (existingPrev && existingPrev.ownerUid === user.uid) {
                    return deleteDeckDocument(serviceAccount, prev.deckId);
                  }
                })
                .catch(err => console.warn(`Erro ao remover deck antigo ${prev.deckId}:`, err))
            );
          }
        }

        // 2. Save full deck documents FIRST so they are ready before user doc snapshot triggers
        for (const slot of slots) {
          if (slot && slot.deckId && slot.deckData) {
            const safeSlotDeckId = String(slot.deckId).trim();
            if (!safeSlotDeckId || safeSlotDeckId.includes('/') || safeSlotDeckId.includes('..') || safeSlotDeckId.startsWith('notebook_')) {
              continue;
            }
            const isExam = Boolean(slot.isExam || slot.mode === 'exam' || (slot.deckData && slot.deckData.decks));
            deckOps.push(
              getDocument(serviceAccount, 'decks', safeSlotDeckId)
                .then(existingDeck => {
                  if (existingDeck && existingDeck.ownerUid && existingDeck.ownerUid !== user.uid) {
                    console.warn(`[Security] Bloqueada sobrescrita cross-account do deck ${safeSlotDeckId} por ${user.uid}`);
                    return;
                  }
                  return setDocument(serviceAccount, 'decks', safeSlotDeckId, {
                    ownerUid: user.uid,
                    title: slot.title,
                    cardCount: slot.cardCount,
                    isFixed: Boolean(slot.isFixed),
                    isExam,
                    mode: isExam ? 'exam' : 'normal',
                    deckData: slot.deckData,
                    updatedAt: slot.updatedAt || now
                  });
                })
                .catch(err => {
                  console.warn(`Erro ao salvar deck ${safeSlotDeckId}:`, err);
                  syncErrors.push(err);
                })
            );
          }
        }

        // 3. Save or delete notebook deck document
        let notebookSaveFailed = false;
        if (notebookData?.deckData) {
          deckOps.push(
            setDocument(serviceAccount, 'decks', `notebook_${user.uid}`, {
              ownerUid: user.uid,
              title: 'Caderno',
              cardCount: notebookData.cardCount || 0,
              deckData: notebookData.deckData,
              updatedAt: notebookData.updatedAt || now
            }).catch(err => {
              console.warn('Erro ao salvar notebook:', err);
              notebookSaveFailed = true;
              syncErrors.push(err);
            })
          );
        } else {
          deckOps.push(deleteDeckDocument(serviceAccount, `notebook_${user.uid}`).catch(() => {}));
        }

        // 3b. Save separated user_stats/{uid} document (keeps users/{uid} well below 1 MiB)
        deckOps.push(
          setDocument(serviceAccount, 'user_stats', user.uid, {
            ownerUid: user.uid,
            stats: stats || {},
            updatedAt: now,
            lastClientSyncId: clientSyncId || null
          }).catch(err => {
            console.warn('Erro ao salvar user_stats:', err);
            syncErrors.push(err);
          })
        );

        await Promise.all(deckOps);

        const notebookUpdatedAt = notebookSaveFailed
          ? (userDoc?.notebookSlot?.updatedAt || 0)
          : (notebookData?.updatedAt || now);

        // 4. Prepare lightweight metadata for user doc, preserving deletion timestamps & share info
        const deckSlotsMeta = slots.map(s => {
          const isExam = Boolean(s.isExam || s.mode === 'exam' || (s.deckData && s.deckData.decks));
          return {
            slotIndex: s.slotIndex,
            deckId: s.deckData ? (s.deckId || null) : null,
            shareSlug: s.shareSlug || null,
            isShareOwner: Boolean(s.isShareOwner),
            isSharedImport: Boolean(s.isSharedImport),
            title: s.title,
            cardCount: s.deckData ? (s.cardCount || 0) : 0,
            isFixed: Boolean(s.isFixed),
            isCurrent: Boolean(s.isCurrent),
            isExam,
            mode: isExam ? 'exam' : 'normal',
            updatedAt: s.updatedAt || now,
            deletedAt: s.deckData ? null : (s.deletedAt || now)
          };
        });

        // 5. Update user document LAST (clearing legacy stats field on users/{uid} to keep it tiny)
        try {
          await updateUserDocument(serviceAccount, user.uid, {
            deckSlots: deckSlotsMeta,
            notebookSlot: {
              cardCount: notebookData?.deckData ? (notebookData.cardCount || 0) : 0,
              title: notebookData?.title || 'Caderno',
              updatedAt: notebookUpdatedAt,
              deletedAt: notebookData?.deckData ? null : (notebookData?.deletedAt || now)
            },
            stats: DELETE_FIELD,
            settings: settings || {},
            dailyStreak: dailyStreak || null,
            activeMode: activeMode || null,
            lastSyncedAt: now,
            lastClientSyncId: clientSyncId || null
          });
        } catch (err) {
          console.warn('Erro ao atualizar user doc:', err);
          syncErrors.push(err);
        }

        if (syncErrors.length > 0) {
          const isTooLarge = syncErrors.some(e => /exceeds the maximum allowed size|RESOURCE_EXHAUSTED|INVALID_ARGUMENT/i.test(String(e?.message || '')));
          return jsonResponse({
            error: isTooLarge ? 'payload_too_large' : 'sync_failed',
            message: isTooLarge
              ? 'Um dos baralhos ou estatísticas excedeu o limite máximo de armazenamento em nuvem.'
              : 'Falha ao salvar todos os dados na nuvem. Tente novamente.'
          }, isTooLarge ? 413 : 500, corsHeaders);
        }

        return jsonResponse({ success: true, syncedAt: now }, 200, corsHeaders);
      }

      // 3.3 User Stats API Key Management (Exclusive to Pro)
      if (path === '/api/user/api-key' && request.method === 'GET') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'pro_required',
            message: 'A API de estatísticas é exclusiva para assinantes Pro.'
          }, 403, corsHeaders);
        }

        return jsonResponse({
          apiKey: userDoc?.apiKey || null,
          createdAt: userDoc?.apiKeyCreatedAt || null,
          isPro: true
        }, 200, corsHeaders);
      }

      if (path === '/api/user/api-key' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'pro_required',
            message: 'A API de estatísticas é exclusiva para assinantes Pro.'
          }, 403, corsHeaders);
        }

        // Generate 32-hex cryptographically random string with prefix fc_live_
        const randomBytes = new Uint8Array(16);
        crypto.getRandomValues(randomBytes);
        const keySuffix = Array.from(randomBytes).map(b => b.toString(16).padStart(2, '0')).join('');
        const newApiKey = `fc_live_${keySuffix}`;
        const newKeyHash = await sha256Hex(newApiKey);
        const now = new Date().toISOString();

        // Revoke previous key docs BEFORE issuing the new key so old keys cannot linger
        const oldKeyDocs = new Set();
        if (userDoc?.apiKeyHash) oldKeyDocs.add(userDoc.apiKeyHash);
        if (userDoc?.apiKey && userDoc.apiKey !== newApiKey) {
          oldKeyDocs.add(userDoc.apiKey);
          oldKeyDocs.add(await sha256Hex(userDoc.apiKey));
        }
        await Promise.all(
          Array.from(oldKeyDocs).map(docId => deleteDocument(serviceAccount, 'api_keys', docId).catch(() => {}))
        );

        // Persist active key hash on user doc FIRST, then create indexed api_keys/{sha256} reference doc
        await updateUserDocument(serviceAccount, user.uid, {
          apiKey: newApiKey,
          apiKeyHash: newKeyHash,
          apiKeyCreatedAt: now
        });

        await setDocument(serviceAccount, 'api_keys', newKeyHash, {
          uid: user.uid,
          keyHash: newKeyHash,
          createdAt: now,
          lastUsedAt: null
        });

        return jsonResponse({
          apiKey: newApiKey,
          createdAt: now,
          isPro: true
        }, 200, corsHeaders);
      }

      if (path === '/api/user/api-key' && request.method === 'DELETE') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'pro_required',
            message: 'A API de estatísticas é exclusiva para assinantes Pro.'
          }, 403, corsHeaders);
        }

        const keyDocIds = new Set();
        if (userDoc?.apiKeyHash) keyDocIds.add(userDoc.apiKeyHash);
        if (userDoc?.apiKey) {
          keyDocIds.add(userDoc.apiKey);
          keyDocIds.add(await sha256Hex(userDoc.apiKey));
        }
        if (keyDocIds.size > 0 || userDoc?.apiKey || userDoc?.apiKeyHash) {
          await Promise.all(
            Array.from(keyDocIds).map(docId => deleteDocument(serviceAccount, 'api_keys', docId).catch(() => {}))
          );
          await updateUserDocument(serviceAccount, user.uid, {
            apiKey: null,
            apiKeyHash: null,
            apiKeyCreatedAt: null
          });
        }

        return jsonResponse({ success: true, message: 'Chave de API revogada com sucesso.' }, 200, corsHeaders);
      }

      // 3.4 External Public Stats API Endpoint (Exclusive to Pro with API Key)
      if ((path === '/api/v1/stats' || path === '/api/stats') && request.method === 'GET') {
        // Extract API key from headers or query parameters
        let apiKey = request.headers.get('X-API-Key') || request.headers.get('x-api-key') || '';
        if (!apiKey) {
          const authHeader = request.headers.get('Authorization') || '';
          if (authHeader.startsWith('Bearer ')) {
            apiKey = authHeader.substring(7);
          }
        }
        if (!apiKey) {
          apiKey = url.searchParams.get('api_key') || url.searchParams.get('key') || '';
        }

        apiKey = (apiKey || '').trim().replace(/^["']|["']$/g, '');

        if (!apiKey) {
          return jsonResponse({
            error: 'unauthorized',
            message: 'Chave de API ausente. Forneça o cabeçalho Authorization: Bearer <chave>, X-API-Key: <chave> ou o parâmetro ?api_key=<chave>.'
          }, 401, publicCorsHeaders);
        }

        if (!/^fc_live_[0-9a-f]{32}$/i.test(apiKey)) {
          return jsonResponse({
            error: 'invalid_api_key',
            message: 'Formato de chave de API inválido.'
          }, 401, publicCorsHeaders);
        }

        const serviceAccount = getServiceAccount(env);
        const keyHash = await sha256Hex(apiKey);
        let keyDoc = await getDocument(serviceAccount, 'api_keys', keyHash).catch(() => null);
        if (!keyDoc) {
          keyDoc = await getDocument(serviceAccount, 'api_keys', apiKey).catch(() => null);
        }
        let userDoc = null;
        let userId = null;

        if (keyDoc && keyDoc.uid) {
          userId = keyDoc.uid;
          userDoc = await getUserDocument(serviceAccount, userId).catch(() => null);
        }

        // Read-only fallback when api_keys doc is absent (never self-heal/resurrect old api_keys docs)
        if (!userDoc) {
          const userFromQuery = await findUserByApiKey(serviceAccount, apiKey).catch(() => null);
          if (userFromQuery && userFromQuery.uid) {
            userId = userFromQuery.uid;
            userDoc = userFromQuery;
          }
        }

        const hashMatches = Boolean(userDoc && userId && typeof userDoc.apiKeyHash === 'string' && await constantTimeEqualStrings(userDoc.apiKeyHash, keyHash));
        const legacyKeyMatches = Boolean(userDoc && userId && !userDoc.apiKeyHash && typeof userDoc.apiKey === 'string' && await constantTimeEqualStrings(userDoc.apiKey, apiKey));
        const matchesActiveKey = hashMatches || legacyKeyMatches;

        if (!matchesActiveKey) {
          return jsonResponse({
            error: 'invalid_api_key',
            message: 'Chave de API inválida ou revogada.'
          }, 401, publicCorsHeaders);
        }

        // Verify that the user is currently PRO (Lifetime, Stripe, or Clube CAMBLU tierCode >= 2)
        // Always resolve the verified Google email from Firebase Auth (never trust client-writable userDoc.email)
        const authUser = await getFirebaseUserByUid(serviceAccount, userId).catch(() => null);
        const authoritativeEmail = (authUser && authUser.emailVerified && authUser.hasGoogleProvider)
          ? authUser.email
          : '';
        const entitlement = await getEntitlement({
          env,
          serviceAccount,
          user: {
            uid: userId,
            email: authoritativeEmail,
            emailVerified: Boolean(authUser?.emailVerified && authUser?.hasGoogleProvider),
            signInProvider: authUser?.hasGoogleProvider ? 'google.com' : 'unknown'
          },
          userDoc,
          ctx
        });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'pro_required',
            message: 'A API de estatísticas é exclusiva para assinantes Pro.'
          }, 403, publicCorsHeaders);
        }

        // Asynchronously update lastUsedAt on user document
        ctx.waitUntil(
          updateUserDocument(serviceAccount, userId, {
            'apiKeyLastUsedAt': new Date().toISOString()
          }).catch(() => {})
        );

        // Resolve client timezone offset in minutes (getTimezoneOffset convention: UTC - local; e.g. BRT = 180)
        const tzParam = url.searchParams.get('tz_offset');
        const parsedTzParam = tzParam !== null ? Number(tzParam) : NaN;
        const storedTzOffset = Number(userDoc?.settings?.timezoneOffsetMinutes);
        const tzOffsetMinutes = (Number.isFinite(parsedTzParam) && parsedTzParam >= -840 && parsedTzParam <= 840)
          ? Math.trunc(parsedTzParam)
          : ((Number.isFinite(storedTzOffset) && storedTzOffset >= -840 && storedTzOffset <= 840) ? Math.trunc(storedTzOffset) : 0);

        const formatDateInTz = (ms) => new Date(ms - tzOffsetMinutes * 60000).toISOString().slice(0, 10);

        // Determine target date (YYYY-MM-DD), defaulting to current date in user's timezone
        let targetDate = url.searchParams.get('date');
        if (!targetDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
          targetDate = formatDateInTz(Date.now());
        }

        const streakDays = Number(userDoc.dailyStreak?.streak) || 0;
        const streakHistoryCount = Number(userDoc.dailyStreak?.history?.[targetDate]) || 0;

        const userStatsDoc = await getDocument(serviceAccount, 'user_stats', userId).catch(() => null);

        // Collect & deduplicate study sessions across user_stats and legacy userDoc.stats covering ALL modes (normal, notebook, exam)
        const sessionMap = new Map();
        const addSession = (sess) => {
          if (!sess || typeof sess !== 'object') return;
          const key = sess.id || ((sess.startTime || sess.lastActiveTime || sess.endTime)
            ? `sess_${sess.startTime || sess.lastActiveTime || sess.endTime}_${sess.mode || 'normal'}`
            : null);
          if (!key) return;
          const prev = sessionMap.get(key);
          if (!prev || (Number(sess.cardsAnswered) || 0) > (Number(prev.cardsAnswered) || 0) || (Number(sess.lastActiveTime) || 0) > (Number(prev.lastActiveTime) || 0)) {
            sessionMap.set(key, sess);
          }
        };
        for (const src of [userDoc?.stats, userStatsDoc?.stats]) {
          if (!src || typeof src !== 'object') continue;
          if (Array.isArray(src.history)) src.history.forEach(addSession);
          if (src.currentSession && typeof src.currentSession === 'object') addSession(src.currentSession);
        }

        const dayBuckets = new Map();
        const getOrCreateBucket = (dStr) => {
          let b = dayBuckets.get(dStr);
          if (!b) {
            b = {
              cards: 0,
              correct: 0,
              duration: 0,
              sessionsCount: 0,
              byMode: { normal: 0, notebook: 0, exam: 0 }
            };
            dayBuckets.set(dStr, b);
          }
          return b;
        };

        for (const sess of sessionMap.values()) {
          const sessTime = sess.lastActiveTime || sess.endTime || sess.startTime;
          if (!sessTime) continue;
          const ms = typeof sessTime === 'number' ? sessTime : Date.parse(sessTime);
          if (!Number.isFinite(ms)) continue;
          const sessDateStr = formatDateInTz(ms);
          const cards = Number(sess.cardsAnswered) || 0;
          const correct = Number(sess.correctCount) || 0;
          const dur = Number(sess.durationSeconds || sess.activeDurationSeconds) || 0;
          const modeKey = sess.mode === 'notebook' ? 'notebook' : (sess.mode === 'exam' ? 'exam' : 'normal');

          const bucket = getOrCreateBucket(sessDateStr);
          bucket.cards += cards;
          bucket.correct += correct;
          bucket.duration += dur;
          bucket.sessionsCount += 1;
          bucket.byMode[modeKey] += cards;
        }

        const targetBucket = dayBuckets.get(targetDate) || {
          cards: 0,
          correct: 0,
          duration: 0,
          sessionsCount: 0,
          byMode: { normal: 0, notebook: 0, exam: 0 }
        };
        const sessionCardsSum = targetBucket.cards;
        const sessionCorrectSum = targetBucket.correct;
        const sessionDurationSum = targetBucket.duration;
        const cardsReviewed = Math.max(sessionCardsSum, streakHistoryCount);

        const statsSource = userStatsDoc?.stats || userDoc?.stats || {};
        let retentionRate = 0.0;
        if (sessionCardsSum > 0) {
          retentionRate = Math.round((sessionCorrectSum / sessionCardsSum) * 100) / 100;
        } else if (cardsReviewed > 0 && statsSource?.allTime?.totalCardsAnswered > 0) {
          const allTimeCorrect = Number(statsSource.allTime.totalCorrect) || 0;
          const allTimeTotal = Number(statsSource.allTime.totalCardsAnswered) || 0;
          retentionRate = allTimeTotal > 0 ? Math.round((allTimeCorrect / allTimeTotal) * 100) / 100 : 0.0;
        }

        const timeSpentSeconds = sessionDurationSum;

        // Calculate past 14 days metrics (chronological from targetDate - 13 days to targetDate) summing all modes
        const past14DaysCards = [];
        const past14DaysTime = [];
        const [tY, tM, tD] = targetDate.split('-').map(Number);

        for (let i = 13; i >= 0; i--) {
          const dt = new Date(Date.UTC(tY, tM - 1, tD));
          dt.setUTCDate(dt.getUTCDate() - i);
          const dayStr = dt.toISOString().slice(0, 10);

          const b = dayBuckets.get(dayStr);
          const daySessionCards = b ? b.cards : 0;
          const daySessionTime = b ? b.duration : 0;
          const streakDayCount = Number(userDoc.dailyStreak?.history?.[dayStr]) || 0;
          const dayCards = Math.max(daySessionCards, streakDayCount);

          past14DaysCards.push(dayCards);
          past14DaysTime.push(daySessionTime);
        }

        console.log('[API Stats] Cards studied summary (all modes):', {
          userId,
          date: targetDate,
          tzOffsetMinutes,
          cards_reviewed: cardsReviewed,
          session_cards_sum: sessionCardsSum,
          streak_history_count: streakHistoryCount,
          by_mode: targetBucket.byMode,
          sessions_count: targetBucket.sessionsCount
        });

        // If sample query parameter is explicitly requested, inject sample fallback values
        const isSampleRequested = url.searchParams.get('sample') === 'true';

        let past14CardsStr = past14DaysCards.join(';');
        let past14TimeStr = past14DaysTime.join(';');
        if (isSampleRequested && past14DaysCards.every(c => c === 0)) {
          past14CardsStr = '12;109;82;0;98;45;120;30;0;50;110;85;140;142';
          past14TimeStr = '180;1250;950;0;1100;540;1400;360;0;600;1300;980;1600;1840';
        }

        const statsPayload = {
          date: targetDate,
          cards_reviewed: isSampleRequested ? (cardsReviewed || 142) : cardsReviewed,
          cards_reviewed_by_mode: targetBucket.byMode,
          retention_rate: isSampleRequested ? (retentionRate || 0.88) : retentionRate,
          time_spent_seconds: isSampleRequested ? (timeSpentSeconds || 1840) : timeSpentSeconds,
          streak_days: isSampleRequested ? (streakDays || 18) : streakDays,
          past_14_days_time: past14TimeStr,
          past_14_days_cards: past14CardsStr
        };

        return jsonResponse(statsPayload, 200, publicCorsHeaders);
      }

      // 3.5 User Daily Goal Webhook Management (Exclusive to Pro)
      if (path === '/api/user/webhook' && request.method === 'GET') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({ error: 'pro_required', message: 'Webhooks são exclusivos para assinantes Pro.' }, 403, corsHeaders);
        }

        return jsonResponse({
          webhookUrl: userDoc?.dailyGoalWebhookUrl || null,
          lastTriggeredAt: userDoc?.dailyGoalWebhookLastTriggeredAt || null,
          isPro: true
        }, 200, corsHeaders);
      }

      if (path === '/api/user/webhook' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({ error: 'pro_required', message: 'Webhooks são exclusivos para assinantes Pro.' }, 403, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 32 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        let webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';
        if (webhookUrl) {
          const check = validateWebhookUrl(webhookUrl);
          if (!check.valid) {
            return jsonResponse({ error: 'invalid_url', message: check.reason }, 400, corsHeaders);
          }
          webhookUrl = check.url;
        }

        await updateUserDocument(serviceAccount, user.uid, {
          dailyGoalWebhookUrl: webhookUrl || null
        });

        return jsonResponse({ success: true, webhookUrl: webhookUrl || null }, 200, corsHeaders);
      }

      if (path === '/api/user/webhook/test' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({ error: 'pro_required', message: 'Webhooks são exclusivos para assinantes Pro.' }, 403, corsHeaders);
        }

        const nowMs = Date.now();
        const lastTestAt = webhookTestRateLimit.get(user.uid) || 0;
        if (nowMs - lastTestAt < WEBHOOK_TEST_COOLDOWN_MS) {
          return jsonResponse({
            error: 'rate_limited',
            message: 'Aguarde alguns segundos antes de enviar outro webhook de teste.'
          }, 429, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 32 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const targetUrl = (typeof body.webhookUrl === 'string' && body.webhookUrl.trim())
          ? body.webhookUrl.trim()
          : (userDoc?.dailyGoalWebhookUrl || '').trim();

        if (!targetUrl) {
          return jsonResponse({ error: 'missing_url', message: 'Nenhuma URL de webhook configurada para teste.' }, 400, corsHeaders);
        }

        const check = validateWebhookUrl(targetUrl);
        if (!check.valid) {
          return jsonResponse({ error: 'invalid_url', message: check.reason }, 400, corsHeaders);
        }

        if (webhookTestRateLimit.size > 1000) webhookTestRateLimit.clear();
        webhookTestRateLimit.set(user.uid, nowMs);

        const testPayload = {
          event: 'daily_goal_reached',
          is_test: true,
          date: new Date().toISOString().slice(0, 10),
          cards_reviewed: 25,
          daily_goal: 25,
          streak_days: Number(userDoc?.dailyStreak?.streak) || 1,
          timestamp: new Date().toISOString()
        };

        try {
          const hookRes = await fetch(check.url, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'SpaiqFlashcards-Webhook/1.0',
              'X-Spaiq-Event': 'daily_goal_reached'
            },
            body: JSON.stringify(testPayload),
            signal: AbortSignal.timeout(8000)
          });

          return jsonResponse({
            success: true,
            status: hookRes.status,
            statusText: hookRes.statusText,
            delivered: hookRes.ok
          }, 200, corsHeaders);
        } catch (err) {
          console.warn('[Webhook Test] Falha ao conectar:', redactUrl(check.url), err.message);
          return jsonResponse({
            error: 'dispatch_failed',
            message: 'Falha ao conectar na URL de webhook configurada.'
          }, 502, corsHeaders);
        }
      }

      if (path === '/api/user/webhook/trigger' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userMeta = await getUserDocumentWithMeta(serviceAccount, user.uid);
        const userDoc = userMeta?.data || null;
        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({ error: 'pro_required' }, 403, corsHeaders);
        }

        const webhookUrl = userDoc?.dailyGoalWebhookUrl;
        if (!webhookUrl) {
          return jsonResponse({ success: true, dispatched: false, reason: 'no_webhook_configured' }, 200, corsHeaders);
        }

        const check = validateWebhookUrl(webhookUrl);
        if (!check.valid) {
          return jsonResponse({ success: false, dispatched: false, reason: 'invalid_webhook_url' }, 400, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 32 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const serverTodayStr = new Date().toISOString().slice(0, 10);
        const todayStr = isDateWithinServerWindow(body.date, 1)
          ? body.date
          : serverTodayStr;

        if (userDoc?.dailyGoalWebhookLastTriggeredDate === todayStr) {
          return jsonResponse({ success: true, dispatched: false, reason: 'already_triggered_today' }, 200, corsHeaders);
        }

        const streakTodayCount = Number(userDoc?.dailyStreak?.history?.[todayStr]) || 0;
        const cardsReviewed = Math.max(Number(body.cardsReviewed) || 0, streakTodayCount);
        const dailyGoal = Number(body.dailyGoal) || Number(userDoc?.settings?.dailyGoal) || 0;
        const streakDays = Number(userDoc?.dailyStreak?.streak) || 0;

        if (dailyGoal > 0 && cardsReviewed < dailyGoal) {
          return jsonResponse({ success: true, dispatched: false, reason: 'daily_goal_not_met' }, 200, corsHeaders);
        }

        // Claim 1/day idempotency with OCC before outbound dispatch
        try {
          await updateUserDocument(serviceAccount, user.uid, {
            dailyGoalWebhookLastTriggeredAt: new Date().toISOString(),
            dailyGoalWebhookLastTriggeredDate: todayStr
          }, userMeta?.updateTime ? { updateTime: userMeta.updateTime } : {});
        } catch (occErr) {
          if (occErr?.code === 'CONFLICT') {
            return jsonResponse({ success: true, dispatched: false, reason: 'already_triggered_today' }, 200, corsHeaders);
          }
          throw occErr;
        }

        const payload = {
          event: 'daily_goal_reached',
          date: todayStr,
          cards_reviewed: cardsReviewed,
          daily_goal: dailyGoal,
          streak_days: streakDays,
          timestamp: new Date().toISOString()
        };

        ctx?.waitUntil?.(
          fetch(check.url, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'SpaiqFlashcards-Webhook/1.0',
              'X-Spaiq-Event': 'daily_goal_reached'
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(8000)
          }).catch(err => console.warn('[Webhook] Falha ao disparar webhook para:', redactUrl(check.url), err.message))
        );

        return jsonResponse({ success: true, dispatched: true }, 200, corsHeaders);
      }

      // 4. Verify Payment Status & Activate Pro immediately
      if (path === '/api/payment/verify' && request.method === 'POST') {
        let user = null;
        try {
          user = await authenticateUser();
        } catch (e) {
          // Unauthenticated user payment verification (only permitted for anonymous one-time extra_deck purchases)
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 64 * 1024, { allowEmpty: true });
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const sessionId = (typeof body.session_id === 'string' && body.session_id) || url.searchParams.get('session_id');
        const serviceAccount = getServiceAccount(env);

        if (user && user.emailVerified === true && (!user.signInProvider || user.signInProvider === 'google.com')) {
          const lifetimeEmails = await getLifetimeProEmails(serviceAccount);
          const normalizedEmail = (user.email || '').toLowerCase().trim();
          const isLifetime = Boolean(normalizedEmail && lifetimeEmails.includes(normalizedEmail));
          if (isLifetime) {
            await Promise.all([
              setFirebaseUserProClaim(serviceAccount, user.uid, true).catch(() => {}),
              updateUserDocument(serviceAccount, user.uid, {
                email: normalizedEmail,
                subscription: {
                  status: 'active',
                  plan: 'pro_lifetime',
                  provider: 'whitelist',
                  updatedAt: new Date().toISOString()
                }
              }).catch(() => {})
            ]);
            return jsonResponse({ isPro: true, status: 'active', plan: 'pro_lifetime', proSource: 'whitelist' }, 200, corsHeaders);
          }
        }

        // Check Stripe subscription / session if applicable
        if (env.STRIPE_SECRET_KEY) {
          try {
            const stripe = getStripeClient(env);

            // 1. If session_id (cs_...) is provided
            if (sessionId && typeof sessionId === 'string' && /^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
              const session = await stripe.checkout.sessions.retrieve(sessionId);
              const isSessionPaid = Boolean(
                session &&
                session.status === 'complete' &&
                (session.payment_status === 'paid' || session.payment_status === 'no_payment_required')
              );

              if (isSessionPaid) {
                const sessionUid = session.client_reference_id || session.metadata?.uid || null;
                const sessionEmail = (session.customer_details?.email || session.customer_email || '').toLowerCase().trim();
                const userEmail = (user?.email || '').toLowerCase().trim();

                // Subscriptions and UID-bound sessions strictly require matching authenticated user
                if (sessionUid && !user) {
                  return jsonResponse({ error: 'unauthorized', message: 'Faça login na conta correta para validar este pagamento.' }, 401, corsHeaders);
                }
                if (user && sessionUid && sessionUid !== user.uid) {
                  return jsonResponse({ error: 'forbidden', message: 'Esta sessão de pagamento pertence a outra conta.' }, 403, corsHeaders);
                }
                if (user && !sessionUid && sessionEmail && userEmail && sessionEmail !== userEmail) {
                  return jsonResponse({ error: 'forbidden', message: 'O e-mail da sessão de pagamento não corresponde à conta autenticada.' }, 403, corsHeaders);
                }

                if (isPro18mSession(session)) {
                  if (!user) {
                    return jsonResponse({ error: 'unauthorized', message: 'Faça login para ativar seu pacote Pro de 18 meses.' }, 401, corsHeaders);
                  }
                  const activation = await claimAndActivate18MonthPro({ serviceAccount, uid: user.uid, session });
                  return jsonResponse({
                    isPro: true,
                    status: 'active',
                    plan: PRO_PLAN_18_MONTHS,
                    billingType: 'one_time',
                    validUntil: activation.subscription?.validUntil || null,
                    activeUntil: activation.subscription?.currentPeriodEnd || null
                  }, 200, corsHeaders);
                } else if (session.mode === 'payment' || session.metadata?.type === 'extra_deck') {
                  if (user) {
                    const grant = await claimAndGrantExtraGeneration({
                      serviceAccount,
                      uid: user.uid,
                      sessionId: session.id
                    });
                    const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc: grant.userDoc, ctx, syncClaim: true });
                    return jsonResponse({
                      isPro: entitlement.isPro,
                      extraGenerations: grant.extraGenerations,
                      alreadyClaimed: !grant.grantedNow,
                      type: 'extra_deck'
                    }, 200, corsHeaders);
                  } else {
                    // Anonymous one-time purchase: atomically claim once in Firestore so cs_* cannot be replayed
                    const claim = await createDocumentOnce(serviceAccount, 'processed_stripe_sessions', session.id, {
                      uid: 'anonymous',
                      type: 'extra_deck',
                      claimedAt: new Date().toISOString()
                    });
                    if (!claim.created) {
                      return jsonResponse({
                        isPro: false,
                        extraGenerations: 0,
                        alreadyClaimed: true,
                        type: 'extra_deck',
                        sessionId: session.id,
                        paid: false
                      }, 200, corsHeaders);
                    }
                    return jsonResponse({ isPro: false, extraGenerations: 1, type: 'extra_deck', sessionId: session.id, paid: true }, 200, corsHeaders);
                  }
                } else if (session.mode === 'subscription' || session.subscription) {
                  if (!user) {
                    return jsonResponse({ error: 'unauthorized', message: 'Faça login para ativar sua assinatura Pro.' }, 401, corsHeaders);
                  }
                  await Promise.all([
                    setFirebaseUserProClaim(serviceAccount, user.uid, true).catch(() => {}),
                    updateUserDocument(serviceAccount, user.uid, {
                      subscription: {
                        status: 'active',
                        plan: 'pro_monthly',
                        provider: 'stripe',
                        subscriptionId: session.subscription || '',
                        customerId: session.customer || '',
                        updatedAt: new Date().toISOString()
                      }
                    }).catch(() => {})
                  ]);
                  return jsonResponse({ isPro: true, status: 'active', plan: 'pro_monthly' }, 200, corsHeaders);
                }
              }
            }

            // 2. Direct customer check by email in Stripe
            if (user && user.email && user.emailVerified === true) {
              const stripeStatus = await checkCustomerProStatusInStripe({ env, email: user.email });
              if (stripeStatus.isPro) {
                await Promise.all([
                  setFirebaseUserProClaim(serviceAccount, user.uid, true).catch(() => {}),
                  updateUserDocument(serviceAccount, user.uid, {
                    subscription: {
                      status: 'active',
                      plan: 'pro_monthly',
                      provider: 'stripe',
                      subscriptionId: stripeStatus.subscriptionId,
                      customerId: stripeStatus.customerId,
                      updatedAt: new Date().toISOString()
                    }
                  }).catch(() => {})
                ]);
                return jsonResponse({ isPro: true, status: 'active', plan: 'pro_monthly' }, 200, corsHeaders);
              }
            }
          } catch (stripeErr) {
            console.warn('[Verify] Erro ao checar Stripe:', stripeErr.message);
          }
        }

        if (user) {
          const userDoc = await getUserDocument(serviceAccount, user.uid).catch(() => null);
          const entitlement = await getEntitlement({
            env,
            serviceAccount,
            user,
            userDoc,
            ctx,
            refreshLive: true,
            syncClaim: true
          });
          if (entitlement.isPro) {
            return jsonResponse({
              isPro: true,
              status: 'active',
              plan: entitlement.subscription?.plan || 'pro_monthly',
              proSource: entitlement.proSource,
              cambluClube: entitlement.cambluClube
            }, 200, corsHeaders);
          }
        }

        return jsonResponse({
          isPro: false,
          status: 'pending',
          message: 'Pagamento ainda não confirmado pelo banco. Se realizou o pagamento há poucos segundos, aguarde um instante e verifique novamente.'
        }, 200, corsHeaders);
      }

      // 5. Cancel Subscription and Delete User Account & All Data
      if (path === '/api/user/delete-account' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);

        // 1. Cancel Subscription & delete Stripe customer if exists
        const subId = userDoc?.subscription?.subscriptionId;
        const customerId = userDoc?.subscription?.customerId;
        if (env.STRIPE_SECRET_KEY) {
          if (subId && (userDoc?.subscription?.provider === 'stripe' || String(subId).startsWith('sub_'))) {
            try {
              await cancelSubscription({ env, subscriptionId: subId, immediate: true });
            } catch (stripeErr) {
              if (!/No such subscription/i.test(String(stripeErr?.message || ''))) {
                throw new Error(`Falha ao cancelar assinatura no Stripe: ${stripeErr.message}`);
              }
            }
          }
          if (customerId && String(customerId).startsWith('cus_')) {
            try {
              await deleteStripeCustomer({ env, customerId });
            } catch (custErr) {
              if (!/No such customer/i.test(String(custErr?.message || ''))) {
                console.warn('[DeleteAccount] Falha ao remover cliente Stripe:', custErr.message);
              }
            }
          }
        }

        // 2. Delete Firestore data (fails loudly if cleanup fails so Auth account isn't orphaned from data)
        await deleteUserDocument(serviceAccount, user.uid);

        // 3. Delete Firebase Auth user
        await deleteFirebaseUser(serviceAccount, user.uid);

        return jsonResponse({
          success: true,
          message: 'Assinatura cancelada e conta excluída permanentemente com sucesso.'
        }, 200, corsHeaders);
      }

      // 5.1 Get Subscription Details from Stripe or Clube CAMBLU (for manage modal)
      if (path === '/api/subscription/details' && request.method === 'GET') {
        const user = await authenticateUser();
        let userDoc = null;
        let serviceAccount = null;
        try {
          serviceAccount = getServiceAccount(env);
          userDoc = await getUserDocument(serviceAccount, user.uid);
        } catch (e) {
          console.error('[Subscription] Erro ao buscar Firestore:', e.message);
          return jsonResponse({ error: 'service_unavailable', message: 'Erro ao consultar detalhes da assinatura.' }, 503, corsHeaders);
        }

        const entitlement = await getEntitlement({
          env,
          serviceAccount,
          user,
          userDoc,
          ctx,
          refreshLive: true,
          syncClaim: true
        });

        if (entitlement.isLifetime) {
          return jsonResponse({
            isPro: true,
            isLifetime: true,
            status: 'active',
            plan: 'pro_lifetime',
            monthlyIncluded: 9999
          }, 200, corsHeaders);
        }

        const resolvedDoc = entitlement.userDoc || userDoc;
        const subId = resolvedDoc?.subscription?.subscriptionId;
        const provider = resolvedDoc?.subscription?.provider;

        if (entitlement.proSource === 'stripe' && (resolvedDoc?.subscription?.plan === PRO_PLAN_18_MONTHS || resolvedDoc?.subscription?.billingType === 'one_time')) {
          const validUntil = resolvedDoc?.subscription?.validUntil || null;
          const activeUntil = validUntil ? validUntil.slice(0, 10) : (resolvedDoc?.subscription?.currentPeriodEnd || null);
          return jsonResponse({
            isPro: true,
            isLifetime: false,
            isRecurring: false,
            billingType: 'one_time',
            provider: 'stripe',
            proSource: 'stripe',
            status: 'ACTIVE',
            plan: PRO_PLAN_18_MONTHS,
            cancelAtPeriodEnd: false,
            purchasedAt: resolvedDoc?.subscription?.purchasedAt || null,
            validUntil,
            activeUntil,
            nextDueDate: null,
            monthlyIncluded: entitlement.monthlyIncluded,
            cambluClube: entitlement.cambluClube
          }, 200, corsHeaders);
        }

        if (entitlement.proSource === 'stripe' && subId && (provider === 'stripe' || subId.startsWith('sub_')) && env.STRIPE_SECRET_KEY) {
          try {
            const details = await getSubscriptionDetails({ env, subscriptionId: subId, userDoc: resolvedDoc });
            if (details) {
              return jsonResponse({
                ...details,
                monthlyIncluded: entitlement.monthlyIncluded,
                cambluClube: entitlement.cambluClube
              }, 200, corsHeaders);
            }
          } catch (stripeErr) {
            console.warn('[Subscription] Erro ao buscar assinatura Stripe:', stripeErr.message);
          }
        }

        if (entitlement.proSource === 'camblu_clube') {
          const validUntil = entitlement.cambluClube?.validUntil || null;
          return jsonResponse({
            isPro: true,
            isLifetime: false,
            provider: 'camblu_clube',
            proSource: 'camblu_clube',
            status: 'ACTIVE',
            plan: entitlement.subscription?.plan || 'camblu_clube_raro',
            tier: entitlement.cambluClube?.tier || null,
            tierCode: entitlement.cambluClube?.tierCode || 0,
            tierName: entitlement.cambluClube?.tierName || null,
            validUntil,
            activeUntil: validUntil ? validUntil.slice(0, 10) : null,
            monthlyIncluded: entitlement.monthlyIncluded,
            cambluClube: entitlement.cambluClube
          }, 200, corsHeaders);
        }

        return jsonResponse({
          isPro: entitlement.isPro,
          isLifetime: false,
          provider: resolvedDoc?.subscription?.provider || null,
          status: resolvedDoc?.subscription?.status || 'inactive',
          monthlyIncluded: entitlement.monthlyIncluded,
          cambluClube: entitlement.cambluClube
        }, 200, corsHeaders);
      }

      // 5.2 Cancel Subscription Only (cancels renewal at period end so user keeps remaining paid days)
      if (path === '/api/subscription/cancel' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);

        const subId = userDoc?.subscription?.subscriptionId;
        const provider = userDoc?.subscription?.provider;

        if (provider === 'camblu_clube') {
          return jsonResponse({
            error: 'camblu_managed_subscription',
            message: 'Seu acesso PRO é concedido pelo Clube CAMBLU e deve ser gerenciado no Portal do CAMBLU.'
          }, 400, corsHeaders);
        }

        if (userDoc?.subscription?.plan === PRO_PLAN_18_MONTHS || userDoc?.subscription?.billingType === 'one_time') {
          return jsonResponse({
            error: 'non_recurring_plan',
            message: 'O pacote de 18 meses é uma compra única sem renovação automática.'
          }, 400, corsHeaders);
        }

        if (!subId) {
          return jsonResponse({
            error: 'no_active_subscription',
            message: 'Nenhuma assinatura Stripe ativa encontrada para cancelar.'
          }, 400, corsHeaders);
        }

        let activeUntil = null;
        if (provider === 'stripe' || String(subId).startsWith('sub_')) {
          if (!env.STRIPE_SECRET_KEY) {
            return jsonResponse({ error: 'stripe_unconfigured', message: 'Stripe não configurado no servidor.' }, 502, corsHeaders);
          }
          try {
            const sub = await cancelSubscription({ env, subscriptionId: subId, immediate: false });
            activeUntil = sub?.current_period_end ? new Date(sub.current_period_end * 1000).toISOString().slice(0, 10) : null;
          } catch (stripeErr) {
            console.warn('Falha ao cancelar assinatura Stripe:', stripeErr.message);
            return jsonResponse({
              error: 'stripe_cancel_failed',
              message: 'Não foi possível cancelar sua assinatura no Stripe neste momento. Tente novamente.'
            }, 502, corsHeaders);
          }
        }

        if (!activeUntil && userDoc?.subscription?.currentPeriodEnd) {
          activeUntil = userDoc.subscription.currentPeriodEnd;
        }

        await updateUserDocument(serviceAccount, user.uid, {
          'subscription.cancelAtPeriodEnd': true,
          'subscription.cancelAt': activeUntil,
          'subscription.currentPeriodEnd': activeUntil,
          'subscription.canceledAt': new Date().toISOString()
        });

        return jsonResponse({
          success: true,
          cancelAtPeriodEnd: true,
          activeUntil,
          nextDueDate: activeUntil,
          message: 'Assinatura cancelada com sucesso. O plano permanecerá ativo até o fim do período já pago.'
        }, 200, corsHeaders);
      }

      // 5.3 Reactivate Subscription (removes cancel_at_period_end)
      if (path === '/api/subscription/reactivate' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        const userDoc = await getUserDocument(serviceAccount, user.uid);
        const subId = userDoc?.subscription?.subscriptionId;

        if (subId && env.STRIPE_SECRET_KEY) {
          try {
            const sub = await reactivateSubscription({ env, subscriptionId: subId });
            const nextDueDate = sub?.current_period_end ? new Date(sub.current_period_end * 1000).toISOString().slice(0, 10) : null;
            await updateUserDocument(serviceAccount, user.uid, {
              'subscription.cancelAtPeriodEnd': false,
              'subscription.cancelAt': null,
              'subscription.status': 'active'
            });
            await setFirebaseUserProClaim(serviceAccount, user.uid, true);
            return jsonResponse({
              success: true,
              cancelAtPeriodEnd: false,
              nextDueDate,
              message: 'Assinatura reativada com sucesso! As renovações automáticas continuam ativas.'
            }, 200, corsHeaders);
          } catch (stripeErr) {
            console.warn('[Subscription] Erro ao reativar assinatura no Stripe:', stripeErr.message);
            return jsonResponse({ error: 'reactivation_failed', message: 'Não foi possível reativar a assinatura no momento.' }, 502, corsHeaders);
          }
        }

        return jsonResponse({ error: 'Nenhuma assinatura ativa encontrada para reativar.' }, 400, corsHeaders);
      }

      // 5b. Gemini AI - Large Media Upload Proxy (e.g. Videos > 15MB via Gemini Files API)
      if (path === '/api/ai/upload-media' && request.method === 'POST') {
        const authHeader = request.headers.get('Authorization') || '';
        const projectId = env.FIREBASE_PROJECT_ID || 'flashcards-ead57';
        if (authHeader.startsWith('Bearer ')) {
          const token = authHeader.substring(7);
          try {
            await verifyFirebaseIdToken(token, projectId);
          } catch (authErr) {
            return jsonResponse({ error: 'unauthorized', message: authErr.message || 'Token inválido' }, 401, corsHeaders);
          }
        } else {
          const rateCheck = await consumeUnauthenticatedTrialRateLimit(request, env);
          if (!rateCheck.ok) {
            return jsonResponse({
              error: 'rate_limit_exceeded',
              message: 'Limite temporário de uploads atingido para este IP. Faça login com sua conta Google ou tente novamente mais tarde.',
              retryAfterSeconds: rateCheck.retryAfterSeconds
            }, 429, corsHeaders, { 'Retry-After': String(rateCheck.retryAfterSeconds) });
          }
          const turnstileToken = request.headers.get('X-Turnstile-Token') || '';
          const turnstileCheck = await verifyTurnstileToken(env, turnstileToken, rateCheck.clientIp);
          if (!turnstileCheck.ok) {
            return jsonResponse({
              error: turnstileCheck.error || 'turnstile_failed',
              message: turnstileCheck.message
            }, 403, corsHeaders);
          }
        }

        const rawMime = (request.headers.get('Content-Type') || 'video/mp4').split(';')[0].trim().toLowerCase();
        const isAllowedMediaMime = rawMime.startsWith('video/') || rawMime.startsWith('audio/') || rawMime.startsWith('image/') || rawMime === 'application/pdf';
        if (!isAllowedMediaMime) {
          return jsonResponse({ error: 'bad_request', message: 'Tipo de mídia não suportado para upload.' }, 400, corsHeaders);
        }

        const contentLength = Number(request.headers.get('Content-Length') || 0);
        const MAX_MEDIA_UPLOAD_BYTES = 100 * 1024 * 1024;
        if (Number.isFinite(contentLength) && contentLength > MAX_MEDIA_UPLOAD_BYTES) {
          return jsonResponse({ error: 'payload_too_large', message: 'Arquivo excede o limite máximo de 100 MB.' }, 413, corsHeaders);
        }

        let displayName = 'uploaded-video';
        try {
          const encodedName = request.headers.get('X-File-Name') || '';
          if (encodedName) displayName = decodeURIComponent(encodedName);
        } catch (_) {}

        try {
          const uploaded = await uploadMediaToGeminiFilesApi({
            bodyStream: request.body,
            mimeType: rawMime,
            displayName,
            contentLength: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null,
            maxBytes: MAX_MEDIA_UPLOAD_BYTES,
            apiKey: env?.GEMINI_API_KEY
          });
          return jsonResponse(uploaded, 200, corsHeaders);
        } catch (uploadErr) {
          console.error('[UploadMedia] Erro:', uploadErr?.message || uploadErr);
          const status = uploadErr?.code === 'PAYLOAD_TOO_LARGE' ? 413 : 502;
          return jsonResponse({
            error: status === 413 ? 'payload_too_large' : 'media_upload_failed',
            message: status === 413
              ? 'Arquivo excede o limite máximo de 100 MB.'
              : 'Não foi possível enviar o arquivo de mídia para análise.'
          }, status, corsHeaders);
        }
      }

      // 6. Gemini AI - Deck Generation (Requires Pro & Quota Check; Free 1-Deck Trial for Non-Pro without login)
      if (path === '/api/ai/generate' && request.method === 'POST') {
        const authHeader = request.headers.get('Authorization') || '';
        const parsedBody = await parseJsonBody(request, corsHeaders, 24 * 1024 * 1024);
        if (!parsedBody.ok) return parsedBody.response;
        const reqBody = parsedBody.data;
        const isNewDeck = reqBody.isNewDeck !== false;

        let user = null;
        if (authHeader.startsWith('Bearer ')) {
          const token = authHeader.substring(7);
          const projectId = env.FIREBASE_PROJECT_ID || 'flashcards-ead57';
          try {
            user = await verifyFirebaseIdToken(token, projectId);
          } catch (authErr) {
            return jsonResponse({ error: 'unauthorized', message: authErr.message || 'Token inválido' }, 401, corsHeaders);
          }
        } else if (!isNewDeck) {
          // NON-LOGGED-IN USER: Editor AI agent turns (isNewDeck === false) require a Pro account.
          return jsonResponse({
            error: 'unauthorized',
            message: 'O assistente de edição por IA é exclusivo para assinantes Flashcards Pro. Faça login com sua conta Pro para usar.'
          }, 401, corsHeaders);
        }

        if (!Array.isArray(reqBody.contents) || reqBody.contents.length === 0 || reqBody.contents.length > 50) {
          return jsonResponse({ error: 'bad_request', message: 'Campo "contents" inválido ou vazio.' }, 400, corsHeaders);
        }
        const safeGenerationConfig = sanitizeGenerationConfig(reqBody.generationConfig);
        const safeTools = sanitizeTools(reqBody.tools);

        let entitlement = null;
        let serviceAccount = null;
        let quotaReservation = null;
        let quotaRefunded = false;

        const refundQuotaIfNeeded = async () => {
          if (quotaRefunded || !quotaReservation || !serviceAccount || !user) return;
          quotaRefunded = true;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const latestMeta = await getUserDocumentWithMeta(serviceAccount, user.uid);
              const latestDoc = latestMeta?.data || {};
              const opts = latestMeta?.updateTime ? { updateTime: latestMeta.updateTime } : {};
              if (quotaReservation.kind === 'monthly') {
                const curMonth = new Date().toISOString().slice(0, 7);
                if ((latestDoc.quotaLastResetMonth || '') === quotaReservation.month && curMonth === quotaReservation.month) {
                  const curUsed = Number(latestDoc.monthlyGenerationsUsed) || 0;
                  await updateUserDocument(serviceAccount, user.uid, {
                    monthlyGenerationsUsed: Math.max(0, curUsed - 1)
                  }, opts);
                }
              } else if (quotaReservation.kind === 'extra') {
                const curExtras = Number(latestDoc.extraGenerations) || 0;
                await updateUserDocument(serviceAccount, user.uid, {
                  extraGenerations: curExtras + 1
                }, opts);
              } else if (quotaReservation.kind === 'free_trial') {
                await updateUserDocument(serviceAccount, user.uid, {
                  freeAiDeckUsed: false
                }, opts);
              }
              break;
            } catch (refundErr) {
              if (refundErr?.code === 'CONFLICT' && attempt < 2) continue;
              console.warn('[Generate] Falha ao estornar cota após erro na IA:', refundErr?.message || refundErr);
              break;
            }
          }
        };

        if (user) {
          serviceAccount = getServiceAccount(env);

          for (let attempt = 0; attempt < 4; attempt++) {
            let userMeta = null;
            try {
              userMeta = await getUserDocumentWithMeta(serviceAccount, user.uid);
            } catch (e) {
              console.error('[Generate] Falha ao ler Firestore:', e.message);
              return jsonResponse({
                error: 'service_unavailable',
                message: 'Não foi possível validar sua cota de geração no momento. Tente novamente.'
              }, 503, corsHeaders);
            }

            const userDoc = userMeta ? userMeta.data : null;
            entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });
            const resolvedDoc = entitlement.userDoc || userDoc;
            const isPro = entitlement.isPro;
            const isLifetime = entitlement.isLifetime;
            const monthlyLimit = entitlement.monthlyIncluded;
            const hasUsedFreeTrial = Boolean(resolvedDoc?.freeAiDeckUsed);
            let extraGens = Number(resolvedDoc?.extraGenerations) || 0;

            // Editor AI agent turns (isNewDeck === false) strictly require an active Pro entitlement
            if (!isNewDeck && !isPro) {
              return jsonResponse({
                error: 'subscription_required',
                message: 'O assistente de edição por IA é exclusivo para assinantes Flashcards Pro.'
              }, 403, corsHeaders);
            }

            if (!isNewDeck || isLifetime) {
              break;
            }

            const patchOpts = userMeta?.updateTime ? { updateTime: userMeta.updateTime } : { exists: false };
            try {
              if (isPro) {
                const currentMonth = new Date().toISOString().slice(0, 7);
                const lastReset = resolvedDoc?.quotaLastResetMonth || '';
                let monthlyUsed = Number(resolvedDoc?.monthlyGenerationsUsed) || 0;
                if (lastReset !== currentMonth) {
                  monthlyUsed = 0;
                }

                if (monthlyUsed < monthlyLimit) {
                  monthlyUsed += 1;
                  quotaReservation = { kind: 'monthly', month: currentMonth };
                } else if (extraGens > 0) {
                  extraGens -= 1;
                  quotaReservation = { kind: 'extra' };
                } else {
                  return jsonResponse({
                    error: 'quota_exceeded',
                    message: `Você atingiu o limite de ${monthlyLimit} baralhos por IA este mês. Adquira gerações extras por R$ 0,99 cada.`,
                    limit: monthlyLimit,
                    used: monthlyUsed,
                    extra: extraGens
                  }, 402, corsHeaders);
                }

                await updateUserDocument(serviceAccount, user.uid, {
                  monthlyGenerationsUsed: monthlyUsed,
                  quotaLastResetMonth: currentMonth,
                  extraGenerations: extraGens
                }, patchOpts);
              } else {
                // NON-PRO LOGGED-IN USER: 1 free trial deck generation, or purchased extra generations
                if (!hasUsedFreeTrial) {
                  quotaReservation = { kind: 'free_trial' };
                  await updateUserDocument(serviceAccount, user.uid, {
                    freeAiDeckUsed: true,
                    freeAiDeckUsedAt: new Date().toISOString()
                  }, patchOpts);
                } else if (extraGens > 0) {
                  extraGens -= 1;
                  quotaReservation = { kind: 'extra' };
                  await updateUserDocument(serviceAccount, user.uid, {
                    extraGenerations: extraGens
                  }, patchOpts);
                } else {
                  return jsonResponse({
                    error: 'quota_exceeded',
                    message: 'Você já utilizou sua geração gratuita de 1 baralho com IA. Adquira uma geração avulsa por R$ 1,49 no Stripe ou assine o Spaiq Pro (R$ 4,99/mês com 4 gerações mensais)!',
                    limit: 0,
                    used: 1,
                    extra: 0,
                    canBuyExtra: true
                  }, 402, corsHeaders);
                }
              }
              break;
            } catch (quotaErr) {
              if (quotaErr?.code === 'CONFLICT' && attempt < 3) {
                quotaReservation = null;
                continue;
              }
              return jsonResponse({
                error: 'service_unavailable',
                message: 'Não foi possível registrar o consumo da sua cota. Tente novamente.'
              }, 503, corsHeaders);
            }
          }
        } else {
          // NON-LOGGED-IN USER: 1 free trial deck generation gated by rate limit & optional Turnstile challenge.
          const rateCheck = await consumeUnauthenticatedTrialRateLimit(request, env);
          if (!rateCheck.ok) {
            return jsonResponse({
              error: 'rate_limit_exceeded',
              message: 'Limite temporário de gerações gratuitas atingido para este IP. Faça login com sua conta Google ou tente novamente mais tarde.',
              retryAfterSeconds: rateCheck.retryAfterSeconds
            }, 429, corsHeaders, { 'Retry-After': String(rateCheck.retryAfterSeconds) });
          }

          const suppliedTurnstileToken = reqBody.turnstileToken || request.headers.get('X-Turnstile-Token') || '';
          const turnstileCheck = await verifyTurnstileToken(env, suppliedTurnstileToken, rateCheck.clientIp);
          if (!turnstileCheck.ok) {
            return jsonResponse({
              error: turnstileCheck.error || 'turnstile_failed',
              message: turnstileCheck.message
            }, 403, corsHeaders);
          }
        }

        // Proxy Gemini call (with server-side coverage audit + quota refund on failure)
        const shouldAuditCoverage = isNewDeck && Boolean(reqBody.stream) && Boolean(reqBody.enableCoverageAudit);
        const sanitizedModel = sanitizeGeminiModel(reqBody.model, 'flash');
        const fileUriCheck = sanitizeContentsFileUris(reqBody.contents);
        if (!fileUriCheck.ok) {
          await refundQuotaIfNeeded();
          return jsonResponse({ error: 'bad_request', message: 'URI de mídia inválida ou não autorizada.' }, 400, corsHeaders);
        }
        const geminiClient = (fileUriCheck.hasAiStudioFileData && env?.GEMINI_API_KEY)
          ? { apiKey: env.GEMINI_API_KEY, provider: 'aistudio' }
          : resolveGeminiClientConfig(env, entitlement);

        try {
          const geminiRes = shouldAuditCoverage
            ? await callGeminiWithCoverageAudit({
                model: sanitizedModel,
                contents: reqBody.contents,
                systemInstruction: reqBody.systemInstruction,
                generationConfig: safeGenerationConfig,
                tools: safeTools,
                toolConfig: reqBody.toolConfig,
                targetLanguagePrompt: typeof reqBody.targetLanguagePrompt === 'string' ? reqBody.targetLanguagePrompt : '',
                apiKey: geminiClient.apiKey,
                provider: geminiClient.provider,
                onComplete: async ({ succeeded }) => {
                  if (!succeeded && quotaReservation) {
                    const p = refundQuotaIfNeeded();
                    if (ctx?.waitUntil) ctx.waitUntil(p);
                    await p;
                  }
                }
              })
            : await callGemini({
                model: sanitizedModel,
                contents: reqBody.contents,
                systemInstruction: reqBody.systemInstruction,
                generationConfig: safeGenerationConfig,
                tools: safeTools,
                toolConfig: reqBody.toolConfig,
                stream: Boolean(reqBody.stream),
                apiKey: geminiClient.apiKey,
                provider: geminiClient.provider
              });

          // Forward headers with CORS & nosniff
          const responseHeaders = new Headers(geminiRes.headers);
          Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
          responseHeaders.set('X-Content-Type-Options', 'nosniff');
          return new Response(geminiRes.body, {
            status: geminiRes.status,
            headers: responseHeaders
          });
        } catch (aiErr) {
          await refundQuotaIfNeeded();
          console.error('[Generate] Erro na chamada Gemini:', aiErr?.message || aiErr);
          return jsonResponse({
            error: 'ai_generation_failed',
            message: 'Não foi possível concluir a geração com a IA. Seus créditos não foram descontados.'
          }, 502, corsHeaders);
        }
      }

      // 7. Gemini AI - Tutor Feedback & Background Corrector during study (Unlimited for Pro)
      if ((path === '/api/ai/tutor' || path === '/api/ai/decision') && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        let userDoc = null;
        try {
          userDoc = await getUserDocument(serviceAccount, user.uid);
        } catch (e) {
          console.error('[Tutor] Falha ao checar assinatura no Firestore:', e.message);
          return jsonResponse({ error: 'service_unavailable', message: 'Erro ao validar sua assinatura.' }, 503, corsHeaders);
        }

        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'subscription_required',
            message: 'O Tutor de IA é exclusivo para assinantes Pro.'
          }, 403, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 8 * 1024 * 1024);
        if (!parsedBody.ok) return parsedBody.response;
        const reqBody = parsedBody.data;
        const requestedModel = path === '/api/ai/decision'
          ? (AI_MODELS_CONFIG.models?.decision || 'gemini-decision-1')
          : sanitizeGeminiModel(reqBody.model, 'flashLite', { allowDecision: true });

        const geminiClient = resolveGeminiClientConfig(env, entitlement);
        let geminiRes;
        try {
          if (isDecisionModel(requestedModel)) {
            const hasValidQuestions = reqBody.questions
              && typeof reqBody.questions === 'object'
              && !Array.isArray(reqBody.questions)
              && Object.keys(reqBody.questions).length > 0;
            if (!reqBody.input || !hasValidQuestions) {
              return jsonResponse({
                error: 'bad_request',
                message: 'Campos "input" e "questions" são obrigatórios para gemini-decision-1.'
              }, 400, corsHeaders);
            }
            // Decisions API (/v1beta/decisions) is currently AI Studio-only (controlled via ai-models.json)
            const decisionApiKey = AI_MODELS_CONFIG.providers?.decisionSupportsVertex
              ? geminiClient.apiKey
              : env.GEMINI_API_KEY;
            geminiRes = await callGeminiDecision({
              model: requestedModel,
              input: reqBody.input,
              questions: reqBody.questions,
              apiKey: decisionApiKey
            });
          } else {
            if (!Array.isArray(reqBody.contents) || reqBody.contents.length === 0) {
              return jsonResponse({ error: 'bad_request', message: 'Campo "contents" inválido ou vazio.' }, 400, corsHeaders);
            }
            const tutorUriCheck = sanitizeContentsFileUris(reqBody.contents);
            if (!tutorUriCheck.ok) {
              return jsonResponse({ error: 'bad_request', message: 'URI de mídia inválida ou não autorizada.' }, 400, corsHeaders);
            }
            geminiRes = await callGemini({
              model: requestedModel,
              contents: reqBody.contents,
              systemInstruction: reqBody.systemInstruction,
              generationConfig: sanitizeGenerationConfig(reqBody.generationConfig),
              tools: sanitizeTools(reqBody.tools),
              toolConfig: reqBody.toolConfig,
              stream: false,
              apiKey: geminiClient.apiKey,
              provider: geminiClient.provider
            });
          }
        } catch (aiErr) {
          console.error('[Tutor] Erro na chamada Gemini:', aiErr?.message || aiErr);
          return jsonResponse({ error: 'ai_upstream_failed', message: 'Não foi possível consultar o Tutor de IA no momento.' }, 502, corsHeaders);
        }

        const responseHeaders = new Headers(geminiRes.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
        responseHeaders.set('X-Content-Type-Options', 'nosniff');
        return new Response(geminiRes.body, {
          status: geminiRes.status,
          headers: responseHeaders
        });
      }

      // 8. Gemini AI - Stats Diagnostic Insights (Unlimited for Pro)
      if (path === '/api/ai/stats' && request.method === 'POST') {
        const user = await authenticateUser();
        const serviceAccount = getServiceAccount(env);
        let userDoc = null;
        try {
          userDoc = await getUserDocument(serviceAccount, user.uid);
        } catch (e) {
          console.error('[Stats] Falha ao checar assinatura no Firestore:', e.message);
          return jsonResponse({ error: 'service_unavailable', message: 'Erro ao validar sua assinatura.' }, 503, corsHeaders);
        }

        const entitlement = await getEntitlement({ env, serviceAccount, user, userDoc, ctx, syncClaim: true });

        if (!entitlement.isPro) {
          return jsonResponse({
            error: 'subscription_required',
            message: 'O Diagnóstico Cognitivo por IA é exclusivo para assinantes Pro.'
          }, 403, corsHeaders);
        }

        const parsedBody = await parseJsonBody(request, corsHeaders, 4 * 1024 * 1024);
        if (!parsedBody.ok) return parsedBody.response;
        const reqBody = parsedBody.data;
        if (!Array.isArray(reqBody.contents) || reqBody.contents.length === 0) {
          return jsonResponse({ error: 'bad_request', message: 'Campo "contents" inválido ou vazio.' }, 400, corsHeaders);
        }
        const statsUriCheck = sanitizeContentsFileUris(reqBody.contents);
        if (!statsUriCheck.ok) {
          return jsonResponse({ error: 'bad_request', message: 'URI de mídia inválida ou não autorizada.' }, 400, corsHeaders);
        }
        const geminiClient = resolveGeminiClientConfig(env, entitlement);
        let geminiRes;
        try {
          geminiRes = await callGemini({
            model: sanitizeGeminiModel(reqBody.model, 'flashLite'),
            contents: reqBody.contents,
            systemInstruction: reqBody.systemInstruction,
            generationConfig: sanitizeGenerationConfig(reqBody.generationConfig),
            tools: sanitizeTools(reqBody.tools),
            toolConfig: reqBody.toolConfig,
            stream: false,
            apiKey: geminiClient.apiKey,
            provider: geminiClient.provider
          });
        } catch (aiErr) {
          console.error('[Stats AI] Erro na chamada Gemini:', aiErr?.message || aiErr);
          return jsonResponse({ error: 'ai_upstream_failed', message: 'Não foi possível gerar o diagnóstico cognitivo no momento.' }, 502, corsHeaders);
        }

        const responseHeaders = new Headers(geminiRes.headers);
        Object.entries(corsHeaders).forEach(([k, v]) => responseHeaders.set(k, v));
        responseHeaders.set('X-Content-Type-Options', 'nosniff');
        return new Response(geminiRes.body, {
          status: geminiRes.status,
          headers: responseHeaders
        });
      }

      return jsonResponse({ error: 'not_found', message: 'Rota não encontrada' }, 404, corsHeaders);

    } catch (err) {
      if (err instanceof Response) return err;
      console.error('Unhandled worker error:', err);
      return jsonResponse({
        error: 'internal_server_error',
        message: 'Erro inesperado no servidor.'
      }, 500, corsHeaders);
    }
  }
};

/**
 * Handle Stripe Webhook events
 */
async function handleStripeWebhook(request, env) {
  const sig = request.headers.get('stripe-signature');
  const bodyText = await request.text();
  let event;

  const stripe = getStripeClient(env);

  if (!sig || !env.STRIPE_WEBHOOK_SECRET) {
    console.warn('[Stripe Webhook] Assinatura stripe-signature ou STRIPE_WEBHOOK_SECRET ausente');
    return new Response('Webhook signature required', { status: 400 });
  }

  try {
    event = await stripe.webhooks.constructEventAsync(bodyText, sig, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.warn('[Stripe Webhook] Erro ao validar assinatura:', err.message);
    return new Response('Webhook signature verification failed', {
      status: 400,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }

  const serviceAccount = getServiceAccount(env);
  const dataObject = event.data?.object || {};

  console.log(`[Stripe Webhook] Evento: ${event.type}, ID: ${dataObject.id}`);

  // 1. Checkout Session Completed / Async Payment Succeeded -> Activate Pro or Grant Extra Deck (strictly when paid)
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const isPaid = dataObject.payment_status === 'paid' || dataObject.payment_status === 'no_payment_required';
    if (!isPaid) {
      console.log(`[Stripe Webhook] Sessão ${dataObject.id} ainda com payment_status=${dataObject.payment_status}; aguardando confirmação assíncrona.`);
      return new Response(JSON.stringify({ received: true, deferred: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let uid = dataObject.client_reference_id || dataObject.metadata?.uid || null;

    if (!uid && (dataObject.customer_details?.email || dataObject.customer_email)) {
      const email = (dataObject.customer_details?.email || dataObject.customer_email || '').toLowerCase().trim();
      if (email) {
        const userRecord = await getFirebaseUserByEmail(serviceAccount, email).catch(() => null);
        if (userRecord?.uid) {
          uid = userRecord.uid;
        }
      }
    }

    if (uid) {
      if (isPro18mSession(dataObject)) {
        const activation = await claimAndActivate18MonthPro({
          serviceAccount,
          uid,
          session: dataObject
        });
        console.log(`[Stripe Webhook] Pacote Pro 18 meses (${activation.activatedNow ? 'ativado' : 'já processado'}) para UID: ${uid} até ${activation.subscription?.validUntil || 'N/A'}`);
      } else if (dataObject.mode === 'payment' || dataObject.metadata?.type === 'extra_deck') {
        const grant = await claimAndGrantExtraGeneration({
          serviceAccount,
          uid,
          sessionId: dataObject.id
        });
        if (grant.grantedNow) {
          console.log(`[Stripe Webhook] Geração extra adicionada com sucesso para UID: ${uid} (novo total: ${grant.extraGenerations})`);
        } else {
          console.log(`[Stripe Webhook] Sessão ${dataObject.id} já processada anteriormente para UID: ${uid}`);
        }
      } else if (dataObject.mode === 'subscription' || dataObject.subscription) {
        // RECURRING MONTHLY PRO SUBSCRIPTION
        await setFirebaseUserProClaim(serviceAccount, uid, true);
        await updateUserDocument(serviceAccount, uid, {
          subscription: {
            status: 'active',
            plan: 'pro_monthly',
            provider: 'stripe',
            subscriptionId: dataObject.subscription || '',
            customerId: dataObject.customer || '',
            updatedAt: new Date().toISOString()
          }
        });
        console.log(`[Stripe Webhook] Pro ativado com sucesso para UID: ${uid}`);
      }
    }
  }

  // 2. Subscription Updated -> Sync active / past_due / cancel_at_period_end / canceled state
  if (event.type === 'customer.subscription.updated') {
    let uid = dataObject.metadata?.uid || null;
    if (!uid && dataObject.customer && env.STRIPE_SECRET_KEY) {
      try {
        const customer = await stripe.customers.retrieve(dataObject.customer);
        const email = (customer?.email || '').toLowerCase().trim();
        if (email) {
          const userRecord = await getFirebaseUserByEmail(serviceAccount, email).catch(() => null);
          if (userRecord?.uid) uid = userRecord.uid;
        }
      } catch (_) {}
    }

    if (uid) {
      const subStatus = dataObject.status;
      const periodEnd = dataObject.current_period_end
        ? new Date(dataObject.current_period_end * 1000).toISOString().slice(0, 10)
        : null;
      if (subStatus === 'active' || subStatus === 'trialing') {
        await Promise.all([
          setFirebaseUserProClaim(serviceAccount, uid, true),
          updateUserDocument(serviceAccount, uid, {
            'subscription.status': subStatus,
            'subscription.cancelAtPeriodEnd': Boolean(dataObject.cancel_at_period_end),
            'subscription.currentPeriodEnd': periodEnd,
            'subscription.cancelAt': dataObject.cancel_at_period_end ? periodEnd : null,
            'subscription.updatedAt': new Date().toISOString()
          })
        ]);
      } else if (subStatus === 'canceled' || subStatus === 'unpaid' || subStatus === 'incomplete_expired') {
        await deactivateStripeSubscriptionIfNoFallback({
          serviceAccount,
          stripe,
          env,
          uid,
          customerId: dataObject.customer
        });
      } else {
        await updateUserDocument(serviceAccount, uid, {
          'subscription.status': subStatus || 'past_due',
          'subscription.updatedAt': new Date().toISOString()
        });
      }
    }
  }

  // 3. Invoice Payment Failed -> Flag past_due status
  if (event.type === 'invoice.payment_failed') {
    const customerId = dataObject.customer || null;
    let uid = dataObject.subscription_details?.metadata?.uid || dataObject.metadata?.uid || null;
    if (!uid && customerId && env.STRIPE_SECRET_KEY) {
      try {
        const customer = await stripe.customers.retrieve(customerId);
        const email = (customer?.email || '').toLowerCase().trim();
        if (email) {
          const userRecord = await getFirebaseUserByEmail(serviceAccount, email).catch(() => null);
          if (userRecord?.uid) uid = userRecord.uid;
        }
      } catch (_) {}
    }
    if (uid) {
      await updateUserDocument(serviceAccount, uid, {
        'subscription.status': 'past_due',
        'subscription.lastPaymentFailedAt': new Date().toISOString()
      });
    }
  }

  // 4. Subscription Deleted / Canceled -> Deactivate Pro unless covered by Whitelist, active 18m package, or Clube CAMBLU
  if (event.type === 'customer.subscription.deleted') {
    await deactivateStripeSubscriptionIfNoFallback({
      serviceAccount,
      stripe,
      env,
      uid: dataObject.metadata?.uid || null,
      customerId: dataObject.customer
    });
  }

  // 5. Refunds & Chargebacks on one-time Pro 18-month packages
  if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') {
    const paymentIntentId = typeof dataObject.payment_intent === 'string'
      ? dataObject.payment_intent
      : (dataObject.payment_intent?.id || '');
    const customerId = typeof dataObject.customer === 'string'
      ? dataObject.customer
      : (dataObject.customer?.id || null);
    let uid = dataObject.metadata?.uid || null;
    if (!uid && customerId && env.STRIPE_SECRET_KEY) {
      try {
        const customer = await stripe.customers.retrieve(customerId);
        const email = (customer?.email || '').toLowerCase().trim();
        if (email) {
          const userRecord = await getFirebaseUserByEmail(serviceAccount, email).catch(() => null);
          if (userRecord?.uid) uid = userRecord.uid;
        }
      } catch (_) {}
    }
    if (uid && paymentIntentId) {
      const userDoc = await getUserDocument(serviceAccount, uid).catch(() => null);
      const sub = userDoc?.subscription;
      if (sub?.plan === PRO_PLAN_18_MONTHS && sub?.paymentIntentId === paymentIntentId) {
        const nextStatus = event.type === 'charge.dispute.created' ? 'disputed' : 'refunded';
        await updateUserDocument(serviceAccount, uid, {
          'subscription.status': nextStatus,
          'subscription.updatedAt': new Date().toISOString()
        });
        await deactivateStripeSubscriptionIfNoFallback({
          serviceAccount,
          stripe,
          env,
          uid,
          customerId
        });
      }
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
}
