// Per-value option details (own price, old price, photo) kept in product_options.value_details
// as { "<value>": { price?, compare_at_price?, image_url? } }. The `values` list stays a plain
// string array so every older reader keeps working. Only the first option (by sort order)
// that carries prices sets the unit price; bundles keep their own pack price.
import { badRequest } from './errors.js';

const MAX = 1e9;
const money = (v, strict) => {
  if (v === '' || v == null) return null;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n > MAX || (strict ? n <= 0 : n < 0)) return undefined;
  return Math.round(n * 1000) / 1000;
};
const photo = (v) => {
  if (v === '' || v == null) return null;
  return typeof v === 'string' && v.trim().length <= 1000 && /^https?:\/\/[^\s"'<>]+$/i.test(v.trim()) ? v.trim() : undefined;
};
export const parseValues = (raw) => {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
};
const asObject = (raw) => {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return {}; } }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
};

/** Validated details for an option's values; unknown values and empty entries are dropped. Throws on bad numbers/links. */
export function cleanValueDetails(raw, values) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Détails des options invalides', { code: 'OPTION_DETAILS' });
  const known = new Set(parseValues(values));
  const out = {};
  for (const [value, d] of Object.entries(raw)) {
    if (!known.has(value)) continue;
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw badRequest('Détails des options invalides', { code: 'OPTION_DETAILS' });
    const price = money(d.price, true), compare = money(d.compare_at_price, false), image = photo(d.image_url);
    if (price === undefined) throw badRequest("Le prix d'une option doit être supérieur à 0", { code: 'OPTION_DETAILS' });
    if (compare === undefined) throw badRequest("Le prix barré d'une option doit être positif ou nul", { code: 'OPTION_DETAILS' });
    if (image === undefined) throw badRequest("Photo d'option invalide", { code: 'OPTION_DETAILS' });
    if (price != null && compare && compare <= price) throw badRequest("Le prix barré d'une option doit dépasser son prix", { code: 'OPTION_DETAILS' });
    const clean = {};
    if (price != null) clean.price = price;
    if (compare) clean.compare_at_price = compare;
    if (image) clean.image_url = image;
    if (Object.keys(clean).length) out[value] = clean;
  }
  return out;
}

/** Throws when more than one option of a product carries prices (the price would be ambiguous). */
export function assertOnePricedOption(options) {
  const priced = options.filter((o) => Object.values(asObject(o.value_details ?? o.details)).some((d) => d && d.price != null));
  if (priced.length > 1) throw badRequest('Une seule option peut avoir ses propres prix', { code: 'OPTION_DETAILS' });
}

/** The option that sets the unit price (first by sort order with a priced value), or null. */
export function pricedOption(options) {
  for (const o of options || []) {
    const details = asObject(o.value_details);
    if (Object.values(details).some((d) => d && d.price != null)) return { id: String(o.id), values: parseValues(o.values), details };
  }
  return null;
}

/**
 * Unit price for a single (non-bundle) line. `chosen` maps option id → value; `abPrices`
 * (an A/B variant's option_prices) maps option id → { value: price } and wins over saved prices.
 * Throws OPTION_REQUIRED when the product has a priced option and no valid choice was sent,
 * so leaving the choice out can never buy at the base price.
 */
/**
 * `required: false` (seller-made orders) prices a line without a valid choice at the base price
 * instead of refusing it; the seller sees the quote before confirming. `productId` is reported
 * in the error so the shop can name the line that needs a choice.
 */
export function optionUnitPrice(options, chosen, basePrice, abPrices = null, { required = true, productId = null } = {}) {
  const priced = pricedOption(options);
  const abFor = (optId) => (abPrices && typeof abPrices === 'object' ? abPrices[optId] : null);
  const rule = { required, productId };
  if (!priced) {
    // A variant may give prices to an option the original prices nowhere.
    for (const o of options || []) {
      const ab = abFor(String(o.id));
      if (ab && Object.keys(ab).length) return pick({ id: String(o.id), values: parseValues(o.values), details: {} }, chosen, basePrice, ab, rule);
    }
    return basePrice;
  }
  return pick(priced, chosen, basePrice, abFor(priced.id), rule);
}
function pick(opt, chosen, basePrice, ab, { required, productId }) {
  const value = chosen && typeof chosen === 'object' && !Array.isArray(chosen) ? chosen[opt.id] : undefined;
  if (typeof value !== 'string' || !opt.values.includes(value)) {
    if (!required) return basePrice;
    throw badRequest('Choisissez une option', { code: 'OPTION_REQUIRED', details: productId ? String(productId) : null });
  }
  const fromAb = ab && ab[value] != null ? Number(ab[value]) : null;
  if (fromAb != null && Number.isFinite(fromAb) && fromAb > 0) return String(fromAb);
  const own = opt.details[value]?.price;
  return own != null ? String(own) : basePrice;
}

/** A/B variant option prices: { optionId: { value: price } } checked against the product's options; only differences are kept. */
export function cleanOptionPrices(product, raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Prix des options invalides', { code: 'AB_FIELD' });
  const options = new Map((product?.options || []).map((o) => [String(o.id), o]));
  const out = {};
  for (const [optId, prices] of Object.entries(raw)) {
    const o = options.get(optId);
    if (!o) throw badRequest('Option inconnue', { code: 'AB_FIELD' });
    if (!prices || typeof prices !== 'object' || Array.isArray(prices)) throw badRequest('Prix des options invalides', { code: 'AB_FIELD' });
    const values = parseValues(o.values), details = asObject(o.value_details);
    const diff = {};
    for (const [value, p] of Object.entries(prices)) {
      if (!values.includes(value)) throw badRequest('Option inconnue', { code: 'AB_FIELD' });
      if (p === '' || p == null) continue;
      const n = money(p, true);
      if (n == null || n === undefined) throw badRequest("Le prix d'une option doit être supérieur à 0", { code: 'AB_FIELD' });
      const live = details[value]?.price != null ? Number(details[value].price) : Number(product.price ?? 0);
      if (n !== live) diff[value] = n;
    }
    if (Object.keys(diff).length) out[optId] = diff;
  }
  const keys = Object.keys(out);
  if (keys.length > 1) throw badRequest('Une seule option peut avoir ses propres prix', { code: 'AB_FIELD' });
  const priced = pricedOption(product?.options || []);
  if (keys.length && priced && priced.id !== keys[0]) throw badRequest('Une seule option peut avoir ses propres prix', { code: 'AB_FIELD' });
  return keys.length ? out : null;
}

/** Optional option choice { optionId: value } sent by seller tools; anything malformed is dropped. */
export function cleanChoice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(0, 20)) {
    if (typeof v === 'string' && v.length <= 200 && /^[0-9a-f-]{8,64}$/i.test(k)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}
