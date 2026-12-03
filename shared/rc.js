// Remote control over Supabase Realtime, paired by QR code. No accounts.
//
// Pairing: the PC makes a random channel id + a random 256-bit AES key and shows them as a QR code.
// The phone scans it. Every message is AES-GCM encrypted with that key before it leaves the device,
// so Supabase only relays ciphertext. Losing the key = re-pair (Settings > Pairing > Reset).
//
// Replay protection: every message carries, inside the encryption, the sender's random id for this connection (s),
// a counter (n) and the send time (t). A receiver drops a message whose counter is not above the last one it took
// from that sender, one carrying its own sender id (reflected back), and one more than MAX_AGE away from its clock
// (a whole old session replayed after a restart, when the counters it had seen are gone).
//
// Events (inside the encryption):
//   PC -> phone : sessions {host, hostName, agents:[...], sessions:[{id,title,tab,agent,status,cwd,branch,cols,rows,attention,note}]}
//                 out {id,data}   snap {id,data}   notify {id,title,body}
//   phone -> PC : hello {}   in {id,data}   snapreq {id}   create {agent}   close {id}
window.ArkRC = {
  client: null,
  links: new Map(), // topic -> {ch, key, sendQ, recvQ}

  init() {
    const c = window.ARKMAX_CONFIG;
    this.client = supabase.createClient(c.SUPABASE_URL, c.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  },

  // ---------- pairing codes ----------
  newPairing(hostName) {
    const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
    return { topic: hex(rand(16)), key: b64(rand(32)), hostName };
  },
  encode(p) { return ['arkmax1', p.topic, p.key, encodeURIComponent(p.hostName || 'PC')].join('|'); },
  decode(s) {
    const [v, topic, key, name] = String(s || '').trim().split('|');
    if (v !== 'arkmax1' || !/^[0-9a-f]{32}$/.test(topic) || !key) throw new Error('Not an ArkMax pairing code');
    return { topic, key, hostName: decodeURIComponent(name || 'PC') };
  },

  // ---------- channel ----------
  // handlers: {event: fn(data, pair)}; onStatus(status, pair)
  async join(pair, handlers, onStatus) {
    this.leave(pair.topic);
    const key = await crypto.subtle.importKey('raw', unb64(pair.key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const ch = this.client.channel('arkmax:' + pair.topic, { config: { broadcast: { self: false } } });
    const link = { ch, key, sendQ: Promise.resolve(), recvQ: Promise.resolve(), sid: hex(crypto.getRandomValues(new Uint8Array(8))), n: 0, seen: new Map() };
    ch.on('broadcast', { event: 'm' }, ({ payload }) => {
      // decrypt in arrival order so terminal output never reorders
      link.recvQ = link.recvQ.then(async () => {
        try {
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(payload.iv) }, key, unb64(payload.ct));
          const m = JSON.parse(new TextDecoder().decode(plain));
          if (!this.fresh(link, m)) return; // replayed, reflected, stale or old-format: drop
          handlers[m.e] && handlers[m.e](m.d, pair);
        } catch { /* wrong key or tampered: drop */ }
      });
    });
    this.links.set(pair.topic, link);
    ch.subscribe((status) => onStatus && onStatus(status, pair));
  },

  // ponytail: clock window, not a handshake; phone and PC clocks must agree within MAX_AGE (both normally use network time)
  MAX_AGE: 5 * 60 * 1000,
  fresh(link, m, now = Date.now()) {
    if (!m || typeof m.s !== 'string' || !Number.isSafeInteger(m.n) || typeof m.t !== 'number') return false;
    if (m.s === link.sid) return false; // our own message sent back to us
    if (Math.abs(now - m.t) > this.MAX_AGE) return false;
    const last = link.seen.get(m.s);
    if (last && m.n <= last.n) return false;
    link.seen.set(m.s, { n: m.n, t: now });
    for (const [s, v] of link.seen) if (now - v.t > this.MAX_AGE * 2) link.seen.delete(s); // senders gone quiet
    return true;
  },

  leave(topic) {
    const l = this.links.get(topic);
    if (l) { this.client.removeChannel(l.ch); this.links.delete(topic); }
  },

  send(topic, e, d) {
    const l = this.links.get(topic);
    if (!l) return;
    l.sendQ = l.sendQ.then(async () => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const msg = { e, d, s: l.sid, n: ++l.n, t: Date.now() };
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, l.key, new TextEncoder().encode(JSON.stringify(msg)));
      await l.ch.send({ type: 'broadcast', event: 'm', payload: { iv: b64(iv), ct: b64(new Uint8Array(ct)) } });
    }).catch(() => {});
  },
};

function hex(u8) { return [...u8].map((b) => b.toString(16).padStart(2, '0')).join(''); }
function b64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
