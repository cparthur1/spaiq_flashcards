// SPDX-License-Identifier: GPL-2.0-only
import test from 'node:test';
import assert from 'node:assert/strict';

import worker, { validateWebhookUrl } from '../src/index.js';
import { DELETE_FIELD, expandDottedFields, toFirestoreFields, fromFirestoreFields, updateUserDocument, deleteUserDocument, sha256Hex } from '../src/firestore.js';
import { verifyFirebaseIdToken } from '../src/google-auth.js';
import { callGeminiWithCoverageAudit } from '../src/gemini.js';
import { createSubscription, addMonthsIso } from '../src/stripe.js';
import { resolveUserEntitlement } from '../src/camblu-clube.js';
import Stripe from 'stripe';

const PROJECT_ID = 'flashcards-ead57';

function toBase64Url(input) {
  const buf = typeof input === 'string'
    ? Buffer.from(input, 'utf8')
    : Buffer.from(input);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createTestKeyMaterial(kid) {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );

  const publicJwk = await crypto.subtle.exportKey('jwk', publicKey);
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const pkcs8 = await crypto.subtle.exportKey('pkcs8', privateKey);
  const b64 = Buffer.from(pkcs8).toString('base64').match(/.{1,64}/g).join('\n');
  const privatePem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;

  async function signJwt(claims, headerOverrides = {}) {
    const header = { alg: 'RS256', typ: 'JWT', kid, ...headerOverrides };
    const signingInput = `${toBase64Url(JSON.stringify(header))}.${toBase64Url(JSON.stringify(claims))}`;
    const sig = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${toBase64Url(sig)}`;
  }

  return {
    publicJwk,
    signJwt,
    serviceAccount: {
      project_id: PROJECT_ID,
      client_email: 'worker-test@flashcards-ead57.iam.gserviceaccount.com',
      private_key: privatePem
    }
  };
}

function makeClaims(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: 'uid-qfix-1',
    email: 'user@example.com',
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
    iat: now - 10,
    exp: now + 3600,
    ...overrides
  };
}

test('expandDottedFields & updateUserDocument serialize dotted paths as nested Firestore maps matching updateMask', async () => {
  const keys = await createTestKeyMaterial('kid-dotted-1');
  const originalFetch = globalThis.fetch;
  let capturedPatchUrl = '';
  let capturedPatchBody = null;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-dot-1') && init.method === 'PATCH') {
      capturedPatchUrl = urlStr;
      capturedPatchBody = JSON.parse(init.body);
      return new Response(JSON.stringify({}), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    const expanded = expandDottedFields({
      'subscription.status': 'canceled',
      'subscription.cancelAtPeriodEnd': false,
      activeMode: 'normal'
    });
    assert.deepEqual(expanded, {
      subscription: { status: 'canceled', cancelAtPeriodEnd: false },
      activeMode: 'normal'
    });

    const roundTrip = fromFirestoreFields(toFirestoreFields({ dueStep: null, name: 'Dr. House' }));
    assert.equal(roundTrip.dueStep, null);
    assert.equal(roundTrip.name, 'Dr. House');

    await updateUserDocument(keys.serviceAccount, 'uid-dot-1', {
      'subscription.status': 'canceled',
      'subscription.cancelAtPeriodEnd': false
    });

    assert.ok(capturedPatchUrl.includes('updateMask.fieldPaths=subscription.status'));
    assert.ok(capturedPatchUrl.includes('updateMask.fieldPaths=subscription.cancelAtPeriodEnd'));
    assert.equal(capturedPatchBody.fields.subscription.mapValue.fields.status.stringValue, 'canceled');
    assert.equal(capturedPatchBody.fields.subscription.mapValue.fields.cancelAtPeriodEnd.booleanValue, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('deleteUserDocument deletes orphaned runQuery decks, marks shares deleted, and throws on DELETE user failure', async () => {
  const keys = await createTestKeyMaterial('kid-delete-1');
  const originalFetch = globalThis.fetch;
  const deletedDecks = [];
  const patchedShares = [];
  const deletedShares = [];
  let deleteUserStatus = 200;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = init.method || 'GET';
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.endsWith('/documents/users/uid-gdpr-1') && method === 'GET') {
      return new Response(JSON.stringify({
        fields: {
          deckSlots: { arrayValue: { values: [{ mapValue: { fields: { deckId: { stringValue: 'slot_deck_1' } } } }] } }
        }
      }), { status: 200 });
    }
    if (urlStr.endsWith(':runQuery') && method === 'POST') {
      const q = JSON.parse(init.body);
      const col = q.structuredQuery.from[0].collectionId;
      if (col === 'decks') {
        return new Response(JSON.stringify([
          { document: { name: `projects/${PROJECT_ID}/databases/(default)/documents/decks/orphaned_deck_99`, fields: {} } }
        ]), { status: 200 });
      }
      if (col === 'shares') {
        return new Response(JSON.stringify([
          { document: { name: `projects/${PROJECT_ID}/databases/(default)/documents/shares/share_slug_abc`, fields: {} } },
          { document: { name: `projects/${PROJECT_ID}/databases/(default)/documents/shares/gorit-subj-1`, fields: {} } }
        ]), { status: 200 });
      }
    }
    if (urlStr.includes('/documents/decks/') && method === 'DELETE') {
      deletedDecks.push(urlStr.split('/').pop());
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.includes('/documents/user_stats/') && method === 'DELETE') {
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.includes('/documents/shares/share_slug_abc') && method === 'PATCH') {
      patchedShares.push(JSON.parse(init.body));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.includes('/documents/shares/gorit-subj-1') && method === 'DELETE') {
      deletedShares.push('gorit-subj-1');
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.endsWith('/documents/users/uid-gdpr-1') && method === 'DELETE') {
      return new Response('boom', { status: deleteUserStatus });
    }
    throw new Error(`Unexpected fetch: ${urlStr} (${method})`);
  };

  try {
    await deleteUserDocument(keys.serviceAccount, 'uid-gdpr-1');
    assert.ok(deletedDecks.includes('notebook_uid-gdpr-1'));
    assert.ok(deletedDecks.includes('slot_deck_1'));
    assert.ok(deletedDecks.includes('orphaned_deck_99'));
    assert.equal(patchedShares.length, 1);
    assert.equal(patchedShares[0].fields.deleted.booleanValue, true);
    assert.deepEqual(deletedShares, ['gorit-subj-1']);

    deleteUserStatus = 500;
    await assert.rejects(() => deleteUserDocument(keys.serviceAccount, 'uid-gdpr-1'), /Falha ao remover usuário/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verifyFirebaseIdToken enforces alg=RS256, iat bounds, and unchanged-JWKS cooldown on repeated unknown kids', async () => {
  const keys = await createTestKeyMaterial('kid-hardening-unique-1');
  const originalFetch = globalThis.fetch;
  let jwksFetches = 0;

  globalThis.fetch = async (url) => {
    if (String(url).includes('securetoken@system.gserviceaccount.com')) {
      jwksFetches += 1;
      return new Response(JSON.stringify({ keys: [keys.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const futureIatToken = await keys.signJwt(makeClaims({ iat: Math.floor(Date.now() / 1000) + 1200 }));
    await assert.rejects(() => verifyFirebaseIdToken(futureIatToken, PROJECT_ID), /iat/);

    const algNoneToken = await keys.signJwt(makeClaims(), { alg: 'none' });
    await assert.rejects(() => verifyFirebaseIdToken(algNoneToken, PROJECT_ID), /Algoritmo JWT inválido/);

    // Warm JWKS cache with valid kid first so fingerprint is established
    const okToken = await keys.signJwt(makeClaims());
    await verifyFirebaseIdToken(okToken, PROJECT_ID);
    const baselineFetches = jwksFetches;

    // Repeated attacks with unknown kids where upstream JWKS stays unchanged should trigger at most 1 force-refresh within 60s
    const unknown1 = await keys.signJwt(makeClaims(), { kid: 'attacker-kid-1' });
    const unknown2 = await keys.signJwt(makeClaims(), { kid: 'attacker-kid-2' });
    await assert.rejects(() => verifyFirebaseIdToken(unknown1, PROJECT_ID), /kid/);
    await assert.rejects(() => verifyFirebaseIdToken(unknown2, PROJECT_ID), /kid/);
    assert.equal(jwksFetches - baselineFetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('validateWebhookUrl blocks IPv4/IPv6 SSRF bypasses, non-443 ports, credentials, and DNS rebinding helpers', () => {
  const blocked = [
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/internal',
    'https://198.18.0.1/bench',
    'https://0.0.0.0/zero',
    'https://[::1]/loopback',
    'https://[::ffff:127.0.0.1]/v4mapped',
    'https://[fc00::1]/ula',
    'https://[fe80::1]/linklocal',
    'https://[64:ff9b::127.0.0.1]/nat64',
    'https://hooks.example.com:8443/hook',
    'https://user:pass@hooks.example.com/hook',
    'https://127-0-0-1.nip.io/hook',
    'http://hooks.example.com/insecure'
  ];
  for (const url of blocked) {
    const res = validateWebhookUrl(url);
    assert.equal(res.valid, false, `Expected blocked: ${url}`);
  }

  assert.equal(validateWebhookUrl('https://hooks.example.com/spaiq-daily').valid, true);
});

test('createSubscription preserves active Pro subscription instead of overwriting it with pending', async () => {
  const keys = await createTestKeyMaterial('kid-stripe-pending');
  const originalFetch = globalThis.fetch;
  const patches = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('api.stripe.com/v1/checkout/sessions')) {
      return new Response(JSON.stringify({ id: 'cs_live_123', client_secret: 'cs_secret_123' }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-sub-keep') && init.method === 'PATCH') {
      patches.push(JSON.parse(init.body));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    const result = await createSubscription({
      env: {
        STRIPE_SECRET_KEY: 'sk_test_fake',
        FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount
      },
      user: { uid: 'uid-sub-keep', email: 'pro@example.com' },
      returnUrl: 'https://flashcards.camblu.org/',
      customerId: 'cus_existing_1'
    });
    assert.equal(result.sessionId, 'cs_live_123');
    assert.equal(patches.length, 1);
    assert.equal(patches[0].fields.subscription, undefined);
    assert.equal(patches[0].fields.pendingCheckoutSessionId.stringValue, 'cs_live_123');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker /api/payment/verify blocks unpaid Boleto sessions and one-time anonymous cs_* replay', async () => {
  const keys = await createTestKeyMaterial('kid-verify-replay');
  const originalFetch = globalThis.fetch;
  let sessionPaymentStatus = 'unpaid';
  let processedSessionExists = false;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('api.stripe.com/v1/checkout/sessions/cs_anon_123')) {
      return new Response(JSON.stringify({
        id: 'cs_anon_123',
        mode: 'payment',
        status: 'complete',
        payment_status: sessionPaymentStatus,
        metadata: { type: 'extra_deck' }
      }), { status: 200 });
    }
    if (urlStr.includes('/documents/processed_stripe_sessions/cs_anon_123') && init.method === 'PATCH') {
      if (processedSessionExists) {
        return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
      }
      processedSessionExists = true;
      return new Response(JSON.stringify({}), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr} (${init.method || 'GET'})`);
  };

  try {
    const env = {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount,
      STRIPE_SECRET_KEY: 'sk_test_fake'
    };

    // Unpaid async session must remain pending even if status === 'complete'
    const unpaidRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/payment/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_anon_123' })
    }), env, { waitUntil: () => {} });
    const unpaidJson = await unpaidRes.json();
    assert.equal(unpaidJson.status, 'pending');
    assert.equal(processedSessionExists, false);

    // Once paid, first verification succeeds once; second verification is rejected as alreadyClaimed
    sessionPaymentStatus = 'paid';
    const firstPaidRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/payment/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_anon_123' })
    }), env, { waitUntil: () => {} });
    const firstPaidJson = await firstPaidRes.json();
    assert.equal(firstPaidJson.paid, true);
    assert.equal(firstPaidJson.extraGenerations, 1);

    const replayRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/payment/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: 'cs_anon_123' })
    }), env, { waitUntil: () => {} });
    const replayJson = await replayRes.json();
    assert.equal(replayJson.paid, false);
    assert.equal(replayJson.alreadyClaimed, true);
    assert.equal(replayJson.extraGenerations, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker /api/subscription/cancel returns 502 instead of false 200 when Stripe cancel fails', async () => {
  const keys = await createTestKeyMaterial('kid-cancel-fail');
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [keys.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
      });
    }
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-cancel-err') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({
        fields: {
          subscription: { mapValue: { fields: { provider: { stringValue: 'stripe' }, subscriptionId: { stringValue: 'sub_err_1' }, status: { stringValue: 'active' } } } }
        }
      }), { status: 200 });
    }
    if (urlStr.includes('api.stripe.com/v1/subscriptions/sub_err_1')) {
      return new Response(JSON.stringify({ error: { message: 'Stripe upstream timeout' } }), { status: 500 });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    const token = await keys.signJwt(makeClaims({ sub: 'uid-cancel-err' }));
    const res = await worker.fetch(new Request('https://flashcards.camblu.org/api/subscription/cancel', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    }), {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount,
      STRIPE_SECRET_KEY: 'sk_test_fake'
    }, { waitUntil: () => {} });

    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error, 'stripe_cancel_failed');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker /api/ai/generate returns 400 on malformed JSON, fails closed on Firestore error, refunds quota on Gemini failure, and audits single-part prompt', async () => {
  const keys = await createTestKeyMaterial('kid-gen-refund');
  const originalFetch = globalThis.fetch;
  let firestoreShouldFail = false;
  const userPatches = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = init.method || 'GET';
    if (urlStr.includes('securetoken@system.gserviceaccount.com')) {
      return new Response(JSON.stringify({ keys: [keys.publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' }
      });
    }
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/documents/app_config/pro_whitelist')) {
      return new Response(JSON.stringify({ fields: { emails: { arrayValue: { values: [] } } } }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-refund-1') && method === 'GET') {
      if (firestoreShouldFail) {
        return new Response('Firestore outage', { status: 503 });
      }
      return new Response(JSON.stringify({
        updateTime: '2026-12-01T12:00:00Z',
        fields: {
          email: { stringValue: 'user@example.com' },
          freeAiDeckUsed: { booleanValue: false }
        }
      }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-refund-1') && method === 'PATCH') {
      userPatches.push(JSON.parse(init.body));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.includes('/api/clube/status')) {
      return new Response(JSON.stringify({ active: false, tier: 'none', tierCode: 0 }), { status: 200 });
    }
    if (new URL(urlStr).hostname === 'generativelanguage.googleapis.com') {
      return new Response('Gemini overload', { status: 503 });
    }
    throw new Error(`Unexpected fetch: ${urlStr} (${method})`);
  };

  try {
    const env = {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount,
      GEMINI_API_KEY: 'fake-key'
    };
    const token = await keys.signJwt(makeClaims({ sub: 'uid-refund-1' }));

    const badJsonRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: '{bad json'
    }), env, { waitUntil: () => {} });
    assert.equal(badJsonRes.status, 400);

    firestoreShouldFail = true;
    const failClosedRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ isNewDeck: true, contents: [{ role: 'user', parts: [{ text: 'Prompt' }] }] })
    }), env, { waitUntil: () => {} });
    assert.equal(failClosedRes.status, 503);

    firestoreShouldFail = false;
    const geminiFailRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ isNewDeck: true, stream: false, contents: [{ role: 'user', parts: [{ text: 'Single part topic' }] }] })
    }), env, { waitUntil: () => {} });
    assert.equal(geminiFailRes.status, 502);
    const trialPatches = userPatches.filter(p => p.fields && 'freeAiDeckUsed' in p.fields);
    assert.equal(trialPatches.length, 2);
    assert.equal(trialPatches[0].fields.freeAiDeckUsed.booleanValue, true);
    assert.equal(trialPatches[1].fields.freeAiDeckUsed.booleanValue, false);

    // Single-part prompt still passes material parts to auditMaterialCoverageWithFlashLite
    const auditBodies = [];
    const singlePartRes = await callGeminiWithCoverageAudit({
      model: 'gemini-flash-latest',
      contents: [{ role: 'user', parts: [{ text: 'Single material prompt' }] }],
      apiKey: 'test-key',
      keepaliveIntervalMs: 0,
      fetchImpl: async (url, init) => {
        const parsed = JSON.parse(init.body);
        auditBodies.push(parsed);
        if (auditBodies.length === 1) {
          const enc = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              c.enqueue(enc.encode('data: {"candidates":[{"content":{"parts":[{"text":"[{\\"type\\":\\"open\\",\\"description\\":\\"Q\\",\\"answer\\":\\"A\\"}]"}]}}]}\n\n'));
              c.enqueue(enc.encode('data: [DONE]\n\n'));
              c.close();
            }
          });
          return new Response(stream, { status: 200 });
        }
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"sufficient":true,"missing_topics":[]}' }] } }] }), { status: 200 });
      }
    });
    await singlePartRes.text();
    assert.equal(auditBodies.length, 2);
    assert.equal(auditBodies[1].contents[0].parts[0].text, 'Single material prompt');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker /api/v1/stats rejects rotated old API key without self-healing resurrection', async () => {
  const keys = await createTestKeyMaterial('kid-apikey-rot');
  const originalFetch = globalThis.fetch;
  const oldKey = 'fc_live_11111111111111111111111111111111';
  const currentHash = await sha256Hex('fc_live_22222222222222222222222222222222');
  const oldHash = await sha256Hex(oldKey);
  const writesAttempted = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = init.method || 'GET';
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes(`/documents/api_keys/${oldHash}`)) {
      return new Response(JSON.stringify({ fields: { uid: { stringValue: 'uid-rot-1' } } }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-rot-1') && method === 'GET') {
      return new Response(JSON.stringify({ fields: { apiKeyHash: { stringValue: currentHash } } }), { status: 200 });
    }
    if (urlStr.includes('/documents/api_keys/') && method === 'PATCH') {
      writesAttempted.push(urlStr);
      return new Response(JSON.stringify({}), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr} (${method})`);
  };

  try {
    const res = await worker.fetch(new Request('https://flashcards.camblu.org/api/v1/stats', {
      method: 'GET',
      headers: { 'X-API-Key': oldKey }
    }), {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount
    }, { waitUntil: () => {} });

    assert.equal(res.status, 401);
    assert.equal(writesAttempted.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker /api/ai/generate enforces Cloudflare Turnstile and per-IP rate limiting on unauthenticated free trials', async () => {
  const originalFetch = globalThis.fetch;
  let geminiCalls = 0;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      const bodyStr = String(init.body || '');
      const ok = bodyStr.includes('response=valid-turnstile-token-123');
      return new Response(JSON.stringify({ success: ok }), { status: 200 });
    }
    if (new URL(urlStr).hostname === 'generativelanguage.googleapis.com') {
      geminiCalls += 1;
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '[{"type":"open","description":"Q","answer":"A"}]' }] } }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    const envWithTurnstile = {
      GEMINI_API_KEY: 'fake-key',
      TURNSTILE_SECRET_KEY: 'turnstile-secret-xyz',
      TRIAL_RATE_LIMIT_MAX: '2'
    };

    const missingTokRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
      body: JSON.stringify({ isNewDeck: true, stream: false, contents: [{ role: 'user', parts: [{ text: 'Topic' }] }] })
    }), envWithTurnstile, { waitUntil: () => {} });
    assert.equal(missingTokRes.status, 403);
    assert.equal((await missingTokRes.json()).error, 'turnstile_required');

    const badTokRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.10',
        'X-Turnstile-Token': 'bad-turnstile-token-value'
      },
      body: JSON.stringify({ isNewDeck: true, stream: false, contents: [{ role: 'user', parts: [{ text: 'Topic' }] }] })
    }), envWithTurnstile, { waitUntil: () => {} });
    assert.equal(badTokRes.status, 403);
    assert.equal((await badTokRes.json()).error, 'turnstile_failed');

    // Rate limit hits after 2 requests from same IP (198.51.100.10 used 2 already)
    const rateLimitedRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.10',
        'X-Turnstile-Token': 'valid-turnstile-token-123'
      },
      body: JSON.stringify({ isNewDeck: true, stream: false, contents: [{ role: 'user', parts: [{ text: 'Topic' }] }] })
    }), envWithTurnstile, { waitUntil: () => {} });
    assert.equal(rateLimitedRes.status, 429);
    assert.equal((await rateLimitedRes.json()).error, 'rate_limit_exceeded');
    assert.ok(Number(rateLimitedRes.headers.get('Retry-After')) > 0);

    // Distinct IP with valid Turnstile token passes cleanly
    const validRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.99'
      },
      body: JSON.stringify({
        isNewDeck: true,
        stream: false,
        turnstileToken: 'valid-turnstile-token-123',
        contents: [{ role: 'user', parts: [{ text: 'Topic' }] }]
      })
    }), envWithTurnstile, { waitUntil: () => {} });
    assert.equal(validRes.status, 200);
    assert.equal(geminiCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createSubscription supports pro_18m one-time R$ 67 BRL checkout with addMonthsIso safe rollover', async () => {
  assert.equal(addMonthsIso('2024-08-31T12:00:00.000Z', 18), '2026-02-28T12:00:00.000Z');
  assert.equal(addMonthsIso('2026-01-15T10:00:00.000Z', 18), '2027-07-15T10:00:00.000Z');

  const keys = await createTestKeyMaterial('kid-stripe-18m');
  const originalFetch = globalThis.fetch;
  let capturedStripeBody = '';
  const patches = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('api.stripe.com/v1/checkout/sessions')) {
      capturedStripeBody = String(init.body || '');
      return new Response(JSON.stringify({ id: 'cs_18m_123', client_secret: 'cs_18m_secret' }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-18m') && init.method === 'PATCH') {
      patches.push(JSON.parse(init.body));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    const result = await createSubscription({
      env: {
        STRIPE_SECRET_KEY: 'sk_test_fake',
        FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount
      },
      user: { uid: 'uid-18m', email: 'pix@example.com' },
      returnUrl: 'https://flashcards.camblu.org/?session_id={CHECKOUT_SESSION_ID}',
      plan: 'pro_18m'
    });
    assert.equal(result.sessionId, 'cs_18m_123');
    assert.equal(result.plan, 'pro_18m');

    const params = new URLSearchParams(capturedStripeBody);
    assert.equal(params.get('mode'), 'payment');
    assert.equal(params.get('ui_mode'), 'form');
    assert.equal(params.get('line_items[0][price_data][currency]'), 'brl');
    assert.equal(params.get('line_items[0][price_data][unit_amount]'), '6700');
    assert.equal(params.get('metadata[plan]'), 'pro_18m');
    assert.equal(params.get('payment_intent_data[metadata][plan]'), 'pro_18m');
    assert.equal(params.get('payment_method_collection'), null);
    assert.equal(params.get('subscription_data[metadata][uid]'), null);

    assert.equal(patches.length, 1);
    assert.equal(patches[0].fields.pendingCheckoutPlan.stringValue, 'pro_18m');
    assert.equal(patches[0].fields.subscription, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pro_18m activates via async Pix webhook idempotently, reports non-recurring details, blocks cancel, and expires cleanly', async () => {
  const keys = await createTestKeyMaterial('kid-18m-flow');
  const originalFetch = globalThis.fetch;
  let processedExists = false;
  let storedSub = null;
  const claimUpdates = [];

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com') {
      return new Response(JSON.stringify({ keys: [keys.publicJwk] }), { status: 200 });
    }
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (urlStr.includes('/documents/processed_stripe_sessions/cs_pix_18m') && init.method === 'PATCH') {
      if (processedExists) {
        return new Response(JSON.stringify({ error: { status: 'ALREADY_EXISTS' } }), { status: 409 });
      }
      processedExists = true;
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-pix-18m') && (!init.method || init.method === 'GET')) {
      return new Response(JSON.stringify({
        fields: {
          email: { stringValue: 'pix@example.com' },
          ...(storedSub ? { subscription: toFirestoreFields({ subscription: storedSub }).subscription } : {})
        }
      }), { status: 200 });
    }
    if (urlStr.includes('/documents/users/uid-pix-18m') && init.method === 'PATCH') {
      const parsed = JSON.parse(init.body);
      if (parsed.fields?.subscription) {
        storedSub = fromFirestoreFields(parsed.fields).subscription;
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }
    const { hostname, pathname } = new URL(urlStr);
    if (hostname === 'identitytoolkit.googleapis.com' && pathname.includes('accounts:update')) {
      claimUpdates.push(JSON.parse(init.body));
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (pathname.includes('/documents/app_config/pro_whitelist')) {
      return new Response(JSON.stringify({ fields: { emails: { arrayValue: { values: [] } } } }), { status: 200 });
    }
    if (hostname === 'southamerica-east1-camblu.cloudfunctions.net' || hostname.endsWith('.camblu.cloudfunctions.net')) {
      return new Response(JSON.stringify({ active: false, tier: 'none', tierCode: 0 }), { status: 200 });
    }
    if (hostname === 'api.stripe.com' && pathname.includes('/v1/checkout/sessions/cs_pix_18m')) {
      return new Response(JSON.stringify({
        id: 'cs_pix_18m',
        mode: 'payment',
        status: 'complete',
        payment_status: 'paid',
        client_reference_id: 'uid-pix-18m',
        customer: 'cus_pix_1',
        payment_intent: 'pi_pix_1',
        metadata: { uid: 'uid-pix-18m', type: 'pro_18m', plan: 'pro_18m' }
      }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${urlStr} (${init.method || 'GET'})`);
  };

  try {
    const env = {
      FIREBASE_PROJECT_ID: PROJECT_ID,
      FIREBASE_SERVICE_ACCOUNT_OBJ: keys.serviceAccount,
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_18m'
    };

    const payload = JSON.stringify({
      id: 'evt_pix_18m',
      type: 'checkout.session.async_payment_succeeded',
      data: {
        object: {
          id: 'cs_pix_18m',
          mode: 'payment',
          status: 'complete',
          payment_status: 'paid',
          client_reference_id: 'uid-pix-18m',
          customer: 'cus_pix_1',
          payment_intent: 'pi_pix_1',
          metadata: { uid: 'uid-pix-18m', type: 'pro_18m', plan: 'pro_18m' }
        }
      }
    });
    const stripe = new Stripe('sk_test_fake', { apiVersion: '2026-03-25.dahlia' });
    const sig = await stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: env.STRIPE_WEBHOOK_SECRET
    });

    const webhookRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/webhook/stripe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': sig },
      body: payload
    }), env, { waitUntil: () => {} });
    assert.equal(webhookRes.status, 200);
    assert.equal(storedSub?.plan, 'pro_18m');
    assert.equal(storedSub?.billingType, 'one_time');
    assert.equal(storedSub?.status, 'active');
    assert.ok(storedSub?.validUntil);
    const firstValidUntil = storedSub.validUntil;

    const idToken = await keys.signJwt(makeClaims({ sub: 'uid-pix-18m', email: 'pix@example.com', pro: true }));

    // Re-verifying the same session must be idempotent and NOT add another 18 months
    const verifyRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/payment/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ session_id: 'cs_pix_18m' })
    }), env, { waitUntil: () => {} });
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.isPro, true);
    assert.equal(verifyJson.plan, 'pro_18m');
    assert.equal(verifyJson.billingType, 'one_time');
    assert.equal(storedSub.validUntil, firstValidUntil);

    // Subscription details returns non-recurring info without hitting Stripe subscriptions API
    const detailsRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/subscription/details', {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` }
    }), env, { waitUntil: () => {} });
    const detailsJson = await detailsRes.json();
    assert.equal(detailsRes.status, 200);
    assert.equal(detailsJson.isPro, true);
    assert.equal(detailsJson.isRecurring, false);
    assert.equal(detailsJson.billingType, 'one_time');
    assert.equal(detailsJson.plan, 'pro_18m');

    // Cancel returns 400 non_recurring_plan
    const cancelRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/subscription/cancel', {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` }
    }), env, { waitUntil: () => {} });
    assert.equal(cancelRes.status, 400);
    assert.equal((await cancelRes.json()).error, 'non_recurring_plan');

    // Entitlement check after 18 months expire revokes Pro even if JWT claim is stale true
    const afterExpiryMs = Date.parse(firstValidUntil) + 60_000;
    const expiredEntitlement = await resolveUserEntitlement({
      env,
      serviceAccount: keys.serviceAccount,
      user: { uid: 'uid-pix-18m', email: 'pix@example.com', emailVerified: true, signInProvider: 'google.com', pro: true },
      userDoc: { email: 'pix@example.com', subscription: storedSub },
      refreshLive: true,
      syncClaim: true,
      lifetimeEmails: [],
      setProClaimFn: async (_sa, _uid, isPro) => { claimUpdates.push({ isPro }); },
      updateUserDocFn: async (_sa, _uid, patch) => { if (patch.subscription) storedSub = patch.subscription; },
      fetchImpl: async () => new Response(JSON.stringify({ active: false, tier: 'none', tierCode: 0 }), { status: 200 }),
      nowMs: afterExpiryMs
    });
    assert.equal(expiredEntitlement.isPro, false);
    assert.equal(storedSub.status, 'expired');
    assert.equal(claimUpdates.at(-1)?.isPro, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Firestore OCC handles HTTP 400 FAILED_PRECONDITION, DELETE_FIELD omits field value, and /api/ai/generate blocks spoofed fileUri', async () => {
  const keys = await createTestKeyMaterial('kid-sec-audit-fixes');
  const originalFetch = globalThis.fetch;
  let capturedPatchUrl = '';
  let capturedPatchBody = null;

  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    const { hostname, pathname } = new URL(urlStr);
    if (urlStr === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'admin-tok', expires_in: 3600 }), { status: 200 });
    }
    if (hostname === 'firestore.googleapis.com' && pathname.includes('/documents/users/uid-del-field') && init.method === 'PATCH') {
      capturedPatchUrl = urlStr;
      capturedPatchBody = JSON.parse(init.body);
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (hostname === 'firestore.googleapis.com' && pathname.includes('/documents/users/uid-occ-400') && init.method === 'PATCH') {
      return new Response(JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'updateTime mismatch' } }), { status: 400 });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  };

  try {
    // 1. DELETE_FIELD includes key in updateMask.fieldPaths without writing nullValue
    await updateUserDocument(keys.serviceAccount, 'uid-del-field', { stats: DELETE_FIELD, lastSyncedAt: 123 });
    assert.equal(capturedPatchUrl.includes('updateMask.fieldPaths=stats'), true);
    assert.equal('stats' in (capturedPatchBody.fields || {}), false);
    assert.equal(capturedPatchBody.fields.lastSyncedAt.integerValue, '123');

    // 2. HTTP 400 FAILED_PRECONDITION maps to err.code === 'CONFLICT'
    await assert.rejects(
      () => updateUserDocument(keys.serviceAccount, 'uid-occ-400', { extraGenerations: 2 }, { updateTime: '2026-01-01T00:00:00Z' }),
      (err) => err?.code === 'CONFLICT'
    );

    // 3. Spoofed fileData.fileUri is rejected with 400 before Gemini call
    const spoofRes = await worker.fetch(new Request('https://flashcards.camblu.org/api/ai/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.55' },
      body: JSON.stringify({
        isNewDeck: true,
        stream: false,
        contents: [{
          role: 'user',
          parts: [{ fileData: { fileUri: 'https://evil.example/?generativelanguage.googleapis.com', mimeType: 'video/mp4' } }]
        }]
      })
    }), { GEMINI_API_KEY: 'fake-key' }, { waitUntil: () => {} });
    assert.equal(spoofRes.status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
