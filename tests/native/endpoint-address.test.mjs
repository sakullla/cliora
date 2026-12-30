import assert from 'node:assert/strict';
import { test } from 'node:test';
import { endpointAddress, validConnectionReference } from '../../src/features/settings/endpointAddress.ts';

test('endpoint editor uses the supported transports and only offers safe corrections', () => {
  for (const host of ['localhost', 'gateway.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) {
    assert.equal(endpointAddress('http://' + host + ':5010/acp', 'http').localHttp, true);
    assert.equal(endpointAddress('ws://' + host + '/acp', 'websocket').localHttp, false);
  }
  for (const host of ['localhost.example.org', '127.0.0.1.example.org', '192.0.2.44', '[2001:db8::1]']) {
    assert.deepEqual(endpointAddress('http://' + host + '/acp', 'http'), { issue: 'insecure', correction: 'https://' + host + '/acp' });
  }
  for (const address of ['https://example.org/acp?', 'https://example.org/acp#', 'https://example.org/?token=synthetic']) {
    assert.deepEqual(endpointAddress(address, 'http'), { issue: 'query' });
  }
  assert.deepEqual(endpointAddress('http://user:synthetic@example.org', 'http'), { issue: 'userinfo' });
  assert.deepEqual(endpointAddress('wss://example.org/', 'websocket'), { issue: 'path', correction: 'wss://example.org/acp' });
  assert.deepEqual(endpointAddress('wss://example.org/acp', 'http'), { issue: 'protocol', transport: 'websocket' });
  assert.deepEqual(endpointAddress('https://example.org:4401/acp', 'http'), { host: 'example.org:4401', secure: true, localHttp: false });
});

test('connection reference accepts the UUID formats read by the native application', () => {
  const id = '11111111-aaaa-4bbb-8ccc-222222222222';
  for (const uuid of [id, id.replaceAll('-', ''), '{' + id + '}', 'urn:uuid:' + id]) {
    assert.ok(validConnectionReference('connection-' + uuid));
  }
  for (const value of [id, '', 'connection-abc', 'connection-' + id + 'test']) assert.ok(!validConnectionReference(value));
});
