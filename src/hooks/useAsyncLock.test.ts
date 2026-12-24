import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AsyncLockController,
  createIdempotencyKey,
  formatApiError,
} from './useAsyncLock';

describe('Frontend Async Lock & Idempotency Guards', () => {
  it('blocks rapid double-clicks on the same action key while in-flight', async () => {
    const lock = new AsyncLockController();
    let executions = 0;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = lock.run('submit-payment', async () => {
      executions += 1;
      await firstGate;
      return 'ok-1';
    });

    // Second rapid click while first is in-flight MUST be ignored synchronously
    assert.equal(lock.isLocked('submit-payment'), true);
    const p2 = await lock.run('submit-payment', async () => {
      executions += 1;
      return 'ok-2';
    });
    assert.equal(p2.executed, false);

    // Independent entity key can still proceed concurrently
    const pOther = await lock.run('approve-payment:2', async () => 'other-ok');
    assert.equal(pOther.executed, true);
    assert.equal(pOther.value, 'other-ok');

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.executed, true);
    assert.equal(r1.value, 'ok-1');
    assert.equal(r1.stale, false);
    assert.equal(executions, 1);
    assert.equal(lock.isLocked('submit-payment'), false);
  });

  it('aborts previous request and marks out-of-order response as stale when abortPrevious=true', async () => {
    const lock = new AsyncLockController();
    let resolveFirst!: (v: string) => void;
    const firstPromise = lock.run(
      'search-tenants',
      async () => new Promise<string>((r) => { resolveFirst = r; }),
      { abortPrevious: true },
    );

    const secondResult = await lock.run(
      'search-tenants',
      async () => 'fresh-result',
      { abortPrevious: true },
    );
    assert.equal(secondResult.executed, true);
    assert.equal(secondResult.stale, false);
    assert.equal(secondResult.value, 'fresh-result');

    resolveFirst('stale-result');
    const firstResult = await firstPromise;
    assert.equal(firstResult.executed, true);
    assert.equal(firstResult.stale, true);
  });

  it('releases lock cleanly if an async mutation throws', async () => {
    const lock = new AsyncLockController();
    await assert.rejects(
      lock.run('failing-action', async () => {
        throw new Error('HTTP 500');
      }),
      /HTTP 500/,
    );
    assert.equal(lock.isLocked('failing-action'), false);
  });

  it('generates valid Idempotency-Key values and formats 409/429 errors with request_id', () => {
    const key = createIdempotencyKey('pay_submit');
    assert.match(key, /^[A-Za-z0-9._:-]{8,128}$/);

    const err409 = formatApiError(409, 'Payment already verified', 'req-abc-123');
    assert.match(err409, /Conflict \(409\)/);
    assert.match(err409, /Ref: req-abc-123/);

    const err429 = formatApiError(429, '', 'req-rl-456');
    assert.match(err429, /Too many requests/i);
    assert.match(err429, /Ref: req-rl-456/);
  });
});
