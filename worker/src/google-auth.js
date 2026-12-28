// SPDX-License-Identifier: GPL-2.0-only
/**
 * google-auth.js - Cloudflare Worker helper for Google Firebase Authentication & Admin Token Minting
 * Implemented using Web Cryptography API (crypto.subtle) without external dependencies.
 */

// Cached Google JWKS for verifying client Firebase ID Tokens
let cachedJwks = null;
let jwksExpiry = 0;
let jwksFingerprint = '';
let lastUnchangedForceRefreshAt = 0;
let lastUnchangedForceRefreshFetchFn = null;
let jwksRefreshPromise = null;
const cachedPublicCryptoKeys = new Map();
const JWKS_FORCE_COOLDOWN_MS = 60 * 1000;
const AUTH_FETCH_TIMEOUT_MS = 10 * 1000;

// Cached Google OAuth2 Admin access tokens (scoped per service account) & private CryptoKeys
const cachedAdminTokens = new Map();
const adminTokenInflight = new Map();
const cachedPrivateKeys = new Map();

function fetchWithTimeout(url, options = {}, timeoutMs = AUTH_FETCH_TIMEOUT_MS) {
  if (!options.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  }
  return fetch(url, options);
}

function base64UrlEncode(strOrBuffer) {
  let base64;
  if (typeof strOrBuffer === 'string') {
    base64 = btoa(strOrBuffer);
  } else {
    const bytes = new Uint8Array(strOrBuffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    base64 = btoa(binary);
  }
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeUtf8(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) {
    str += '=';
  }
  const binary = atob(str);
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function base64UrlDecodeBytes(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) {
    str += '=';
  }
  const binary = atob(str);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

/**
 * Fetch and cache Google Firebase Auth JWKS with singleflight deduplication,
 * unchanged-key forced-refresh cooldown, and atomic cache swap on success.
 */
async function getGoogleJwks(forceRefresh = false) {
  const now = Date.now();
  const currentFetch = globalThis.fetch;
  if (!forceRefresh && cachedJwks && now < jwksExpiry && lastUnchangedForceRefreshFetchFn === currentFetch) {
    return cachedJwks;
  }
  if (
    forceRefresh &&
    cachedJwks &&
    lastUnchangedForceRefreshFetchFn === currentFetch &&
    (now - lastUnchangedForceRefreshAt) < JWKS_FORCE_COOLDOWN_MS
  ) {
    return cachedJwks;
  }
  if (jwksRefreshPromise) {
    return await jwksRefreshPromise;
  }

  jwksRefreshPromise = (async () => {
    try {
      const res = await fetchWithTimeout('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
      if (!res.ok) {
        if (cachedJwks && cachedJwks.length > 0 && forceRefresh) {
          return cachedJwks;
        }
        throw new Error('Falha ao obter chaves públicas do Firebase');
      }

      const data = await res.json();
      const nextKeys = Array.isArray(data?.keys) ? data.keys.filter(k => k && typeof k.kid === 'string') : [];
      if (nextKeys.length === 0) {
        if (cachedJwks && cachedJwks.length > 0) {
          return cachedJwks;
        }
        throw new Error('Conjunto JWKS do Firebase vazio ou inválido');
      }

      const cacheControl = res.headers.get('cache-control') || '';
      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
      const parsedMaxAge = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : 3600;
      const maxAge = Number.isFinite(parsedMaxAge) && parsedMaxAge > 0 ? parsedMaxAge : 3600;

      const nextFingerprint = nextKeys.map(k => k.kid).sort().join(',');
      if (forceRefresh && jwksFingerprint && nextFingerprint === jwksFingerprint && lastUnchangedForceRefreshFetchFn === currentFetch) {
        lastUnchangedForceRefreshAt = Date.now();
      } else {
        lastUnchangedForceRefreshAt = 0;
        const validKidSet = new Set(nextKeys.map(k => k.kid));
        for (const existingKid of cachedPublicCryptoKeys.keys()) {
          if (!validKidSet.has(existingKid)) {
            cachedPublicCryptoKeys.delete(existingKid);
          }
        }
      }
      lastUnchangedForceRefreshFetchFn = currentFetch;

      cachedJwks = nextKeys;
      jwksFingerprint = nextFingerprint;
      jwksExpiry = Date.now() + maxAge * 1000;
      return cachedJwks;
    } finally {
      jwksRefreshPromise = null;
    }
  })();

  return await jwksRefreshPromise;
}

/**
 * Verify a Firebase ID Token
 * @param {string} token
 * @param {string} projectId
 * @returns {Promise<object>} Decoded payload
 */
export async function verifyFirebaseIdToken(token, projectId) {
  if (!token || typeof token !== 'string') throw new Error('Token ausente');
  if (!token || typeof token !== 'string' || token.length > 8192) {
    throw new Error('Formato JWT inválido');
  }
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Formato JWT inválido');

  const [headerB64, payloadB64, signatureB64] = parts;
  let header;
  let payload;
  let signature;
  try {
    header = JSON.parse(base64UrlDecodeUtf8(headerB64));
    payload = JSON.parse(base64UrlDecodeUtf8(payloadB64));
    signature = base64UrlDecodeBytes(signatureB64);
  } catch {
    throw new Error('Formato JWT inválido');
  }

  if (!header || typeof header !== 'object' || header.alg !== 'RS256') {
    throw new Error('Algoritmo JWT inválido');
  }
  if (typeof header.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid)) {
    throw new Error('Key ID (kid) do JWT inválido');
  }

  // Verify cryptographic signature first using cached or fetched JWK (respecting jwksExpiry)
  if (Date.now() >= jwksExpiry) {
    await getGoogleJwks(false);
  }
  let cryptoKey = cachedPublicCryptoKeys.get(header.kid);
  if (!cryptoKey) {
    let jwks = await getGoogleJwks(false);
    let jwk = jwks.find(k => k.kid === header.kid);
    if (!jwk) {
      // Key rotation fallback: force refresh JWKS once (throttled when JWKS unchanged)
      jwks = await getGoogleJwks(true);
      jwk = jwks.find(k => k.kid === header.kid);
    }
    if (!jwk) {
      throw new Error('Chave pública do Firebase não encontrada para o kid fornecido');
    }

    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      {
        name: 'RSASSA-PKCS1-v1_5',
        hash: 'SHA-256'
      },
      false,
      ['verify']
    );
    cachedPublicCryptoKeys.set(header.kid, cryptoKey);
  }

  const data = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signature,
    data
  );

  if (!valid) {
    throw new Error('Assinatura do token inválida');
  }

  // Check timing & claims after cryptographic signature verification
  if (!payload || typeof payload !== 'object') {
    throw new Error('Payload JWT inválido');
  }
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= now) {
    throw new Error('Token expirado');
  }
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > now + 300) {
    throw new Error('Timestamp (iat) do token inválido');
  }
  if (payload.auth_time !== undefined && (typeof payload.auth_time !== 'number' || payload.auth_time > now + 300)) {
    throw new Error('Timestamp (auth_time) do token inválido');
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > now + 300)) {
    throw new Error('Token ainda não é válido (nbf)');
  }
  if (payload.aud !== projectId) {
    throw new Error('Audience do token inválida');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Emissor (iss) do token inválido');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub === 'undefined' || payload.sub === 'null' || payload.sub.includes('/') || payload.sub.includes('..')) {
    throw new Error('Subject (sub) do token inválido');
  }
  const signInProvider = payload.firebase?.sign_in_provider;
  if (signInProvider !== 'google.com') {
    throw new Error('Apenas login com Google é permitido');
  }
  if (payload.email_verified !== true) {
    throw new Error('E-mail do Google não verificado');
  }

  return {
    ...payload,
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
    emailVerified: true,
    signInProvider
  };
}

