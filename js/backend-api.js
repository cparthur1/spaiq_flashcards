// SPDX-License-Identifier: GPL-2.0-only
/**
 * backend-api.js
 * Client communication layer with Cloudflare Worker Backend
 */

import { getCurrentUserToken } from './firebase-client.js';

export const BACKEND_URL = 'https://flashcards-backend.camblu.workers.dev';

async function fetchWithAuth(endpoint, options = {}) {
  const executeRequest = async (forceRefresh = false) => {
    const token = await getCurrentUserToken(forceRefresh);
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const fetchOpts = { ...options, headers };
    if (!fetchOpts.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(30000);
    }

    return await fetch(`${BACKEND_URL}${endpoint}`, fetchOpts);
  };

  let response = await executeRequest(false);
  if (response.status === 401 && !options._skipAuthRetry) {
    const refreshedToken = await getCurrentUserToken(true);
    if (refreshedToken) {
      response = await executeRequest(true);
    }
  }

  return response;
}

/**
 * Get current user Pro status & monthly quota
 */
export async function getUserStatus() {
  const res = await fetchWithAuth('/api/user/status');
  if (!res.ok) {
    if (res.status === 401) return null;
    throw new Error('Falha ao obter status do usuário');
  }
  return await res.json();
}

/**
 * Create Stripe Checkout Session for Embedded Form (Monthly R$ 4,99/mês or 18-Month Package R$ 67,00)
 */
export async function createCheckoutSession(plan = 'pro_monthly', returnUrl = null) {
  const payload = { plan };
  if (returnUrl) payload.returnUrl = returnUrl;
  const res = await fetchWithAuth('/api/create-checkout-session', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao criar sessão de checkout no Stripe');
  }
  return await res.json();
}

/**
 * Verify payment status with backend and activate Pro
 */
export async function verifyPaymentStatus(sessionId = null) {
  const options = {
    method: 'POST'
  };
  if (sessionId) {
    options.body = JSON.stringify({ session_id: sessionId });
  }
  const res = await fetchWithAuth('/api/payment/verify', options);
  if (!res.ok) {
    return { isPro: false, status: 'unknown' };
  }
  return await res.json();
}

/**
 * Create Stripe Checkout Session for Deck Generation (R$ 1,49 single payment)
 */
export async function createExtraDeckCheckoutSession(returnUrl = null) {
  const options = {
    method: 'POST'
  };
  if (returnUrl) {
    options.body = JSON.stringify({ returnUrl });
  }
  const res = await fetchWithAuth('/api/create-extra-deck-session', options);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao criar sessão para deck extra no Stripe');
  }
  return await res.json();
}

/**
 * Generate Flashcards deck using Backend Gemini Proxy
 */
export async function generateDeckAI({ contents, systemInstruction, generationConfig, onChunk, stream = true }) {
  const res = await fetchWithAuth('/api/ai/generate', {
    method: 'POST',
    body: JSON.stringify({
      contents,
      systemInstruction,
      generationConfig,
      stream
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw err;
  }

  if (stream && onChunk) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulatedText = '';

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const { value } = chunk;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const jsonStr = line.slice(6).trim();
          if (jsonStr === '[DONE]') continue;
          try {
            const parsed = JSON.parse(jsonStr);
            const textChunk = parsed.candidates?.[0]?.content?.parts?.[0]?.text || '';
            if (textChunk) {
              accumulatedText += textChunk;
              onChunk(textChunk, accumulatedText);
            }
          } catch (e) {
            // Ignore parse errors on partial frames
          }
        }
      }
    }
    return accumulatedText;
  }

  return await res.json();
}

/**
 * Tutor AI inquiry during study
 */
export async function askTutorAI(prompt, systemInstruction = null) {
  const res = await fetchWithAuth('/api/ai/tutor', {
    method: 'POST',
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      systemInstruction: systemInstruction ? { parts: [{ text: systemInstruction }] } : undefined
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao consultar Tutor IA');
  }

  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

/**
 * Stats AI cognitive diagnostics
 */
export async function getStatsAIInsights(statsPrompt) {
  const res = await fetchWithAuth('/api/ai/stats', {
    method: 'POST',
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: statsPrompt }] }]
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao gerar análise de estatísticas');
  }

  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

/**
 * Get detailed subscription info from backend / Stripe
 */
