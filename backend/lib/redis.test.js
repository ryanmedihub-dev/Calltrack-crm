// Run: node --test lib/redis.test.js   (ioredis stubbed)
const test = require('node:test');
const assert = require('node:assert');

const keys = new Map();
class FakeRedis {
  on(event, fn) { if (event === 'ready') fn(); }
  async set(k, v, _px, _ms, nx) { if (nx && keys.has(k)) return null; keys.set(k, v); return 'OK'; }
  async del(k) { keys.delete(k); }
}
require.cache[require.resolve('ioredis')] = { exports: FakeRedis };
process.env.REDIS_URL = 'redis://stub';
const redis = require('./redis');

test('lock: the second caller waits for the first, and gives up after the ttl', async () => {
  assert.strictEqual(await redis.lock('k', 1000), true);
  const second = redis.lock('k', 1000);
  await redis.del('k');
  assert.strictEqual(await second, true);
  assert.strictEqual(await redis.lock('k', 120), false);
});
