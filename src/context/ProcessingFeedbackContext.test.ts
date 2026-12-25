import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ProcessingFeedbackStore } from './ProcessingFeedbackContext';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('ProcessingFeedbackStore (12-Segment Cycle Coordinator)', () => {
  it('keeps overlay open across reference-counted overlapping calls until all resolve', async () => {
    const store = new ProcessingFeedbackStore();

    const t1 = store.show('Saving invoice...', { mode: 'blocking', delayShowMs: 0, minVisibleMs: 10 });
    assert.equal(store.getActiveTaskCount(), 1);
    assert.equal(store.getSnapshot().visible, true);
    assert.equal(store.getSnapshot().status, 'running');
    assert.equal(store.getSnapshot().label, 'Saving invoice...');

    const t2 = store.show('Refreshing ledger...', { mode: 'subtle', delayShowMs: 0, minVisibleMs: 10 });
    assert.equal(store.getActiveTaskCount(), 2);
    // Blocking task retains visual priority over subtle background task
    assert.equal(store.getSnapshot().mode, 'blocking');

    // Finish first task -> second task still keeps overlay active (transitions to subtle)
    store.hide(t1);
    assert.equal(store.getActiveTaskCount(), 1);
    assert.equal(store.getSnapshot().visible, true);
    assert.equal(store.getSnapshot().mode, 'subtle');
    assert.equal(store.getSnapshot().label, 'Refreshing ledger...');

    // Finish second task -> overlay closes cleanly
    store.hide(t2);
    await sleep(30);
    assert.equal(store.getActiveTaskCount(), 0);
    assert.equal(store.getSnapshot().visible, false);
    assert.equal(store.getSnapshot().status, 'idle');
  });

  it('suppresses flicker via delayShowMs when fast promises resolve quickly', async () => {
    const store = new ProcessingFeedbackStore();
    const seenVisibleStates: boolean[] = [];
    store.subscribe(() => {
      seenVisibleStates.push(store.getSnapshot().visible);
    });

    const result = await store.runWithFeedback(
      async () => {
        await sleep(10);
        return 'fast-ok';
      },
      {
        label: 'Opening section...',
        mode: 'subtle',
        delayShowMs: 120,
        minVisibleMs: 50,
      },
    );

    assert.equal(result, 'fast-ok');
    assert.equal(store.getSnapshot().visible, false);
    assert.equal(seenVisibleStates.includes(true), false, 'Fast call should never flash visible');
  });

  it('unlocks cleanly on error, exposes X-Request-ID, and supports retry', async () => {
    const store = new ProcessingFeedbackStore();
    let attempts = 0;

    await assert.rejects(
      () =>
        store.runWithFeedback(
          async () => {
            attempts += 1;
            if (attempts === 1) {
              throw new Error('Conflict (409): stale version [Ref: req-trace-998877]');
            }
            return 'recovered';
          },
          {
            label: 'Recording amendment...',
            mode: 'blocking',
            delayShowMs: 0,
            minVisibleMs: 0,
          },
        ),
      /req-trace-998877/,
    );

    const errSnap = store.getSnapshot();
    assert.equal(errSnap.visible, true);
    assert.equal(errSnap.status, 'error');
    assert.equal(errSnap.requestId, 'req-trace-998877');
    assert.equal(errSnap.allowEscape, true);
    assert.equal(errSnap.canRetry, true);

    // Retry invokes the factory again and succeeds
    await store.retryLast();
    assert.equal(attempts, 2);
    assert.equal(store.getActiveTaskCount(), 0);
    assert.equal(store.getSnapshot().visible, false);
  });

  it('triggers safety timeout cleanly instead of trapping users forever', async () => {
    const store = new ProcessingFeedbackStore();
    store.show('Hung request...', {
      mode: 'blocking',
      delayShowMs: 0,
      timeoutMs: 40,
    });
    assert.equal(store.getSnapshot().status, 'running');

    await sleep(65);
    const snap = store.getSnapshot();
    assert.equal(snap.visible, true);
    assert.equal(snap.status, 'timeout');
    assert.equal(snap.allowEscape, true);
    assert.equal(store.getActiveTaskCount(), 0);

    store.dismiss();
    assert.equal(store.getSnapshot().visible, false);
  });

  it('updates determinate step progress and morphs to success + emits toast', async () => {
    const store = new ProcessingFeedbackStore();
    const toasts: Array<{ type: string; message: string }> = [];

    const p = store.runWithFeedback(
      async () => {
        store.setProgress('Validating workbook...', 50);
        assert.equal(store.getSnapshot().stepText, 'Validating workbook...');
        assert.equal(store.getSnapshot().percent, 50);
        await sleep(15);
        return true;
      },
      {
        label: 'Syncing Excel...',
        mode: 'blocking',
        delayShowMs: 0,
        minVisibleMs: 10,
        successMorphMs: 30,
        successMessage: 'Workbook synced',
      },
      (t) => toasts.push({ type: t.type, message: t.message }),
    );

    const ok = await p;
    assert.equal(ok, true);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'success');
    assert.equal(toasts[0].message, 'Workbook synced');
    assert.equal(store.getSnapshot().status, 'success');

    await sleep(50);
    assert.equal(store.getSnapshot().visible, false);
  });
});
