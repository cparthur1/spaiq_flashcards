// SPDX-License-Identifier: GPL-2.0-only
/**
 * stripe.js - Stripe Payment Gateway Integration for Cloudflare Worker
 * Provides:
 * 1. Pro Subscriptions (R$ 4,99/mês) & 18-Month Non-Recurring Package (R$ 67,00, Pix & Card)
 * 2. One-time Deck Generations (R$ 0,99 for Pro, R$ 1,49 for Non-Pro)
 * 3. Subscription status verification, retrieval, cancellation & reactivation
 */

import Stripe from 'stripe';
import { getServiceAccount, updateUserDocument } from './firestore.js';

export const PRO_PLAN_MONTHLY = 'pro_monthly';
export const PRO_PLAN_18_MONTHS = 'pro_18m';
export const PRO_18M_UNIT_AMOUNT_CENTS = 6700;
export const PRO_18M_DURATION_MONTHS = 18;

/**
 * Adds calendar months in UTC without day-of-month rollover overflow.
 */
export function addMonthsIso(baseDateInput = new Date(), months = PRO_18M_DURATION_MONTHS) {
  const base = baseDateInput instanceof Date ? new Date(baseDateInput.getTime()) : new Date(baseDateInput);
  const start = Number.isFinite(base.getTime()) ? base : new Date();
  const targetDay = start.getUTCDate();
  const result = new Date(Date.UTC(
    start.getUTCFullYear(),
    start.getUTCMonth() + months,
    1,
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
    start.getUTCMilliseconds()
  ));
  const maxDayInTargetMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(targetDay, maxDayInTargetMonth));
  return result.toISOString();
}

const ALLOWED_RETURN_ORIGINS = new Set([
  'https://flashcards.camblu.org',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
]);

