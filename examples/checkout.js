/**
 * Checkout: hold when the buyer enters checkout, confirm after payment,
 * release when the cart is abandoned.
 */

import { ShortError } from 'seller360-site';

import { client, site } from './shop.js';

/** Called when the buyer opens the checkout page. */
export async function enterCheckout(cartId, cartLines) {
  const lines = cartLines.map((l) => ({ row: l.row, quantity: l.quantity }));
  try {
    const answer = await site.holdCheckout(cartId, lines);
    if (answer.observe) return { ok: true }; // Observe mode: nothing was held or refused.
    return { ok: true, expiresAt: answer.expires_at };
  } catch (err) {
    if (err instanceof ShortError) {
      // Show each short line to the buyer; `available` is what can be sold now.
      return { ok: false, short: err.lines.filter((l) => l.why !== '') };
    }
    throw err;
  }
}

/** Called from the payment gateway's callback (it may arrive twice: confirm is idempotent per order). */
export async function paymentSucceeded(cartId, orderNumber, paidLines, amountsInRials) {
  const answer = await site.confirm(cartId, orderNumber, paidLines, amountsInRials);
  const short = answer.lines.filter((l) => l.short);
  if (short.length) console.warn(`Order ${orderNumber} has short lines`, short);
  return answer;
}

/** Called when a cart expires or the buyer empties it. */
export async function abandonCart(cartId) {
  await client.release(cartId);
}
