/**
 * Money conversion. Seller 360 always speaks integer rials (IRR); a shop may
 * show prices in another unit.
 *
 * @module seller360-site/currency
 */

/** Rials per unit of each shop currency Seller 360 recognises. */
export const CURRENCY_DIVISORS = Object.freeze({ IRR: 1, IRT: 10, IRHR: 1000, IRHT: 10000 });

/**
 * Convert integer rials to the shop's currency with integer division.
 *
 * Rounding: the result is truncated toward zero (rounded down for the
 * non-negative amounts the API sends), e.g. 12,345 rials → 1,234 IRT.
 * `null` stays `null` (it means "clear the price").
 *
 * @param {number|null} rials
 * @param {'IRR'|'IRT'|'IRHR'|'IRHT'} currency
 * @returns {number|null}
 * @throws {RangeError} for an unknown currency or a non-integer amount.
 */
export function toSiteCurrency(rials, currency) {
  if (rials === null || rials === undefined) return null;
  const divisor = CURRENCY_DIVISORS[String(currency).toUpperCase()];
  if (!divisor) throw new RangeError(`seller360: unknown currency ${currency}; use IRR, IRT, IRHR or IRHT.`);
  if (!Number.isSafeInteger(rials)) throw new RangeError('seller360: amounts are integer rials.');
  return (rials - (rials % divisor)) / divisor;
}
