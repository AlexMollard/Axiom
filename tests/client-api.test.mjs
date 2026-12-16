import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getJson } from '../client/src/api.mjs';

test('getJson returns parsed data, surfaces error bodies and survives non-JSON errors', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, '/api/ok');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.cache, 'no-store');
      return new Response(JSON.stringify({ value: 42 }), { status: 200 });
    };
    assert.deepEqual(await getJson('/api/ok'), { value: 42 });

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Vault is busy.' }), { status: 409 });
    await assert.rejects(getJson('/api/busy'), /Vault is busy\./);

    globalThis.fetch = async () => new Response('<html>broken gateway</html>', { status: 502 });
    await assert.rejects(getJson('/api/broken'), /Request failed \(502\)/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
