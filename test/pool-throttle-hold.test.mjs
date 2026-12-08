import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createLanes } from '../lib/pool.mjs';

// Reproduces the stall: 8 lanes of a rate-paced account queued behind a named reset kept sleeping on slots reserved before the
// refusal, and every refusal pushed the next slot further; nothing was sent after the retry time.
test('after the named reset one probe goes out; success resumes pacing; a new 429 waits for its own reset', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    const sent = []; let mode = '429';
    const forward = async (req, cap) => {
      sent.push(Date.now());
      if (mode === '429') cap.writeHead(429, { 'content-type': 'application/json', 'x-pworker-reset-ms': String(5 * 60_000) }), cap.end(JSON.stringify({ error: { type: 'rate_limited', message: 'Reached free model rate limit' } }));
      else cap.writeHead(200, { 'content-type': 'application/json' }), cap.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    };
    const lanes = createLanes({ config: { members: { e: { lanes: 8, rate: { perMinute: 6 }, throttle: true } } }, upstreams: { e: {} }, limiters: {}, forward, now: Date.now, timers: false });
    const m = lanes.get('e');
    const tick = async (ms) => { for (let i = 0; i < ms / 1000; i++) { mock.timers.tick(1000); for (let k = 0; k < 20; k++) await Promise.resolve(); } };
    const worker = async () => {
      for (;;) {
        const r = await lanes.attempt({ headers: {} }, m, '/v1/chat/completions', {}, new AbortController());
        if (lanes.book(m, r, 'default') !== 'throttled') return;
        await new Promise((res) => setTimeout(res, Math.max(1000, lanes.retryAt('e') - Date.now())));
      }
    };
    const done = Array.from({ length: 8 }, () => worker().then(() => 1));
    const t0 = Date.now();
    await tick(2_000);
    assert.equal(sent.length, 1, 'one request, the refusal holds the rest');
    await tick(5 * 60_000 - 3_000); // inside the hold
    assert.equal(sent.length, 1, 'nothing during the hold');
    await tick(10_000); // past the reset: exactly one probe, which is refused again
    assert.equal(sent.length, 2, 'one probe after the reset');
    await tick(5 * 60_000 - 20_000);
    assert.equal(sent.length, 2, 'the new refusal holds for its own named reset');
    mode = '200';
    await tick(40_000); // past the second reset: the probe succeeds, then the pace resumes (6 a minute)
    assert.ok(sent.length >= 3 && sent.length <= 5, `probe then pacing, got ${sent.length}`);
    await tick(3 * 60_000);
    await Promise.all(done);
    assert.equal(sent.length, 2 + 8, 'all 8 lanes eventually answered');
    assert.ok(Date.now() - t0 > 10 * 60_000);
  } finally { mock.timers.reset(); }
});
