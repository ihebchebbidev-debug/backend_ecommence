import test from 'node:test';
import assert from 'node:assert/strict';
import { activeDomainHosts, domainHostsBody, domainSyncTokenValid } from '../src/rpc/domains.js';

// Fake db that returns whatever rows the test gives it, ignoring the SQL.
const db = (rows) => ({ q: async () => rows });

test('apex domains add their www alias; subdomains do not', async () => {
  const hosts = await activeDomainHosts(db([{ domain: 'shop.com' }, { domain: 'store.example.com' }]));
  // store.example.com is a subdomain (example.com root) → no www.store.example.com
  assert.deepEqual(hosts, ['shop.com', 'store.example.com', 'www.shop.com']);
});

test('invalid or reserved names are dropped, output is sorted and de-duplicated', async () => {
  const hosts = await activeDomainHosts(db([
    { domain: 'GOOD.com' },           // normalised to lower case
    { domain: 'good.com' },           // duplicate
    { domain: 'nope' },               // not a FQDN
    { domain: 'x.vercel.app' },       // reserved platform host
    { domain: 'my.e-commence.shop' }, // reserved platform host
  ]));
  assert.deepEqual(hosts, ['good.com', 'www.good.com']);
});

test('no active domains → just the verified empty trailer', async () => {
  assert.equal(domainHostsBody(await activeDomainHosts(db([]))), '# ok 0\n');
});

test('body lists one host per line then a count the script can verify', () => {
  assert.equal(domainHostsBody(['a.com', 'www.a.com']), 'a.com\nwww.a.com\n# ok 2\n');
  // The count must equal the number of host lines the sync script greps.
  const body = domainHostsBody(['a.com', 'b.net', 'www.b.net']);
  const lines = body.trim().split('\n');
  const count = Number(lines.pop().match(/^# ok (\d+)$/)[1]);
  assert.equal(count, lines.length);
});

test('sync token is checked in constant time and refuses when unconfigured', () => {
  assert.equal(domainSyncTokenValid('secret', 'secret'), true);
  assert.equal(domainSyncTokenValid('wrong', 'secret'), false);
  assert.equal(domainSyncTokenValid('secret-plus', 'secret'), false); // different length
  assert.equal(domainSyncTokenValid('', 'secret'), false);
  assert.equal(domainSyncTokenValid('anything', ''), false);          // feature off
  assert.equal(domainSyncTokenValid('anything', undefined), false);
});