export async function getSubscriptionDetails() {
  const res = await fetchWithAuth('/api/subscription/details');
  if (!res.ok) {
    if (res.status === 401) return null;
    throw new Error('Falha ao obter detalhes da assinatura');
  }
  return await res.json();
}

/**
 * Cancel recurring subscription (keeps user account and decks)
 */
export async function cancelSubscriptionOnly() {
  const res = await fetchWithAuth('/api/subscription/cancel', {
    method: 'POST'
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao cancelar assinatura');
  }

  return await res.json();
}

/**
 * Reactivate canceled recurring subscription
 */
export async function reactivateSubscription() {
  const res = await fetchWithAuth('/api/subscription/reactivate', {
    method: 'POST'
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || err.error || 'Erro ao reativar assinatura');
  }

  return await res.json();
}

/**
 * Get user cloud slots, decks, notebook and stats (Admin bypass)
 */
export async function getCloudSlots() {
  const res = await fetchWithAuth('/api/user/slots');
  if (!res.ok) {
    if (res.status === 401) return null;
    throw new Error('Falha ao buscar slots na nuvem');
  }
  return await res.json();
}

/**
 * Save user cloud slots, decks, notebook and stats (Admin bypass)
 */
export async function saveCloudSlots(payload) {
  const res = await fetchWithAuth('/api/user/slots', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Falha ao salvar slots na nuvem');
  }
  return await res.json();
}

/**
 * Cancel Pro Subscription and Permanently Delete User Account & All Data
 */
export async function deleteAccountAndCancelSubscription() {
  const res = await fetchWithAuth('/api/user/delete-account', {
    method: 'POST'
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao cancelar assinatura e excluir conta');
  }

  return await res.json();
}

/**
 * Get user stats API key (exclusive to Pro)
 */
export async function getUserApiKey() {
  const res = await fetchWithAuth('/api/user/api-key');
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      const err = await res.json().catch(() => ({}));
      return { isPro: false, error: err.error || 'forbidden', message: err.message || '' };
    }
    throw new Error('Falha ao obter chave de API');
  }
  return await res.json();
}

/**
 * Generate or regenerate user stats API key (exclusive to Pro)
 */
export async function generateUserApiKey() {
  const res = await fetchWithAuth('/api/user/api-key', {
    method: 'POST'
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao gerar chave de API');
  }
  return await res.json();
}

/**
 * Revoke user stats API key (exclusive to Pro)
 */
export async function revokeUserApiKey() {
  const res = await fetchWithAuth('/api/user/api-key', {
    method: 'DELETE'
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao revogar chave de API');
  }
  return await res.json();
}

/**
 * Test the public Stats API using an API key
 */
export async function testStatsApi(apiKey) {
  const headers = {};
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }
  const tzOffset = new Date().getTimezoneOffset();
  const res = await fetch(`${BACKEND_URL}/api/v1/stats?tz_offset=${encodeURIComponent(String(tzOffset))}`, {
    headers
  });
  const data = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    status: res.status,
    data
  };
}

/**
 * Get user daily goal webhook configuration (exclusive to Pro)
 */
export async function getUserWebhook() {
  const res = await fetchWithAuth('/api/user/webhook');
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { isPro: false, webhookUrl: null };
    throw new Error('Falha ao obter webhook do usuário');
  }
  return await res.json();
}

/**
 * Save user daily goal webhook URL (exclusive to Pro)
 */
export async function saveUserWebhook(webhookUrl) {
  const res = await fetchWithAuth('/api/user/webhook', {
    method: 'POST',
    body: JSON.stringify({ webhookUrl })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || 'Erro ao salvar URL do webhook');
  }
  return await res.json();
}

/**
 * Test user daily goal webhook URL
 */
export async function testUserWebhook(webhookUrl) {
  const res = await fetchWithAuth('/api/user/webhook/test', {
    method: 'POST',
    body: JSON.stringify({ webhookUrl })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || 'Erro ao disparar teste do webhook');
  }
  return data;
}

/**
 * Dispatch daily goal reached event to configured webhook
 */
export async function triggerDailyGoalWebhook({ date, cardsReviewed, dailyGoal }) {
  try {
    const res = await fetchWithAuth('/api/user/webhook/trigger', {
      method: 'POST',
      body: JSON.stringify({ date, cardsReviewed, dailyGoal })
    });
    return await res.json().catch(() => ({}));
  } catch (err) {
    console.warn('[Webhook] Falha ao acionar webhook de meta diária:', err);
    return null;
  }
}

