// Platform (plan billing) Konnect settings: one source for create, callback and test,
// so the same key, wallet and test/live mode are used at every step.
import { normalizeMode } from './storeGateways.js';

export const PLATFORM_GATEWAY_SETTINGS_ID = '00000000-0000-0000-0000-000000000002';
// Providers the platform can take seller-subscription payments with.
export const PLATFORM_SUPPORTED_PROVIDERS = ['konnect', 'flouci'];

// Platform (plan billing) Flouci credentials: one source for create and callback,
// so the same keys and base URL are used to start and to verify a payment. Flouci
// is configured only through the server environment (no per-shop or admin-UI keys).
export function readPlatformFlouci() {
  const appToken = process.env.FLOUCI_APP_TOKEN || '';
  const appSecret = process.env.FLOUCI_APP_SECRET || '';
  const root = String(process.env.FLOUCI_BASE_URL || 'https://developers.flouci.com').replace(/\/+$/, '');
  return { provider: 'flouci', appToken, appSecret, base: `${root}/api/v2` };
}

export async function readPlatformKonnect(ctx) {
  const s = await ctx.q(
    'SELECT provider, api_key, wallet_id, environment FROM public.payment_gateway_settings WHERE id=$1',
    [PLATFORM_GATEWAY_SETTINGS_ID],
  ).then((r) => r[0]).catch(() => null);
  const apiKey = s?.api_key || process.env.KONNECT_API_KEY || '';
  const walletId = s?.wallet_id || process.env.KONNECT_WALLET_ID || '';
  const mode = normalizeMode(s?.environment ?? process.env.KONNECT_MODE ?? '') || 'live';
  const base = mode === 'test' ? 'https://api.sandbox.konnect.network/api/v2' : 'https://api.konnect.network/api/v2';
  return { provider: s?.provider || 'konnect', apiKey, walletId, mode, base };
}
