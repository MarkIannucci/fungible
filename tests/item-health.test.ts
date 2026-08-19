import { describe, it, expect } from 'vitest';
import {
  itemHealthState, describeItemHealth, unavailableHealth, STALE_AFTER_MS, type ItemHealth,
} from '../core/item-health.js';

const NOW = Date.parse('2026-08-18T12:00:00Z');
const hoursAgo = (n: number) => NOW - n * 60 * 60 * 1000;

/** A healthy item, overridable per test. */
function health(over: Partial<ItemHealth> = {}): ItemHealth {
  return {
    itemId: 'item-1',
    state: 'ok',
    lastSuccessfulUpdate: hoursAgo(2),
    lastFailedUpdate: null,
    lastWebhookAt: null,
    lastWebhookCode: null,
    errorCode: null,
    errorMessage: null,
    updateType: 'background',
    consentExpiresAt: null,
    fetchError: null,
    ...over,
  };
}

describe('itemHealthState', () => {
  it('calls a recent successful update ok', () => {
    expect(itemHealthState(health(), NOW)).toBe('ok');
  });

  it('calls a successful update older than the stale window stale', () => {
    const h = health({ lastSuccessfulUpdate: NOW - STALE_AFTER_MS - 1000 });
    expect(itemHealthState(h, NOW)).toBe('stale');
  });

  it('keeps an item ok while it is just inside the stale window', () => {
    const h = health({ lastSuccessfulUpdate: NOW - STALE_AFTER_MS + 1000 });
    expect(itemHealthState(h, NOW)).toBe('ok');
  });

  it('calls a failure newer than the last success degraded', () => {
    const h = health({ lastSuccessfulUpdate: hoursAgo(30), lastFailedUpdate: hoursAgo(2) });
    expect(itemHealthState(h, NOW)).toBe('degraded');
  });

  it('ignores a failure that a later success superseded', () => {
    const h = health({ lastSuccessfulUpdate: hoursAgo(2), lastFailedUpdate: hoursAgo(30) });
    expect(itemHealthState(h, NOW)).toBe('ok');
  });

  it('treats a failure with no success at all as degraded', () => {
    const h = health({ lastSuccessfulUpdate: null, lastFailedUpdate: hoursAgo(2) });
    expect(itemHealthState(h, NOW)).toBe('degraded');
  });

  it('reports unknown when Plaid has recorded no extraction either way', () => {
    const h = health({ lastSuccessfulUpdate: null, lastFailedUpdate: null });
    expect(itemHealthState(h, NOW)).toBe('unknown');
  });

  // The case the whole feature exists for: a link that broke this morning still
  // carries last night's successful update, and would read as healthy on the
  // timestamps alone.
  it('lets a standing item error outrank a recent successful update', () => {
    const h = health({ errorCode: 'ITEM_LOGIN_REQUIRED', lastSuccessfulUpdate: hoursAgo(2) });
    expect(itemHealthState(h, NOW)).toBe('error');
  });

  it('reports unavailable when the health could not be read at all', () => {
    const h = health({ fetchError: 'Plaid is not configured' });
    expect(itemHealthState(h, NOW)).toBe('unavailable');
  });
});

describe('describeItemHealth', () => {
  it('gives ITEM_LOGIN_REQUIRED the actionable wording, not Plaid’s vague one', () => {
    const h = health({
      state: 'error', errorCode: 'ITEM_LOGIN_REQUIRED', errorMessage: 'the login details are no longer valid',
    });
    expect(describeItemHealth(h)).toBe('login required at your bank');
  });

  it('falls back to Plaid’s message for other item errors', () => {
    const h = health({ state: 'error', errorCode: 'INSTITUTION_DOWN', errorMessage: 'the bank is down' });
    expect(describeItemHealth(h)).toBe('the bank is down');
  });

  it('falls back to the bare code when Plaid sent no message', () => {
    const h = health({ state: 'error', errorCode: 'INSTITUTION_DOWN', errorMessage: null });
    expect(describeItemHealth(h)).toBe('INSTITUTION_DOWN');
  });

  it('names when, not just what, for the timestamp-driven states', () => {
    expect(describeItemHealth(health({ state: 'ok' }))).toMatch(/^updated /);
    expect(describeItemHealth(health({ state: 'degraded', lastFailedUpdate: hoursAgo(1) })))
      .toMatch(/^last attempt failed /);
    expect(describeItemHealth(health({ state: 'stale' }))).toMatch(/^no update since /);
  });

  it('surfaces why the health is unavailable', () => {
    expect(describeItemHealth(unavailableHealth('item-1', 'Plaid is not configured')))
      .toBe('Plaid is not configured');
  });
});

describe('unavailableHealth', () => {
  it('fills every field so callers never branch on null', () => {
    const h = unavailableHealth('item-9', 'boom');
    expect(h).toMatchObject({ itemId: 'item-9', state: 'unavailable', fetchError: 'boom' });
    expect(h.lastSuccessfulUpdate).toBeNull();
    expect(h.errorCode).toBeNull();
  });
});