/**
 * Convert PEM private key (PKCS#8) to CryptoKey (cached per PEM in isolate memory)
 */
async function importPrivateKey(pem) {
  const existing = cachedPrivateKeys.get(pem);
  if (existing) {
    return existing;
  }
  const cleanPem = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const binaryDer = Uint8Array.from(atob(cleanPem), c => c.charCodeAt(0));

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    binaryDer.buffer,
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256'
    },
    false,
    ['sign']
  );
  if (cachedPrivateKeys.size > 10) cachedPrivateKeys.clear();
  cachedPrivateKeys.set(pem, cryptoKey);
  return cryptoKey;
}

/**
 * Mint Google OAuth2 access token for Service Account (scoped & singleflight per account)
 * @param {object} serviceAccountConfig
 * @returns {Promise<string>} Bearer access token
 */
export async function getGoogleAdminAccessToken(serviceAccountConfig) {
  const cacheKey = `${serviceAccountConfig?.client_email || 'default'}:${serviceAccountConfig?.project_id || 'default'}`;
  const now = Math.floor(Date.now() / 1000);
  const cached = cachedAdminTokens.get(cacheKey);
  if (cached && now < cached.expiry) {
    return cached.token;
  }

  const inflight = adminTokenInflight.get(cacheKey);
  if (inflight) {
    return await inflight;
  }

  const promise = (async () => {
    try {
      const issuedAt = Math.floor(Date.now() / 1000);
      const header = { alg: 'RS256', typ: 'JWT' };
      const payload = {
        iss: serviceAccountConfig.client_email,
        scope: 'https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore',
        aud: 'https://oauth2.googleapis.com/token',
        exp: issuedAt + 3600,
        iat: issuedAt
      };

      const headerB64 = base64UrlEncode(JSON.stringify(header));
      const payloadB64 = base64UrlEncode(JSON.stringify(payload));
      const unsignedToken = `${headerB64}.${payloadB64}`;

      const privateKey = await importPrivateKey(serviceAccountConfig.private_key);
      const signatureBuffer = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        privateKey,
        new TextEncoder().encode(unsignedToken)
      );

      const signedJwt = `${unsignedToken}.${base64UrlEncode(signatureBuffer)}`;

      const tokenRes = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: signedJwt
        })
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        throw new Error(`Falha ao obter token OAuth2 do Google: ${errText}`);
      }

      const tokenData = await tokenRes.json();
      const expiry = issuedAt + (tokenData.expires_in || 3600) - 120; // 2 min buffer
      if (cachedAdminTokens.size > 10) cachedAdminTokens.clear();
      cachedAdminTokens.set(cacheKey, { token: tokenData.access_token, expiry });
      return tokenData.access_token;
    } finally {
      adminTokenInflight.delete(cacheKey);
    }
  })();

  adminTokenInflight.set(cacheKey, promise);
  return await promise;
}

