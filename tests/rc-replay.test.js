// Replay protection check for shared/rc.js. Run: node tests/rc-replay.test.js
// Two ends (PC, phone) talk over an in-memory relay that, like an eavesdropper, records every encrypted message.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadArkRC(relay) {
  const ctx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa, Uint8Array, Date, JSON, Math, Number, Map, Promise, console };
  ctx.window = ctx;
  ctx.supabase = {
    createClient: () => ({
      channel: () => {
        const ch = {
          handler: null,
          on(_t, _f, fn) { this.handler = fn; return this; },
          subscribe() {},
          async send({ payload }) { relay.log.push(payload); for (const o of relay.chans) if (o !== ch) o.handler({ payload }); },
        };
        relay.chans.push(ch);
        return ch;
      },
      removeChannel() {},
    }),
  };
  ctx.ARKMAX_CONFIG = { SUPABASE_URL: 'x', SUPABASE_ANON_KEY: 'x' };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/rc.js'), 'utf8'), ctx);
  ctx.ArkRC.init();
  return ctx.ArkRC;
}

(async () => {
  const relay = { chans: [], log: [] };
  const pcRC = loadArkRC(relay);
  const phoneRC = loadArkRC(relay);
  const pair = pcRC.newPairing('PC');
  const typed = [];
  const tick = () => new Promise((r) => setTimeout(r, 50));
  await pcRC.join(pair, { in: (d) => typed.push(d.data) });
  await phoneRC.join(pair, {});

  phoneRC.send(pair.topic, 'in', { id: 1, data: 'ls\r' });
  phoneRC.send(pair.topic, 'in', { id: 1, data: 'whoami\r' });
  await tick();
  assert.deepStrictEqual(typed, ['ls\r', 'whoami\r'], 'normal messages arrive in order');

  // 1. replay a captured message: the PC must ignore it
  const pcLink = pcRC.links.get(pair.topic);
  const deliver = (payload) => relay.chans[0].handler({ payload });
  deliver(relay.log[0]);
  deliver(relay.log[1]);
  await tick();
  assert.deepStrictEqual(typed, ['ls\r', 'whoami\r'], 'replayed messages are dropped');

  // 2. reflect a PC message back to the PC
  pcRC.send(pair.topic, 'in', { id: 1, data: 'reflected\r' });
  await tick();
  deliver(relay.log[relay.log.length - 1]);
  await tick();
  assert.ok(!typed.includes('reflected\r'), 'own messages sent back are dropped');

  // 3. after a PC restart (seen counters lost), an old capture is still refused by its age
  pcLink.seen.clear();
  const realNow = Date.now;
  globalThis.Date.now = () => realNow() + 6 * 60 * 1000; // 6 minutes later
  deliver(relay.log[0]);
  await tick();
  globalThis.Date.now = realNow;
  assert.deepStrictEqual(typed, ['ls\r', 'whoami\r'], 'stale capture is dropped after a restart');

  // 4. old-format messages (no counter) are refused
  assert.strictEqual(pcRC.fresh(pcLink, { e: 'in', d: {} }), false, 'messages without s/n/t are dropped');

  // 5. a new phone session (new sender id) still works
  const phone2 = loadArkRC(relay);
  await phone2.join(pair, {});
  phone2.send(pair.topic, 'in', { id: 1, data: 'pwd\r' });
  await tick();
  assert.deepStrictEqual(typed, ['ls\r', 'whoami\r', 'pwd\r'], 'a reconnected phone is accepted');

  console.log('rc replay protection: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
