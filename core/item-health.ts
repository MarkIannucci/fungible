/**
 * Plaid-side health for a linked item — the shape of it, and how to read it.
 * The fetching lives in core/plaid-health.ts; this module stays pure so both
 * UIs can import it directly (the renderer cannot pull in the Plaid SDK).
 *
 * What this is, and why it is not the sync status we already had: everything the
 * Links tab showed before this is *our* side of the pipe.
 * `plaid_items.last_synced_at` is when fungible last called `/transactions/sync`,
 * and the ⚠ badge from core/sync-status.ts is whether that call threw. Neither
 * says anything about the leg that actually breaks — Plaid ↔ your bank. An item
 * whose credentials expired three weeks ago still reports a clean, recent sync
 * here, because `/transactions/sync` keeps returning 200 with an empty change
 * list right up until something asks Plaid how the extraction itself went.
 *
 * That is what the Item Debugger in the Plaid dashboard shows, and what
 * `/item/get` returns:
 *   - `status.transactions.last_successful_update` — when Plaid last actually
 *     reached the bank and pulled transactions. Updated on every successful
 *     connection, whether or not new data came back.
 *   - `status.transactions.last_failed_update` — when Plaid last tried and failed.
 *   - `item.error` — the sticky, item-level reason Plaid has stopped trying
 *     (ITEM_LOGIN_REQUIRED being the one users hit), cleared by update mode.
 */

import { fmtSyncedAt } from './fmt.js';

/** How long since Plaid's last successful extraction before a healthy-looking
 *  item is called stale. Most institutions are pulled at least daily, so three
 *  days is comfortably past "the bank was slow today" without tripping over a
 *  weekend of no updates. */
export const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export type ItemHealthState =
  /** Plaid reports a recent successful extraction and no item error. */
  | 'ok'
  /** No item error, but the last successful extraction is older than STALE_AFTER_MS. */
  | 'stale'
  /** Plaid's most recent attempt failed, and it has not succeeded since. */
  | 'degraded'
  /** Plaid has a standing item error — needs credentials updated, or Plaid's help. */
  | 'error'
  /** Plaid answered, but has never recorded a transactions extraction for this item. */
  | 'unknown'
  /** We could not ask: Plaid unconfigured, item missing locally, or the call failed. */
  | 'unavailable';

export type ItemHealth = {
  itemId: string;
  state: ItemHealthState;
  /** Epoch ms of Plaid's last successful transactions extraction, or null. */
  lastSuccessfulUpdate: number | null;
  /** Epoch ms of Plaid's last failed transactions extraction, or null. */
  lastFailedUpdate: number | null;
  /** Epoch ms of the last webhook Plaid fired for this item, and its code.
   *  fungible has no webhook endpoint, so these are diagnostic only — they say
   *  what Plaid tried to tell us, not what we acted on. */
  lastWebhookAt: number | null;
  lastWebhookCode: string | null;
  /** Standing item error, if any. `errorMessage` prefers Plaid's user-facing
   *  display_message and falls back to the developer-facing error_message. */
  errorCode: string | null;
  errorMessage: string | null;
  /** 'user_present_required' means this item can only update while the user is
   *  in Link — a background sync will never refresh it on its own. */
  updateType: string | null;
  /** Epoch ms when the user's consent expires (EU/UK items; null in the US). */
  consentExpiresAt: number | null;
  /** Why the health could not be read. Set only when state is 'unavailable'. */
  fetchError: string | null;
};

/**
 * Classifies one item from Plaid's raw timestamps and error.
 *
 * Order matters: a standing `item.error` outranks the timestamps, because an
 * item that broke this morning still carries a successful update from last night
 * and would otherwise read as healthy. `now` is injectable so tests can pin it.
 */
export function itemHealthState(
  h: Pick<ItemHealth, 'lastSuccessfulUpdate' | 'lastFailedUpdate' | 'errorCode' | 'fetchError'>,
  now = Date.now(),
): ItemHealthState {
  if (h.fetchError) return 'unavailable';
  if (h.errorCode) return 'error';
  const { lastSuccessfulUpdate: ok, lastFailedUpdate: failed } = h;
  // A failure with nothing newer to overwrite it: Plaid's current view is broken
  // even though no item error was raised (a transient institution outage, say).
  if (failed !== null && (ok === null || failed > ok)) return 'degraded';
  if (ok === null) return 'unknown';
  return now - ok > STALE_AFTER_MS ? 'stale' : 'ok';
}

/** Short label for a health state, shared by the TUI and GUI Links tabs so the
 *  two screens can't drift into describing the same state differently. Carries
 *  the relevant timestamp inline, because "when" is most of what the Item
 *  Debugger is consulted for. */
export function describeItemHealth(h: ItemHealth): string {
  switch (h.state) {
    case 'error':
      // ITEM_LOGIN_REQUIRED is the one users can fix themselves, and Plaid's own
      // display_message for it is vague, so it gets the actionable wording.
      return h.errorCode === 'ITEM_LOGIN_REQUIRED'
        ? 'login required at your bank'
        : (h.errorMessage ?? h.errorCode ?? 'item error');
    case 'degraded':
      return `last attempt failed ${fmtSyncedAt(h.lastFailedUpdate)}`;
    case 'stale':
      return `no update since ${fmtSyncedAt(h.lastSuccessfulUpdate)}`;
    case 'ok':
      return `updated ${fmtSyncedAt(h.lastSuccessfulUpdate)}`;
    case 'unknown':
      return 'no update recorded yet';
    case 'unavailable':
      return h.fetchError ?? 'health unavailable';
  }
}

/** An item we could not ask about, in the same shape as a real answer so callers
 *  never branch on null. */
export function unavailableHealth(itemId: string, fetchError: string): ItemHealth {
  return {
    itemId,
    state: 'unavailable',
    lastSuccessfulUpdate: null,
    lastFailedUpdate: null,
    lastWebhookAt: null,
    lastWebhookCode: null,
    errorCode: null,
    errorMessage: null,
    updateType: null,
    consentExpiresAt: null,
    fetchError,
  };
}