/**
 * Assign Pro custom claim to a Firebase User
 */
export async function setFirebaseUserProClaim(serviceAccountConfig, uid, isPro = true) {
  const accessToken = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = serviceAccountConfig.project_id;

  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:update`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      localId: uid,
      customAttributes: JSON.stringify({ pro: isPro })
    })
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Erro ao definir claim Pro no Firebase Auth: ${err}`);
  }

  return true;
}

/**
 * Look up a Firebase User by email
 */
export async function getFirebaseUserByEmail(serviceAccountConfig, email) {
  if (!email) return null;
  const accessToken = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = serviceAccountConfig.project_id;

  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email: [email] })
  });

  if (!res.ok) {
    return null;
  }

  const data = await res.json();
  if (data.users && data.users.length > 0) {
    return {
      uid: data.users[0].localId,
      email: data.users[0].email,
      displayName: data.users[0].displayName
    };
  }
  return null;
}

/**
 * Look up an authoritative Firebase Auth user record by UID
 */
export async function getFirebaseUserByUid(serviceAccountConfig, uid) {
  if (!uid || typeof uid !== 'string') return null;
  const trimmedUid = uid.trim();
  if (!trimmedUid || trimmedUid === 'undefined' || trimmedUid === 'null' || trimmedUid.includes('/') || trimmedUid.includes('..')) {
    return null;
  }
  const accessToken = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = serviceAccountConfig.project_id;

  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ localId: [trimmedUid] })
  });

  if (!res.ok) {
    return null;
  }

  const data = await res.json();
  if (data.users && data.users.length > 0) {
    const u = data.users[0];
    const hasGoogleProvider = Array.isArray(u.providerUserInfo)
      && u.providerUserInfo.some(p => p?.providerId === 'google.com');
    return {
      uid: u.localId,
      email: typeof u.email === 'string' ? u.email : '',
      emailVerified: Boolean(u.emailVerified),
      hasGoogleProvider,
      displayName: u.displayName || ''
    };
  }
  return null;
}

/**
 * Permanently delete a Firebase Auth User
 */
export async function deleteFirebaseUser(serviceAccountConfig, uid) {
  const accessToken = await getGoogleAdminAccessToken(serviceAccountConfig);
  const projectId = serviceAccountConfig.project_id;

  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:delete`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ localId: uid })
  });

  if (!res.ok && res.status !== 404) {
    const err = await res.text();
    throw new Error(`Erro ao excluir usuário no Firebase Auth: ${err}`);
  }

  return true;
}
