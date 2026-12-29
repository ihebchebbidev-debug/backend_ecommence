// /rest/v1/rpc/:fn — the 62 database functions, re-implemented in Node.js.
//
// Every handler has the signature `(args, ctx) => value` where `value` is the
// exact JSON the Supabase RPC returned:
//   • `Returns: X[]`      → return an array of rows
//   • `Returns: Json`     → return the object/array as-is
//   • `Returns: boolean`  → return a boolean
//   • `Returns: void`     → return null
import express from 'express';
import { asyncHandler, notFound } from '../lib/errors.js';

import authRpc from './auth.js';
import storesRpc from './stores.js';
import ordersRpc from './orders.js';
import agentsRpc from './agents.js';
import clientsRpc from './clients.js';
import clientProfilesRpc from './clientProfiles.js';
import productsRpc from './products.js';
import deliveryRpc from './delivery.js';
import paymentsRpc from './payments.js';
import storefrontRpc from './storefront.js';
import builderRpc from './builder.js';
import billingRpc from './billing.js';
import adminRpc from './admin.js';
import helpersRpc from './helpers.js';
import couponsRpc from './coupons.js';
import notificationsRpc from './notifications.js';
import trackingRpc from './tracking.js';
import sellMoreRpc from './sellMore.js';
import domainsRpc from './domains.js';
import messagingRpc from './messaging.js';
import automationsRpc from './automations.js';
import loyaltyRpc from './loyalty.js';
import marketingRpc from './marketing.js';
import privacyRpc from './privacy.js';
import mobileRpc from './mobile.js';
import mobileOrdersRpc from './mobileOrders.js';
import mobilePushRpc from './mobilePush.js';
import mobileCommerceRpc from './mobileCommerce.js';
import mobileCatalogRpc from './mobileCatalog.js';
import accountRpc from './account.js';
import trafficRpc from './traffic.js';
import experimentsRpc from './experiments.js';
import experimentEventsRpc from './experimentEvents.js';
import messengerRpc from './messenger.js';
import assistantRpc from './assistant.js';
import designRpc from './design.js';
import sellerHelpRpc from './sellerHelp.js';
import analyticsRpc from './analytics.js';
import mcpRpc from './mcp.js';

// Loyalty lives in loyalty.js; only the email marketing RPCs come from marketing.js.
const emailMarketingRpc = Object.fromEntries(Object.entries(marketingRpc).filter(([k]) => k.startsWith('email_')));

export const rpcRegistry = {
  ...authRpc,
  ...storesRpc,
  ...ordersRpc,
  ...agentsRpc,
  ...clientsRpc,
  ...productsRpc,
  ...deliveryRpc,
  ...paymentsRpc,
  ...storefrontRpc,
  ...builderRpc,
  ...domainsRpc,
  ...billingRpc,
  ...adminRpc,
  ...helpersRpc,
  ...couponsRpc,
  ...notificationsRpc,
  ...trackingRpc,
  ...sellMoreRpc,
  ...messagingRpc,
  ...automationsRpc,
  ...loyaltyRpc,
  ...emailMarketingRpc,
  ...privacyRpc,
  ...mobileRpc,
  ...mobileOrdersRpc,
  ...mobilePushRpc,
  ...mobileCommerceRpc,
  ...mobileCatalogRpc,
  ...accountRpc,
  ...trafficRpc,
  ...experimentsRpc,
  ...experimentEventsRpc,
  ...messengerRpc,
  ...assistantRpc,
  ...designRpc,
  ...sellerHelpRpc,
  ...clientProfilesRpc,
  ...analyticsRpc,
  ...mcpRpc,
};

export const rpcRouter = express.Router();

const handle = asyncHandler(async (req, res) => {
  const { fn } = req.params;
  const impl = Object.prototype.hasOwnProperty.call(rpcRegistry, fn) ? rpcRegistry[fn] : null;
  if (!impl) throw notFound(`Could not find the function public.${fn} in the schema cache`, { code: 'PGRST202' });

  const args = req.method === 'GET' ? req.query : req.body || {};
  if (req.ctx && !req.ctx.requestIp) req.ctx.requestIp = req.ip;
  if (req.ctx && !req.ctx.requestHeaders) req.ctx.requestHeaders = req.headers;
  const result = await impl(args, req.ctx);

  // PostgREST returns `null` (not an empty body) for void functions.
  const payload = result === undefined ? null : result;

  if (String(req.headers.accept || '').includes('vnd.pgrst.object')) {
    const row = Array.isArray(payload) ? payload[0] ?? null : payload;
    return res.status(200).json(row);
  }
  return res.status(200).json(payload);
});

rpcRouter.post('/:fn', handle);
rpcRouter.get('/:fn', handle);
