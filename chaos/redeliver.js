'use strict';
// Ridërgon ngjarje TASHMË të përpunuara në delivery.<channel>, si broker që ridorëzon pas rrëzimit.
// Ekzekutohet brenda kontejnerit channel-workers (ka ioredis dhe REDIS_URL):
//   docker compose exec -T -e LAST=100 -e TIMES=10 channel-workers node - < chaos/redeliver.js

const Redis = require('ioredis');

const LAST = Number(process.env.LAST || 100);   // sa dërgime të fundit
const TIMES = Number(process.env.TIMES || 10);  // sa herë ridërgohet secili
const STREAMS = ['delivery.email', 'delivery.sms', 'delivery.push'];

(async () => {
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
  const seen = new Map();
  for (const s of STREAMS) {
    const entries = await redis.xrevrange(s, '+', '-', 'COUNT', LAST * 3);
    for (const [, fields] of entries) {
      const f = {};
      for (let i = 0; i < fields.length; i += 2) f[fields[i]] = fields[i + 1];
      const evt = JSON.parse(f.data);
      if (!evt.redrive && !seen.has(evt.delivery_id)) seen.set(evt.delivery_id, { stream: s, f });
    }
  }
  const picked = [...seen.values()].slice(0, LAST);
  let n = 0;
  for (let t = 0; t < TIMES; t++) {
    const tx = redis.multi();
    for (const { stream, f } of picked) tx.xadd(stream, '*', 'event_id', f.event_id, 'data', f.data);
    await tx.exec();
    n += picked.length;
  }
  console.log(JSON.stringify({ deliveries: picked.length, times: TIMES, redeliveries_injected: n }));
  redis.disconnect();
})().catch((err) => { console.error(err.message); process.exit(1); });