export function sanitizeReturnUrl(rawUrl, preserveQuery = false) {
  const fallback = 'https://flashcards.camblu.org';
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (!ALLOWED_RETURN_ORIGINS.has(parsed.origin)) {
      return fallback;
    }
    if (!preserveQuery) {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

export function getStripeClient(env) {
  if (!env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY não configurada no servidor.');
  }
  return new Stripe(env.STRIPE_SECRET_KEY, {
    apiVersion: '2026-03-25.dahlia',
    httpClient: Stripe.createFetchHttpClient()
  });
}

function resolve18MonthsLineItem(env) {
  const configured = typeof env?.STRIPE_18M_PRICE_ID === 'string' ? env.STRIPE_18M_PRICE_ID.trim() : '';
  if (configured.startsWith('price_') || configured.startsWith('plan_')) {
    return { price: configured, quantity: 1 };
  }
  if (configured.startsWith('prod_')) {
    return {
      price_data: {
        currency: 'brl',
        unit_amount: PRO_18M_UNIT_AMOUNT_CENTS,
        product: configured
      },
      quantity: 1
    };
  }
  return {
    price_data: {
      currency: 'brl',
      unit_amount: PRO_18M_UNIT_AMOUNT_CENTS,
      product_data: {
        name: 'Flashcards Pro — Pacote 18 Meses',
        description: 'Acesso completo ao Flashcards Pro por 18 meses (compra única, sem renovação automática)'
      }
    },
    quantity: 1
  };
}

/**
 * Create Stripe Embedded Checkout Session for Pro Monthly (R$ 4,99/mês) or 18-Month Package (R$ 67,00 one-time, supports Pix)
 */
export async function createSubscription({ env, user, returnUrl, customerId = null, plan = PRO_PLAN_MONTHLY }) {
  const stripe = getStripeClient(env);
  const selectedPlan = plan === PRO_PLAN_18_MONTHS ? PRO_PLAN_18_MONTHS : PRO_PLAN_MONTHLY;
  const isOneTime18m = selectedPlan === PRO_PLAN_18_MONTHS;
  const mode = isOneTime18m ? "payment" : "subscription";
  const safeReturnUrl = sanitizeReturnUrl(returnUrl, true);

  const sessionParams = {
    ui_mode: "form",
    mode,
    billing_address_collection: "auto",
    phone_number_collection: { enabled: false },
    automatic_tax: { enabled: false },
    submit_type: isOneTime18m ? "pay" : "auto",
    integration_identifier: "custom_embedded_web_0001",
    return_url: safeReturnUrl,
    line_items: [
      isOneTime18m
        ? resolve18MonthsLineItem(env)
        : {
            price: env.STRIPE_PRICE_ID || "price_1UWEb0Rynl9tIFFYF2cvZ3RB",
            quantity: 1
          }
    ]
  };

  if (isOneTime18m) {
    // Allow explicit Pix + Card override via env when needed; otherwise Stripe Dynamic Payment Methods automatically surfaces Pix + Card + Wallets in BRL
    if (env?.STRIPE_ENABLE_EXPLICIT_PIX === 'true') {
      sessionParams.payment_method_types = ['card', 'pix'];
    }
  } else {
    sessionParams.saved_payment_method_options = { payment_method_save: "enabled" };
    sessionParams.payment_method_collection = "always";
  }

  if (user) {
    if (customerId && typeof customerId === 'string') {
      sessionParams.customer = customerId;
    } else if (user.email) {
      sessionParams.customer_email = user.email;
    }
    sessionParams.client_reference_id = user.uid;
    sessionParams.metadata = {
      uid: user.uid,
      type: selectedPlan,
      plan: selectedPlan,
      ...(isOneTime18m ? { durationMonths: String(PRO_18M_DURATION_MONTHS) } : {})
    };
    if (isOneTime18m) {
      sessionParams.payment_intent_data = {
        metadata: {
          uid: user.uid,
          type: PRO_PLAN_18_MONTHS,
          plan: PRO_PLAN_18_MONTHS,
          durationMonths: String(PRO_18M_DURATION_MONTHS)
        }
      };
    } else {
      sessionParams.subscription_data = {
        metadata: { uid: user.uid, plan: PRO_PLAN_MONTHLY }
      };
    }
  } else {
    sessionParams.metadata = {
      type: selectedPlan,
      plan: selectedPlan,
      ...(isOneTime18m ? { durationMonths: String(PRO_18M_DURATION_MONTHS) } : {})
    };
  }

  const session = await stripe.checkout.sessions.create(sessionParams);

  if (user) {
    try {
      const serviceAccount = getServiceAccount(env);
      // Store checkout session reference without clobbering any active subscription status
      await updateUserDocument(serviceAccount, user.uid, {
        pendingCheckoutSessionId: session.id,
        pendingCheckoutPlan: selectedPlan,
        pendingCheckoutUpdatedAt: new Date().toISOString()
      });
    } catch (dbErr) {
      console.warn('[Stripe] Falha ao persistir sessão pendente no Firestore:', dbErr.message);
    }
  }

  return { client_secret: session.client_secret, sessionId: session.id, plan: selectedPlan };
}

/**
 * Create Stripe Embedded Checkout Session for Extra Deck Generation
 */
export async function createExtraGenerationPayment({ env, user, isPro, returnUrl, customerId = null }) {
  const stripe = getStripeClient(env);
  const mode = "payment";

  function resolveStripeLineItem(targetId, isProUser) {
    const unitAmount = isProUser ? 99 : 149;
    const cleanId = (targetId && typeof targetId === 'string') ? targetId.trim() : '';

    if (cleanId.startsWith('price_') || cleanId.startsWith('plan_')) {
      return { price: cleanId, quantity: 1 };
    }

    if (cleanId.startsWith('prod_')) {
      return {
        price_data: {
          currency: 'brl',
          unit_amount: unitAmount,
          product: cleanId
        },
        quantity: 1
      };
    }

    return {
      price_data: {
        currency: 'brl',
        unit_amount: unitAmount,
        product_data: {
          name: isProUser ? 'Geração Extra de Baralho Pro (IA)' : 'Geração de Baralho com IA (Avulsa)',
          description: isProUser
            ? '1 geração adicional de baralho com IA para assinante Pro'
            : '1 geração avulsa de baralho com IA de alta precisão'
        }
      },
      quantity: 1
    };
  }

  const proId = env.STRIPE_EXTRA_PRICE_ID_PRO || env.STRIPE_EXTRA_PRICE_ID || "prod_VXJEx9xIR4hKWR";
  const nonProId = env.STRIPE_EXTRA_PRICE_ID_NON_PRO || env.STRIPE_PRICE_NON_PRO || "prod_VYSOFAreE9zDHt";
  const lineItem = resolveStripeLineItem(isPro ? proId : nonProId, isPro);

  const cleanBase = sanitizeReturnUrl(returnUrl, false);
  const sep = cleanBase.includes('?') ? '&' : '?';

  const sessionParams = {
    mode,
    line_items: [lineItem],
    billing_address_collection: "auto",
    submit_type: "auto",
    success_url: `${cleanBase}${sep}session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${cleanBase}${sep}canceled=true`,
  };

  if (user) {
    if (customerId && typeof customerId === 'string') {
      sessionParams.customer = customerId;
    } else if (user.email) {
      sessionParams.customer_email = user.email;
    }
    sessionParams.client_reference_id = user.uid;
    sessionParams.metadata = { uid: user.uid, type: "extra_deck" };
  } else {
    sessionParams.metadata = { type: "extra_deck" };
  }

  const session = await stripe.checkout.sessions.create(sessionParams);
  return { url: session.url, client_secret: session.client_secret, sessionId: session.sessionId || session.id };
}

/**
 * Check if customer has an active or trialing subscription in Stripe by email
 */
export async function checkCustomerProStatusInStripe({ env, email }) {
  if (!email || !env.STRIPE_SECRET_KEY) return { isPro: false };
  try {
    const stripe = getStripeClient(env);
    const customers = await stripe.customers.list({ email: email.toLowerCase().trim(), limit: 10 });
    for (const cust of customers.data || []) {
      const subs = await stripe.subscriptions.list({
        customer: cust.id,
        status: 'all',
        limit: 10
      });
      const activeSub = (subs.data || []).find(s => s.status === 'active' || s.status === 'trialing');
      if (activeSub) {
        return {
          isPro: true,
          customerId: cust.id,
          subscriptionId: activeSub.id,
          status: activeSub.status
        };
      }
    }
  } catch (err) {
    console.warn('[Stripe] Falha ao verificar status por email:', err.message);
  }
  return { isPro: false };
}

/**
 * Delete a Stripe Customer (also cancels remaining subscriptions cleanly)
 */
export async function deleteStripeCustomer({ env, customerId }) {
  if (!customerId || !env.STRIPE_SECRET_KEY) return null;
  const stripe = getStripeClient(env);
  return await stripe.customers.del(customerId);
}

/**
 * Retrieve details of a Stripe Subscription
 */
export async function getSubscriptionDetails({ env, subscriptionId, userDoc }) {
  if (!subscriptionId || !env.STRIPE_SECRET_KEY) return null;
  const stripe = getStripeClient(env);
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const isCanceling = Boolean(sub.cancel_at_period_end || userDoc?.subscription?.cancelAtPeriodEnd);
  const activeUntil = sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString().slice(0, 10) : null;
  return {
    isPro: sub.status === 'active' || sub.status === 'trialing',
    isLifetime: false,
    status: sub.status.toUpperCase(),
    cancelAtPeriodEnd: isCanceling,
    activeUntil: activeUntil || userDoc?.subscription?.cancelAt || null,
    nextDueDate: activeUntil,
    provider: 'stripe',
    storedStatus: userDoc?.subscription?.status || 'inactive'
  };
}

/**
 * Cancel a Stripe Subscription (at period end by default, or immediate)
 */
export async function cancelSubscription({ env, subscriptionId, immediate = false }) {
  if (!subscriptionId || !env.STRIPE_SECRET_KEY) return null;
  const stripe = getStripeClient(env);
  if (immediate) {
    return await stripe.subscriptions.cancel(subscriptionId);
  }
  return await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
}

/**
 * Reactivate a Stripe Subscription that was scheduled to cancel
 */
export async function reactivateSubscription({ env, subscriptionId }) {
  if (!subscriptionId || !env.STRIPE_SECRET_KEY) return null;
  const stripe = getStripeClient(env);
  return await stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: false });
}
