// Table access rules — the explicit Node.js re-implementation of the 268 RLS
// policies. Every table in the schema must appear here; anything missing is
// denied by default.
//
// scope:
//   'store'    → row belongs to a store; access = membership in that store
//   'user'     → row belongs to a user;  access = auth.uid() matches
//   'profile'  → profiles table (id = auth.uid())
//   'catalog'  → global reference data, readable by everyone
//   'admin'    → admins only
//   'denied'   → never reachable over REST (secrets, internal tables)
//
// publicRead: storefront tables an anonymous visitor may read when filtered by
// store_id (matching the live "public storefront" policies).
// writePermission: role permission (store_role_permissions key) every REST write
// also requires, so switching a feature off for a role closes generic writes.
// hidden: columns stripped from every REST response (credential material).
// privilegedColumns: columns only the platform may write — a super admin (who is
// authorized before this check) or a server RPC's direct SQL. A shop owner/admin
// or the row's own user is refused, so verification, suspension, plan, billing,
// moderation and credential state cannot be forged over the generic data API.
// (protectedColumns is stricter still: not even a super admin may set those over REST.)

const store = (extra = {}) => ({ scope: 'store', storeColumn: 'store_id', ...extra });
const user = (col = 'user_id', extra = {}) => ({ scope: 'user', userColumn: col, ...extra });
const catalog = (extra = {}) => ({ scope: 'catalog', ...extra });
const admin = (extra = {}) => ({ scope: 'admin', ...extra });
const denied = () => ({ scope: 'denied' });

