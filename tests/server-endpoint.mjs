import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { ServerEndpoint } from '../server-endpoint.mts';
import { CdpCommandPublication } from '../cdp-publication.mts';
import { CdpDiagnosticTransport } from '../cdp-provenance.mts';
import { Server } from '../server.js';

const local = 'http://127.0.0.1:8080';
const custom = 'https://my.example.invalid:9443';
assert.equal(new ServerEndpoint().origin, 'https://benai.org');
assert.equal(new ServerEndpoint(custom + '/').origin, custom);
for (const url of ['', null, 'not an address', 'http://example.com', 'file:///app', custom + '/other', custom + '?route=other'])
    assert.throws(() => new ServerEndpoint(url));
const identity = { email: 'lab+test@example.invalid', client_name: 'default', root_dir: '/' };
assert.throws(() => new Server(identity, 'synthetic'));
assert.throws(() => new Server({ ...identity, server_url:custom }, 'synthetic'));
const calls = [];
const endpoint = new ServerEndpoint(custom);
const request = async (url, init) => {
    calls.push({ url, init });
    return new Response('', { status:202 });
};
const producer = { snapshot: () => ({ clientName: 'test' }) };
const diagnostics = new CdpDiagnosticTransport({ endpoint, fetch:request, producer });
const publication = new CdpCommandPublication({ endpoint, fetch:request, diagnostics });
const id = randomUUID();
await publication.execute({ id }, { handle:async () => ({ success:true }) });
assert.ok(calls.some(c => c.url === custom + '/debugger_reply?id=' + id));
assert.ok(calls.some(c => c.url === custom + '/cdp_diagnostic'));
assert.ok(calls.every(c => new URL(c.url).origin === custom && c.init.redirect === 'error'));

const polls = [], replies = [];
globalThis.fetch = async (address, init) => {
    const url = new URL(address);
    const entry = { url, init };
    if (init.method === 'post') {
        replies.push(entry);
        return new Response('');
    }
    polls.push(entry);
    if (polls.length === 1) throw new Error('server not ready');
    if (polls.length === 2) return Response.json([
        { id:'1', command:'screen_shot' }, { id:'2', command:'get_virtual_directory_location' }
    ]);
    return new Promise(() => {});
};
void new Server({ ...identity, server_url:local }, 'synthetic').StartPolling();
for (let n=0; n<100 && polls.length<3; n++) await wait(50);
assert.equal(polls.length, 3);
assert.equal(replies.length, 2);
for (const {url, init} of polls.concat(replies)) {
    assert.equal(url.origin, local);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['X-ChatAblaze-Local'], 'synthetic');
    assert.ok(!url.href.includes('synthetic'));
}
assert.equal(polls[0].url.searchParams.get('id'), identity.email);
assert.equal(polls[0].url.searchParams.get('client_name'), 'default');
assert.equal(JSON.parse(replies[0].init.body).success, false);
assert.equal(JSON.parse(replies[1].init.body).virtual_directory, '/');
console.log('PASS server origins, CDP, headless isolation, no redirect or fallback, Linux tool routing');
process.exit(0);
