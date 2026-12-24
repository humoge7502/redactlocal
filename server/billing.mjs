// Billing interface.
//
// There is no payment integration here, and that is the point. This module
// defines the seam a real adapter attaches to and provides a null adapter whose
// every money-moving method refuses. Activation requires all three of:
//
//   1. a configured adapter name (REDACTLOCAL_BILLING_ADAPTER),
//   2. live mode explicitly enabled (REDACTLOCAL_BILLING_LIVE=true),
//   3. a factory supplied by the operator, which is where credentials live.
//
// Without them nothing can charge anyone. A deployment that never configured
// billing gets `enabled: false` and a describe() that says so; it never gets a
// silently-working checkout that takes money.

import { ApiError } from './errors.mjs';

/** The null adapter. Every money-moving method throws; none silently no-ops. */
function nullAdapter() {
  const refuse = () => {
    throw new ApiError('not_implemented',
      'Billing is not configured for this deployment; no payment can be taken');
  };
  return {
    name: 'null',
    live: false,
    createCheckoutSession: refuse,
    createPortalSession: refuse,
    syncSubscription: refuse,
    listInvoices: async () => [],
  };
}

/**
 * Build the billing handle.
 *
 * @param {{adapter?: string|null, liveMode?: boolean, factory?: Function}} config
 *   `factory` maps an adapter name to an implementation. It is absent unless an
 *   operator installs one, which is how this repository ships no vendor SDK and
 *   no credentials.
 */
export function createBilling(config = {}) {
  const { adapter = null, liveMode = false, factory = null } = config;

  if (liveMode && !adapter) {
    throw new Error('billing liveMode is enabled with no adapter configured; refusing to start');
  }

  if (!adapter || !factory) {
    return {
      enabled: false,
      live: false,
      describe() {
        return {
          enabled: false,
          live: false,
          adapter: null,
          note: 'No billing adapter is configured. This deployment cannot take payment.',
        };
      },
      handle: nullAdapter(),
    };
  }

  const handle = factory(adapter, { live: liveMode === true });
  if (!handle || typeof handle.createCheckoutSession !== 'function') {
    throw new Error(`billing adapter ${JSON.stringify(adapter)} did not return a usable handle`);
  }

  return {
    enabled: true,
    live: liveMode === true,
    describe() {
      return {
        enabled: true,
        live: liveMode === true,
        adapter,
        note: liveMode
          ? 'Live billing is enabled. Charges will be real.'
          : 'Billing adapter is configured in test mode.',
      };
    },
    handle,
  };
}