export const policies = {
  // ── store-scoped operational data ───────────────────────────────────
  activity_log: store({ writeRoles: [] }),
  agent_sessions: denied(),
  store_plan_state: denied(),
  store_plan_usage: denied(),
  store_plan_events: denied(),
  campaigns: store({ writePermission: 'canManageAutomations' }),
  carriers: store({ publicRead: true }),
  categories: store({ publicRead: true, writePermission: 'canManageProducts' }),
  checkout_settings: store({ publicRead: true, writePermission: 'canManageSettings' }),
  clients: store({ writeRoles: ['owner', 'admin', 'manager'], writePermission: 'canManageCustomers', planMaskClients: ['name', 'phone', 'phone2', 'email', 'address', 'city', 'notes'] }),
  // Writes/reads go through permission-checked coupon RPCs; no public enumeration.
  coupons: store({ writeRoles: [] }),
  commerce_notifications: denied(),
  commerce_notification_reads: denied(),
  coupon_redemptions: denied(),
  store_loyalty_settings: denied(),
  store_loyalty_accounts: denied(),
  store_loyalty_ledger: denied(),
  commerce_attempts: denied(),
  // crm_calls duplicates shopper name/phone/notes; the billing lock and the
  // view_customer_data permission must hide it just like orders/clients (lockMask).
  crm_calls: store({ writePermission: 'canManageCustomers', lockMask: ['customer_name', 'phone', 'notes'] }),
  delivery_integration_secrets: denied(),
  // shipment_payload/provider_response carry the shopper's address & phone; mask them
  // under the same customer-data lock as orders so a locked/forbidden caller can't read PII.
  delivery_shipments: store({ writeRoles: ['owner', 'admin', 'manager'], writePermission: 'canManageOrders', lockMask: ['shipment_payload', 'provider_response'] }),
  delivery_tracking_events: store({ writeRoles: ['owner', 'admin', 'manager'], writePermission: 'canManageOrders' }),
  finance_fixed_items: store({ writePermission: 'canViewAnalytics' }),
  invoices: store({ writePermission: 'canManagePayments' }),
  // Per-shop fraud lists; rows without store_id are legacy platform entries (admin only).
  ip_blacklist: store({ writePermission: 'canManageSettings' }),
  phone_blacklist: store({ writePermission: 'canManageSettings' }),
  // quota_blocked / is_test are stamped by the subscription trigger (sub_register_order);
  // a client must never set them, or it could flip a blocked order live or hide an order
  // from quota counting. Not even a super admin writes them over REST.
  orders: store({ writeRoles: ['owner', 'admin', 'manager', 'seller', 'support'], writePermission: 'canManageOrders', planMask: ['client_name', 'client_phone', 'client_phone2', 'address', 'notes', 'confirmation_notes'], protectedColumns: ['quota_blocked', 'is_test'] }), // Public checkout must use validated create_public_order.
  products: store({ publicRead: true, publicHidden: ['cost', 'delivery_cost'], writeRoles: ['owner', 'admin', 'manager', 'seller'], writePermission: 'canManageProducts' }),
  product_bundles: store({ storeColumn: null, parent: { table: 'products', column: 'product_id' }, publicRead: true, writeRoles: ['owner', 'admin', 'manager', 'seller'], writePermission: 'canManageProducts' }),
  product_options: store({ storeColumn: null, parent: { table: 'products', column: 'product_id' }, publicRead: true, writeRoles: ['owner', 'admin', 'manager', 'seller'], writePermission: 'canManageProducts' }),
  product_reviews: store({ storeColumn: null, parent: { table: 'products', column: 'product_id' }, publicRead: true, publicInsert: true, writePermission: 'canManageProducts' }),
  shipments: store({ writePermission: 'canManageOrders' }),
  store_banners: store({ publicRead: true, writePermission: 'canManageSettings' }),
  store_custom_fields: store({ publicRead: true, writePermission: 'canManageSettings' }),
  // Builder draft/published configs: writes ONLY through the builder_* RPCs, which run
  // validateConfig (sanitizes HTML/URLs/colours, enforces limits). Read-only over REST so a
  // generic write can never bypass validation and push raw config live. Members read their own
  // store; super admins read all (AdminThemes).
  store_builder_configs: store({ writeRoles: [] }),
  store_custom_limits: admin(),
  store_delivery_integrations: store({ writeRoles: ['owner', 'admin'], writePermission: 'canManageSettings', hidden: ['credentials_encrypted', 'credentials_iv', 'credentials_version'], privilegedColumns: ['credentials_encrypted', 'credentials_iv', 'credentials_version'] }),
  store_delivery_settings: store({ writeRoles: ['owner', 'admin'], writePermission: 'canManageSettings' }),
  // Store members may read their own store's overrides (live "overrides_select_own_store"); only super admins write.
  store_feature_overrides: store({ writeRoles: [] }),
  store_form_submissions: denied(), // Read only through the staff-checked RPC; submissions only through published forms.
  store_domain_requests: denied(), // Domain ownership and activation only through protected RPCs.
  store_members: store({ writeRoles: ['owner'] }), // Only the owner may grant roles, so admins cannot self-promote.
  store_onboarding_answers: store(),
  store_order_seq: denied(),
  store_pages: store({ publicRead: true, writePermission: 'canManageSettings' }),
  store_payment_integrations: store({
    writeRoles: ['owner', 'admin'],
    writePermission: 'canManagePayments',
    hidden: ['credentials_encrypted', 'credentials_iv', 'credentials_version'],
    // Encrypted secrets are written only by the save-payment-integration function
    // (direct SQL, service role); never settable over the generic data API.
    privilegedColumns: ['credentials_encrypted', 'credentials_iv', 'credentials_version'],
  }),
  store_role_permissions: store({ writeRoles: ['owner'] }),
  store_sales_pages: store({ publicRead: true, writePermission: 'canManageProducts' }),
  store_settings: store({ publicRead: true, writePermission: 'canManageSettings' }),
  store_subscriptions: store({ writeRoles: ['owner'] }),
  store_theme: store({ publicRead: true, writePermission: 'canManageSettings' }),
  store_theme_instances: store({ publicRead: true, writePermission: 'canManageSettings' }),
  store_theme_versions: denied(), // Published-version history: written and restored only through builder_* RPCs.
  store_upsell_offers: store({ publicRead: true, writePermission: 'canManageProducts' }),
  store_usage: store({ writeRoles: [] }),
  store_wallets: store({ writeRoles: [] }),
  // password_hash is set only by rpc/agents.js (validates the hash format and
  // revokes the member's sessions on change); never over the generic data API.
  team_members: store({ writeRoles: ['owner', 'admin'], writePermission: 'canManageTeam', hidden: ['password_hash'], privilegedColumns: ['password_hash'] }),
  transactions: store({ writePermission: 'canManagePayments' }),
  wallet_transactions: store({ writeRoles: [] }),

  // ── store registry ─────────────────────────────────────────────────
  platform_stores: {
    scope: 'store',
    storeColumn: 'id',
    // Creating a store has no store to be a member of yet: ownership comes
    // from user_id, exactly like the live "users create their own store" policy.
    ownerColumn: 'user_id',
    publicRead: true,
    writeRoles: ['owner', 'admin'],
    hidden: ['internal_notes', 'quarantine_reason', 'remediation_action'],
    adminVisible: ['internal_notes', 'quarantine_reason', 'remediation_action'],
    // store_domain is the live routing target: it is set only by the domain RPCs
    // (after DNS + ownership proof) and cleared on disconnect, never written here.
    protectedColumns: ['store_domain'],
    // Suspension/quarantine state, plan & billing figures and the moderation notes
    // are platform-managed. A super admin (AdminStores) sets them and is authorized
    // before this check; a shop owner/admin must never flip their own store active,
    // change its plan or clear a moderation flag over the generic data API.
    privilegedColumns: ['status', 'deleted_at', 'plan_id', 'subscription_plan', 'total_revenue', 'internal_notes', 'quarantine_reason', 'remediation_action'],
    // privilegedColumns blocks WRITES only. For an anonymous storefront read the row is
    // pinned by slug/id, so also strip the owner id, plan/billing figures, activity and the
    // free-form settings blob — the public storefront only needs name/logo/locale/currency
    // (see StorefrontApp) and everything else comes from the get_store_public_* RPCs.
    // publicHidden is applied only when there is no session, so owners/members/admins keep them.
    publicHidden: ['user_id', 'plan_id', 'subscription_plan', 'total_revenue', 'last_activity_at', 'settings'],
  },

  // ── user-scoped ────────────────────────────────────────────────────
  admin_roles: user('user_id', { writeRoles: [] }),
  // Onboarding progress belongs to the USER: the row exists before any store does.
  onboarding_progress: user('user_id', { alsoStore: 'store_id' }),
  onboarding_answers: user(),
  otp_verification_logs: user('user_id', { writeRoles: [] }),
  // Subscription/billing charges (seller → platform): owner-sensitive financial
  // records written only by the server payment functions (service role) and surfaced
  // through billing RPCs. Scope reads to the initiating user (no store-wide member
  // read) and keep them read-only, so a non-owner member or a forged client write
  // can neither see nor touch another's billing history. Mirrors `wallets`.
  payments: user('user_id', { writeRoles: [] }),
  // Balances change only through billing RPCs (credit/debit with ledger), never by their owner.
  wallets: user('user_id', { writeRoles: [] }),
  // A user writes their own name/phone/country, but phone-verification and
  // account-suspension state are trusted by the auth layer (is_phone_verified /
  // is_active_user) and set only by the OTP flow and admin RPCs. Never self-writable.
  profiles: { scope: 'profile', privilegedColumns: ['phone_verified', 'phone_verified_at', 'status', 'suspended_at', 'deleted_at'] },

  // ── global catalogue (read-only for everyone, admin writes) ────────
  currency_rates: catalog(),
  delivery_providers: catalog(),
  delivery_provider_localities: catalog(),
  plans: catalog(),
  plan_limits: catalog(),
  subscription_plans: catalog(),
  theme_definitions: catalog(),
  theme_presets: catalog(),
  platform_settings: catalog(),

  // ── admin-only ─────────────────────────────────────────────────────
  admin_audit_logs: admin(),
  audit_logs: admin(),
  otp_rate_limit_resets: admin(),
  payment_gateway_settings: admin({ hidden: ['api_key', 'api_secret', 'credentials_encrypted', 'credentials_iv'] }),
  phone_settings_audit: admin(),
  // Provider secrets are write-only: admins may save them but never read them back.
  phone_verification_settings: admin({ hidden: ['api_key', 'auth_token', 'verify_service_sid', 'access_token'] }),
  whatsapp_webhook_events: admin(),

  // ── never over REST ────────────────────────────────────────────────
  phone_otp_codes: denied(),
  platform_messaging_settings: denied(),
  auth_otp_codes: denied(),
  ad_match_consents: denied(),
  meta_capi_sent: denied(),
  store_meta_capi: denied(),
  site_visits: denied(),
  store_experiments: denied(),
  store_experiment_variants: denied(),
  store_experiment_exposures: denied(),
  store_experiment_events: denied(),
  order_experiments: denied(),
  api_request_logs: denied(),
  // Messenger & Instagram: page tokens, customer chats and webhook bodies only through rpc/messenger.js.
  store_messenger_connections: denied(),
  store_messenger_oauth: denied(),
  auth_google_handoffs: denied(),
  store_messenger_conversations: denied(),
  store_messenger_messages: denied(),
  store_messenger_webhook_inbox: denied(),
  store_messenger_unsent: denied(),
  store_messenger_notes: denied(),
  store_ai_settings: denied(),
  store_ai_runs: denied(),
  store_audit_events: denied(),
  // Merges and extra contacts bypass per-client masking, so only rpc/clientProfiles.js reads them.
  store_client_merges: denied(),
  store_client_identities: denied(),
  store_marketing_consents: denied(),
  // MCP access tokens are secrets (hashes); managed only via the mcp_* RPCs, never over generic REST.
  mcp_access_tokens: denied(),
};

export function policyFor(table) {
  return Object.prototype.hasOwnProperty.call(policies, table) ? policies[table] : null;
}

/**
 * Register an access rule for a table created after boot (auto-migration).
 * Never overwrites a hand-written rule — declared policies always win.
 */
export function registerPolicy(table, policy, { auto = false } = {}) {
  if (Object.prototype.hasOwnProperty.call(policies, table)) return policies[table];
  policies[table] = { ...policy, autoRegistered: auto };
  return policies[table];
}
