import fs from 'node:fs';
import path from 'node:path';

const PRICE_FIELDS = ['in', 'out', 'cacheRead', 'cacheWrite'];

/** Seed prices copied from dsh-token-usage DEFAULT_PRICING (USD per 1M tokens). */
export const DEFAULT_PRICING = {
  currency: 'USD',
  models: {
    'deepseek-v4.1-flash': { in: 0.30, out: 1.20, cacheRead: 0.006, cacheWrite: 0, multiplier: 1 },
    'deepseek-flash': { in: 0.30, out: 1.20, cacheRead: 0.006, cacheWrite: 0, multiplier: 1 },
    'MiniMax-M3.1-Flash': { in: 0.15, out: 0.60, cacheRead: 0.015, cacheWrite: 0, multiplier: 1 },
    'MiniMax-M4': { in: 0.80, out: 3.10, cacheRead: 0.05, cacheWrite: 0, multiplier: 1 },
    'glm-5.3': { in: 1.40, out: 4.40, cacheRead: 0.26, cacheWrite: 0, multiplier: 1 },
    'glm-5.3-flash': { in: 0.37, out: 1.25, cacheRead: 0.075, cacheWrite: 0, multiplier: 1 },
    'claude-haiku-5-5': { in: 0.10, out: 0.50, cacheRead: 0.01, cacheWrite: 0.125, multiplier: 1 },
    'gpt-6.2-sol': { in: 2.00, out: 10.00, cacheRead: 0.10, cacheWrite: 2.50, multiplier: 1 },
  },
};

/** Validate and normalize a pricing table. Returns { pricing, error }. */
export function normalizePricing(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pricing: null, error: 'pricing must be a JSON object' };
  }
  const source = raw.models;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { pricing: null, error: 'pricing.models must be an object keyed by model name' };
  }
  const models = {};
  for (const [name, entry] of Object.entries(source)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { pricing: null, error: `models.${name} must be an object` };
    }
    const numbers = {};
    for (const field of PRICE_FIELDS) {
      const value = Number(entry[field] ?? 0);
      if (!Number.isFinite(value) || value < 0) {
        return { pricing: null, error: `models.${name}.${field} must be a number >= 0` };
      }
      numbers[field] = value;
    }
    const multiplier = entry.multiplier === undefined ? 1 : Number(entry.multiplier);
    if (!Number.isFinite(multiplier) || multiplier < 0) {
      return { pricing: null, error: `models.${name}.multiplier must be a number >= 0` };
    }
    models[name] = { ...numbers, multiplier };
  }
  const currency = typeof raw.currency === 'string' && raw.currency.length > 0 ? raw.currency : 'USD';
  return { pricing: { currency, models }, error: null };
}

export function savePricing(pricingPath, pricing) {
  fs.mkdirSync(path.dirname(pricingPath), { recursive: true });
  const tmp = `${pricingPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(pricing, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, pricingPath);
}

/** Read pricing.json; seeds DEFAULT_PRICING on first use. Returns { pricing, error }. */
export function readPricing(pricingPath) {
  let text;
  try {
    text = fs.readFileSync(pricingPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      const seeded = structuredClone(DEFAULT_PRICING);
      savePricing(pricingPath, seeded);
      return { pricing: seeded, error: null };
    }
    return { pricing: { currency: 'USD', models: {} }, error: `cannot read pricing.json: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { pricing: { currency: 'USD', models: {} }, error: `pricing.json is not valid JSON: ${err.message}` };
  }
  const { pricing, error } = normalizePricing(parsed);
  if (pricing === null) return { pricing: { currency: 'USD', models: {} }, error: `pricing.json is invalid: ${error}` };
  return { pricing, error: null };
}

/**
 * Cost of one model's usage totals. Returns null when the model has no price entry.
 * cost = (input*in + output*out + cacheRead*cacheRead + cacheWrite*cacheWrite)/1e6 * multiplier
 */
export function costOf(models, model, totals) {
  const price = models?.[model];
  if (!price) return null;
  const raw = (
    (Number(totals.input) || 0) * price.in +
    (Number(totals.output) || 0) * price.out +
    (Number(totals.cacheRead) || 0) * price.cacheRead +
    (Number(totals.cacheWrite) || 0) * price.cacheWrite
  ) / 1e6;
  return { cost: raw * (price.multiplier ?? 1), costOriginal: raw, multiplier: price.multiplier ?? 1 };
}
