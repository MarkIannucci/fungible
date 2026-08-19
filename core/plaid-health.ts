import { getPlaidClient, plaidErrorMessage, isPlaidConfigured } from './plaid.js';
import { db } from './db.js';
import { decryptToken } from './crypto.js';
import { itemHealthState, unavailableHealth, type ItemHealth } from './item-health.js';

/**
 * Reads Plaid's own view of a linked item through `/item/get` — the data the
 * Item Debugger in the Plaid dashboard shows. See core/item-health.ts for what
 * the fields mean and why they are not the same thing as our sync status.
 *
 * `/item/get` is free and unmetered, so callers can fetch it on view. It is
 * still a per-item network round trip, so nothing fetches it during a sync.
 */

/** Reads one item's health from Plaid. Returns an 'unavailable' record rather
 *  than throwing for every expected failure — an unreadable item is a row the
 *  Links tab still has to render, not an error that should take the view down. */
export async function getItemHealth(itemId: string): Promise<ItemHealth> {
  if (!isPlaidConfigured()) return unavailableHealth(itemId, 'Plaid is not configured');

  const res = await db.execute({
    sql: 'SELECT access_token FROM plaid_items WHERE item_id = ?',
    args: [itemId],
  });
  if (res.rows.length === 0) {
    return unavailableHealth(itemId, `No linked institution found for item ${itemId}.`);
  }
  const accessToken = decryptToken((res.rows[0] as unknown as { access_token: string }).access_token);

  try {
    const { data } = await getPlaidClient().itemGet({ access_token: accessToken });
    const status = data.status;
    // `item.error` is the item's standing error, not a request failure:
    // /item/get returns 200 with this populated, which is exactly how an item in
    // ITEM_LOGIN_REQUIRED reports itself.
    const err = data.item.error;
    const health: ItemHealth = {
      itemId,
      state: 'unknown',
      lastSuccessfulUpdate: toEpochMs(status?.transactions?.last_successful_update),
      lastFailedUpdate: toEpochMs(status?.transactions?.last_failed_update),
      lastWebhookAt: toEpochMs(status?.last_webhook?.sent_at),
      lastWebhookCode: status?.last_webhook?.code_sent ?? null,
      errorCode: err?.error_code ?? null,
      errorMessage: err ? (err.display_message || err.error_message || null) : null,
      updateType: data.item.update_type ?? null,
      consentExpiresAt: toEpochMs(data.item.consent_expiration_time),
      fetchError: null,
    };
    return { ...health, state: itemHealthState(health) };
  } catch (err) {
    return unavailableHealth(itemId, plaidErrorMessage(err));
  }
}

/**
 * Reads health for every linked item, or just `itemIds` when given.
 *
 * Requests run in parallel: this is what a Links tab waits on before it can show
 * a status column, and serialising a handful of round trips would make the whole
 * column arrive at the speed of the slowest institution times the item count.
 * Order follows the ids passed in, or institution name for the whole-DB case, so
 * a caller can zip the results against its own rows.
 */
export async function getAllItemHealth(itemIds?: string[]): Promise<ItemHealth[]> {
  let ids = itemIds;
  if (!ids) {
    const res = await db.execute('SELECT item_id FROM plaid_items ORDER BY institution_name, item_id');
    ids = (res.rows as unknown as { item_id: string }[]).map((r) => r.item_id);
  }
  return Promise.all(ids.map((id) => getItemHealth(id)));
}

function toEpochMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}
