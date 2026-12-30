import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { apiEndpoint, pairedDevice, transferOptions, validChunkSize, webAddress } from '../src/lib/endpoint.ts';

test('Les envois distants exigent HTTPS, sans identifiant dans les préférences', () => {
  assert.equal(apiEndpoint('  https://EXAMPLE.com:443/api// '), 'https://example.com/api');
  assert.equal(apiEndpoint('https://api.example.com:8443/v2'), 'https://api.example.com:8443/v2');
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const local = 'http://' + host + ':3001/api';
    assert.equal(apiEndpoint(local), local);
  }
  for (const invalid of [null, 12, 'http://example.org/api', 'http://localhost.example.org',
    '/api', 'file:///local', 'https://nom@example.org', 'https://example.org/api?test',
    'https://example.org/#test', '  ', 'https://example.org\\path']) {
    assert.equal(apiEndpoint(invalid), null);
  }
  assert.equal(transferOptions.redirect, 'error');
  assert.equal(transferOptions.credentials, 'omit');
  assert.equal(transferOptions.referrerPolicy, 'no-referrer');
  assert.equal(transferOptions.cache, 'no-store');
  assert.equal(webAddress('file:///test'), null);
  assert.equal(webAddress('https://example.com/?id=123')?.href, 'https://example.com/?id=123');
});

test('Une ancienne association reste liée à la même adresse après migration', () => {
  const apiBaseUrl = 'https://example.org/api';
  const old = { deviceId: 'demo', publicKey: 'example' };
  const expected = { ...old, apiBaseUrl };
  const current = pairedDevice(old, apiBaseUrl);
  assert.deepEqual(current, expected);
  assert.deepEqual(pairedDevice(current, apiBaseUrl), expected);
  assert.equal(pairedDevice(current, 'https://other.example.org/api'), null);
  assert.equal(pairedDevice(current, 'https://example.org/other'), null);
  assert.equal(pairedDevice(old, 'http://example.org/api'), null);
  assert.equal(pairedDevice({ ...old, apiBaseUrl: '' }, apiBaseUrl), null);
  assert.equal(pairedDevice({ ...old, deviceId: 3 }, apiBaseUrl), null);
  assert.equal(pairedDevice(null, apiBaseUrl), null);
});

test('La taille de transfert respecte la limite native de 16 Mio', () => {
  for (const n of [1, 8 * 1024 ** 2, 16 * 1024 ** 2]) assert.ok(validChunkSize(n));
  for (const n of [0, -1, 1.5, '2', null, NaN, 16 * 1024 ** 2 + 1]) assert.equal(validChunkSize(n), false);
});
