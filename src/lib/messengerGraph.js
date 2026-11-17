// Meta Graph API calls for Messenger & Instagram. Tokens are passed in the Authorization header or
// POST body, never logged, and provider error text is reduced to safe codes.
import { graphBase, graphErrorCode, OAUTH_SCOPES, PAGE_FIELDS } from './messenger.js';

const http = (...args) => globalThis.fetch(...args); // looked up per call so tests can stub it

export class GraphError extends Error {
  constructor(code, status = 0) { super(code); this.code = code; this.status = status; }
}

async function call(cfg, path, { method = 'GET', token = null, query = {}, body = null } = {}) {
  const url = new URL(`${graphBase(cfg)}${path}`);
  for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, String(v));
  let res, data;
  try {
    res = await http(url.href, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    data = await res.json().catch(() => ({}));
  } catch { throw new GraphError('NETWORK'); }
  if (!res.ok || data?.error) throw new GraphError(graphErrorCode(data?.error), res.status);
  return data;
}

export function loginUrl(cfg, state) {
  const url = new URL(`https://www.facebook.com/${cfg.graphVersion}/dialog/oauth`);
  url.searchParams.set('client_id', cfg.appId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('response_type', 'code');
  if (cfg.loginConfigId) url.searchParams.set('config_id', cfg.loginConfigId);
  else url.searchParams.set('scope', OAUTH_SCOPES.join(','));
  return url.href;
}

/** code → long-lived user token (page tokens derived from it do not expire). */
export async function exchangeCode(cfg, code) {
  const short = await call(cfg, '/oauth/access_token', { query: { client_id: cfg.appId, client_secret: cfg.appSecret, redirect_uri: cfg.redirectUri, code } });
  if (!short.access_token) throw new GraphError('FAILED');
  const long = await call(cfg, '/oauth/access_token', { query: { grant_type: 'fb_exchange_token', client_id: cfg.appId, client_secret: cfg.appSecret, fb_exchange_token: short.access_token } }).catch(() => short);
  return long.access_token || short.access_token;
}

/** Pages the user administers, with their page tokens and linked Instagram professional account. */
export async function listPages(cfg, userToken) {
  const pages = [];
  let after = null;
  for (let i = 0; i < 5; i++) {
    const d = await call(cfg, '/me/accounts', { token: userToken, query: { fields: 'id,name,access_token,tasks,picture{url},instagram_business_account{id,username}', limit: 100, after } });
    for (const p of Array.isArray(d.data) ? d.data : []) {
      if (!p?.id || !p.access_token) continue;
      const tasks = Array.isArray(p.tasks) ? p.tasks : null;
      if (tasks && !tasks.includes('MESSAGING') && !tasks.includes('MANAGE')) continue;
      const ig = p.instagram_business_account;
      pages.push({
        id: String(p.id), name: String(p.name || p.id).slice(0, 200), picture: typeof p.picture?.data?.url === 'string' ? p.picture.data.url : null,
        token: p.access_token, instagram: ig?.id ? { id: String(ig.id), username: String(ig.username || ig.id) } : null,
      });
    }
    after = d.paging?.cursors?.after && d.paging?.next ? d.paging.cursors.after : null;
    if (!after) break;
  }
  return pages;
}

export const subscribePage = (cfg, pageId, pageToken) =>
  call(cfg, `/${encodeURIComponent(pageId)}/subscribed_apps`, { method: 'POST', token: pageToken, query: { subscribed_fields: PAGE_FIELDS.join(',') } });
export const unsubscribePage = (cfg, pageId, pageToken) =>
  call(cfg, `/${encodeURIComponent(pageId)}/subscribed_apps`, { method: 'DELETE', token: pageToken });

/** Returns the Meta message id of the sent reply. */
export async function sendMessage(cfg, pageId, pageToken, body) {
  const d = await call(cfg, `/${encodeURIComponent(pageId)}/messages`, { method: 'POST', token: pageToken, body });
  if (!d.message_id) throw new GraphError('FAILED');
  return String(d.message_id);
}

/** Customer display name/picture (best effort; Meta may refuse for privacy reasons). */
export async function customerProfile(cfg, channel, customerRef, pageToken) {
  const fields = channel === 'instagram' ? 'name,username,profile_pic' : 'first_name,last_name,profile_pic';
  const d = await call(cfg, `/${encodeURIComponent(customerRef)}`, { token: pageToken, query: { fields } });
  const name = channel === 'instagram' ? (d.name || (d.username ? `@${d.username}` : '')) : [d.first_name, d.last_name].filter(Boolean).join(' ');
  return { name: String(name || '').slice(0, 120) || null, picture: typeof d.profile_pic === 'string' && /^https:\/\//.test(d.profile_pic) ? d.profile_pic : null };
}
