import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../core/db.js', async () => {
  const { makeTestDb } = await import('./helpers/makeTestDb.js');
  return { db: await makeTestDb() };
});

vi.mock('../core/plaid.js', () => ({
  getPlaidClient: vi.fn(),
  isPlaidConfigured: vi.fn(() => true),
  plaidErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('../core/crypto.js', () => ({
  decryptToken: (v: string) => `decrypted:${v}`,
  encryptToken: (v: string) => v,
}));

import { db } from '../core/db.js';
import { getPlaidClient, isPlaidConfigured } from '../core/plaid.js';
import { getItemHealth, getAllItemHealth } from '../core/plaid-health.js';

const SUCCESS = '2026-08-18T09:00:00Z';
const FAILURE = '2026-08-18T11:00:00Z';

/** An /item/get response, defaulting to a healthy item. */
function itemGetResponse(over: { status?: unknown; item?: object } = {}) {
  return {
    data: {
      item: {
        item_id: 'item-1',
        institution_id: 'ins_1',
        error: null,
        update_type: 'background',
        consent_expiration_time: null,
        ...over.item,
      },
      status: 'status' in over
        ? over.status
        : { transactions: { last_successful_update: SUCCESS, last_failed_update: null }, last_webhook: null },
    },
  };
}

let itemGet: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await db.execute('DELETE FROM plaid_items');
  await db.execute({
    sql: 'INSERT INTO plaid_items (item_id, access_token, institution_name) VALUES (?, ?, ?)',
    args: ['item-1', 'token-1', 'Test Bank'],
  });
  vi.mocked(isPlaidConfigured).mockReturnValue(true);
  itemGet = vi.fn().mockResolvedValue(itemGetResponse());
  vi.mocked(getPlaidClient).mockReturnValue({ itemGet } as never);
});

afterEach(() => vi.clearAllMocks());

describe('getItemHealth', () => {
  it('reads the item with its decrypted access token', async () => {
    await getItemHealth('item-1');
    expect(itemGet).toHaveBeenCalledWith({ access_token: 'decrypted:token-1' });
  });

  it('maps Plaid’s timestamps to epoch ms and classifies the item', async () => {
    const h = await getItemHealth('item-1');
    expect(h).toMatchObject({
      itemId: 'item-1',
      lastSuccessfulUpdate: Date.parse(SUCCESS),
      lastFailedUpdate: null,
      errorCode: null,
      updateType: 'background',
      fetchError: null,
    });
    // Fixture is hours old in 2026 terms but the suite runs at real "now", so
    // only the non-time-dependent half of the classification is asserted here —
    // the windowing itself is covered in item-health.test.ts.
    expect(['ok', 'stale']).toContain(h.state);
  });

  it('reads a standing item error out of a 200 response', async () => {
    itemGet.mockResolvedValue(itemGetResponse({
      item: {
        error: {
          error_type: 'ITEM_ERROR',
          error_code: 'ITEM_LOGIN_REQUIRED',
          error_message: 'the login details of this item have changed',
          display_message: 'The credentials were updated',
        },
      },
    }));
    const h = await getItemHealth('item-1');
    expect(h.state).toBe('error');
    expect(h.errorCode).toBe('ITEM_LOGIN_REQUIRED');
    // display_message is the user-facing half, so it wins over error_message.
    expect(h.errorMessage).toBe('The credentials were updated');
  });

  it('reports a failed extraction that no success has superseded', async () => {
    itemGet.mockResolvedValue(itemGetResponse({
      status: {
        transactions: { last_successful_update: SUCCESS, last_failed_update: FAILURE },
        last_webhook: { sent_at: FAILURE, code_sent: 'ERROR' },
      },
    }));
    const h = await getItemHealth('item-1');
    expect(h.state).toBe('degraded');
    expect(h.lastFailedUpdate).toBe(Date.parse(FAILURE));
    expect(h.lastWebhookCode).toBe('ERROR');
    expect(h.lastWebhookAt).toBe(Date.parse(FAILURE));
  });

  it('handles an item Plaid has no transactions status for', async () => {
    itemGet.mockResolvedValue(itemGetResponse({ status: null }));
    const h = await getItemHealth('item-1');
    expect(h.state).toBe('unknown');
    expect(h.lastSuccessfulUpdate).toBeNull();
  });

  it('returns an unavailable row instead of throwing when Plaid rejects the call', async () => {
    itemGet.mockRejectedValue(new Error('PRODUCT_NOT_READY'));
    const h = await getItemHealth('item-1');
    expect(h.state).toBe('unavailable');
    expect(h.fetchError).toBe('PRODUCT_NOT_READY');
  });

  it('returns an unavailable row for an item that is not linked locally', async () => {
    const h = await getItemHealth('item-missing');
    expect(h.state).toBe('unavailable');
    expect(h.fetchError).toContain('item-missing');
    expect(itemGet).not.toHaveBeenCalled();
  });

  it('does not call Plaid at all when Plaid is unconfigured', async () => {
    vi.mocked(isPlaidConfigured).mockReturnValue(false);
    const h = await getItemHealth('item-1');
    expect(h.state).toBe('unavailable');
    expect(h.fetchError).toBe('Plaid is not configured');
    expect(getPlaidClient).not.toHaveBeenCalled();
  });
});

describe('getAllItemHealth', () => {
  beforeEach(async () => {
    await db.execute({
      sql: 'INSERT INTO plaid_items (item_id, access_token, institution_name) VALUES (?, ?, ?)',
      args: ['item-2', 'token-2', 'Another Bank'],
    });
  });

  it('reads every linked item when given no ids', async () => {
    const all = await getAllItemHealth();
    // Ordered by institution name: Another Bank before Test Bank.
    expect(all.map((h) => h.itemId)).toEqual(['item-2', 'item-1']);
  });

  it('follows the caller’s order when given ids, so rows can be zipped', async () => {
    const all = await getAllItemHealth(['item-1', 'item-2']);
    expect(all.map((h) => h.itemId)).toEqual(['item-1', 'item-2']);
  });

  it('reports one broken item without failing the rest', async () => {
    itemGet.mockImplementation(({ access_token }: { access_token: string }) =>
      access_token === 'decrypted:token-2'
        ? Promise.reject(new Error('INSTITUTION_DOWN'))
        : Promise.resolve(itemGetResponse()));
    const [one, two] = await getAllItemHealth(['item-1', 'item-2']);
    expect(one.fetchError).toBeNull();
    expect(two.state).toBe('unavailable');
    expect(two.fetchError).toBe('INSTITUTION_DOWN');
  });
});
