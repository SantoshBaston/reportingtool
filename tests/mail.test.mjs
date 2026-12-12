import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

// Execute the actual mail service without bundling the Workers-only route adapter.
const source = readFileSync(new URL('../lib/mail.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const mail = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`);
const ORIGIN = 'https://hub.example.com';
const ACCESS = 'provider-access-token-for-tests';
const REFRESH = 'provider-refresh-token-for-tests';
const actor = { id: 'admin', name: 'Test admin', email: 'admin@example.com', role: 'super_admin', status: 'active' };
const config = () => ({ APP_ORIGIN: ORIGIN, MAIL_TOKEN_ENCRYPTION_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'), MICROSOFT_CLIENT_ID: 'ms-test-app', MICROSOFT_CLIENT_SECRET: 'ms-test-secret', MICROSOFT_TENANT_ID: 'organizations', GOOGLE_CLIENT_ID: 'google-test-app', GOOGLE_CLIENT_SECRET: 'google-test-secret' });
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE clients(id TEXT PRIMARY KEY,domain TEXT NOT NULL,status TEXT NOT NULL);
    CREATE TABLE oauth_states(id TEXT PRIMARY KEY,state_hash TEXT UNIQUE NOT NULL,user_id TEXT NOT NULL,client_id TEXT NOT NULL,provider TEXT NOT NULL,verifier_enc TEXT NOT NULL,redirect_uri TEXT NOT NULL,expires_at TEXT NOT NULL,used_at TEXT);
    CREATE TABLE mail_connections(id TEXT PRIMARY KEY,client_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,provider TEXT NOT NULL,mailbox TEXT NOT NULL,status TEXT NOT NULL,access_token_enc TEXT,refresh_token_enc TEXT,expires_at TEXT,last_synced_at TEXT,message_count INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL,UNIQUE(client_id,provider,mailbox));
    CREATE TABLE mail_messages(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,provider_message_id TEXT NOT NULL,sender_domain TEXT NOT NULL,received_at TEXT NOT NULL,has_attachments INTEGER,created_at TEXT NOT NULL,UNIQUE(connection_id,provider_message_id));
    CREATE TABLE idempotency(id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,key TEXT NOT NULL,request_hash TEXT NOT NULL,response_json TEXT NOT NULL,created_at TEXT NOT NULL,guard INTEGER NOT NULL DEFAULT 1 CHECK(guard=1),UNIQUE(actor_id,key));
    INSERT INTO clients VALUES('client-a','example.com','active'),('client-b','another.example','active');
  `);
  function statement(query, args = []) {
    return {
      bind: (...values) => statement(query, values),
      first: async () => sql.prepare(query).get(...args) || null,
      all: async () => ({ results: sql.prepare(query).all(...args), success: true, meta: {} }),
      run: async () => { const result = sql.prepare(query).run(...args); return { success: true, results: [], meta: { changes: Number(result.changes) } }; },
    };
  }
  const db = { prepare: query => statement(query), batch: async statements => {
    sql.exec('BEGIN');
    try { const results = []; for (const item of statements) results.push(await item.run()); sql.exec('COMMIT'); return results; }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  } };
  const audits = [];
  const f = { sql, db, env: config(), audits, services: { audit: async (...entry) => { audits.push(entry); } } };
  t.after(() => sql.close());
  return f;
}
function post(f, operation, input, user = actor, origin = ORIGIN) {
  const body = { idempotencyKey: crypto.randomUUID(), ...input };
  const request = new Request(`${ORIGIN}/api/mail/${operation}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return mail.handleMailRequest(request, [operation], f.db, f.env, user, f.services);
}
function callback(f, provider, state, user = actor, extra = 'code=test-code') {
  return mail.handleMailRequest(new Request(`${ORIGIN}/api/mail/callback/${provider}?state=${encodeURIComponent(state)}&${extra}`), ['callback', provider], f.db, f.env, user, f.services);
}
function microsoftMock(t, options = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(String(input)); calls.push({ url, init });
    if (url.hostname === 'login.microsoftonline.com') return reply({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 3600, scope: 'User.Read Mail.ReadBasic' });
    if (url.pathname === '/v1.0/me') return reply({ mail: options.mailbox || 'account@example.com', userPrincipalName: 'account@example.com' });
    if (url.pathname === '/v1.0/me/messages') {
      if (options.onMessages) await options.onMessages();
      return options.error ? reply({ error: { message: 'provider-private-secret' } }, options.error) : reply({ value: options.messages || [], ...(options.truncated ? { '@odata.nextLink': 'https://graph.microsoft.com/next-page' } : {}) });
    }
    throw new Error(`Unexpected provider endpoint: ${url.origin}${url.pathname}`);
  });
  return calls;
}
async function connectedMicrosoft(f) {
  const started = await post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' });
  assert.equal(started.status, 200);
  const auth = new URL((await started.json()).url);
  const completed = await callback(f, 'microsoft', auth.searchParams.get('state'));
  assert.equal(new URL(completed.headers.get('location')).searchParams.get('mail'), 'connected');
  return f.sql.prepare('SELECT * FROM mail_connections').get();
}

test('provider availability requires the fixed origin, encryption key and real registration settings', () => {
  const empty = mail.providerStatuses({}, ORIGIN);
  assert.ok(empty.every(p => !p.configured && p.missing.includes('APP_ORIGIN') && p.missing.includes('MAIL_TOKEN_ENCRYPTION_KEY')));
  assert.equal(empty[0].redirectUri, `${ORIGIN}/api/mail/callback/microsoft`);
  assert.ok(mail.providerStatuses(config(), ORIGIN).every(p => p.configured));
  assert.equal(mail.providerStatuses({ ...config(), MICROSOFT_TENANT_ID: 'common' }, ORIGIN)[0].configured, false);
  assert.ok(mail.providerStatuses({ ...config(), APP_ORIGIN: `${ORIGIN}/untrusted` }, ORIGIN).every(p => !p.configured));
});

test('AES-GCM encrypts credentials and binds them to the connection and purpose', async () => {
  const env = config(); const secret = await mail.encryptSecret(env, ACCESS, 'client-a:access');
  assert.ok(!secret.includes(ACCESS)); assert.equal(await mail.decryptSecret(env, secret, 'client-a:access'), ACCESS);
  await assert.rejects(mail.decryptSecret(env, secret, 'client-b:access'), { code: 'credential_unavailable' });
  await assert.rejects(mail.decryptSecret(config(), secret, 'client-a:access'), { code: 'credential_unavailable' });
  const parts = secret.split('.'); parts[2] = `${parts[2][0] === 'A' ? 'B' : 'A'}${parts[2].slice(1)}`;
  await assert.rejects(mail.decryptSecret(env, parts.join('.'), 'client-a:access'), { code: 'credential_unavailable' });
});

test('client domains use exact normalized equality and reject lookalikes or subdomains', () => {
  assert.equal(mail.normalizeDomain(' EXAMPLE.COM. '), 'example.com');
  mail.assertMailboxDomain('name@EXAMPLE.COM', 'example.com');
  for (const address of ['name@evil-example.com', 'name@child.example.com', 'name@example.com.evil.org']) assert.throws(() => mail.assertMailboxDomain(address, 'example.com'), { code: 'domain_mismatch' });
  assert.throws(() => mail.normalizeDomain('example.com/path'), { code: 'client_domain_required' });
});

test('OAuth authorization is read-only, PKCE S256, fixed callback, and Google domain hint only', async () => {
  const env = config();
  for (const provider of ['microsoft', 'google']) {
    const url = new URL(await mail.authorizationUrl(env, provider, 'example.com', 'random-state', 'random-verifier', 'random-nonce'));
    assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/api/mail/callback/${provider}`);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), await mail.hashText('random-verifier'));
    assert.ok(!/send|modify|readwrite/i.test(url.searchParams.get('scope')));
    if (provider === 'google') { assert.equal(url.searchParams.get('hd'), 'example.com'); assert.equal(url.searchParams.get('access_type'), 'offline'); }
  }
});

test('employees, managers and inactive admins cannot manage mail; cross-origin POST is rejected', async t => {
  const f = fixture(t);
  for (const role of ['employee', 'client', 'manager', 'operations_manager', 'management']) await assert.rejects(post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' }, { ...actor, role }), { code: 'forbidden' });
  await assert.rejects(post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' }, { ...actor, status: 'inactive' }), { code: 'forbidden' });
  await assert.rejects(post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' }, actor, 'https://evil.example'), { code: 'invalid_origin' });
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n, 0);
  assert.equal(f.audits.filter(x => x[0] === 'mail.access_denied').length, 6);
});

test('connect uses hashed one-use state, encrypted verifier and encrypted idempotency response', async t => {
  const f = fixture(t); const calls = microsoftMock(t);
  const input = { provider: 'microsoft', clientId: 'client-a', idempotencyKey: 'connection-request-1' };
  const one = await (await post(f, 'connect', input, { ...actor, role: 'it_admin' })).json();
  const two = await (await post(f, 'connect', input)).json(); assert.equal(one.url, two.url);
  const state = new URL(one.url).searchParams.get('state'); const row = f.sql.prepare('SELECT * FROM oauth_states').get();
  assert.equal(row.state_hash, await mail.hashText(state));
  assert.ok(!JSON.stringify(row).includes(state));
  assert.ok(!f.sql.prepare('SELECT response_json FROM idempotency').get().response_json.includes(state));
  await assert.rejects(post(f, 'connect', { ...input, clientId: 'client-b' }), { code: 'idempotency_conflict' });
  const wrongUser = await callback(f, 'microsoft', state, { ...actor, id: 'different-admin' });
  assert.equal(new URL(wrongUser.headers.get('location')).searchParams.get('errorCode'), 'state_invalid'); assert.equal(calls.length, 0);
  const success = await callback(f, 'microsoft', state); assert.equal(new URL(success.headers.get('location')).searchParams.get('mail'), 'connected');
  const replay = await callback(f, 'microsoft', state); assert.equal(new URL(replay.headers.get('location')).searchParams.get('errorCode'), 'state_invalid');
  assert.equal(calls.length, 2);
  const connection = f.sql.prepare('SELECT * FROM mail_connections').get();
  assert.ok(!JSON.stringify(connection).includes(ACCESS)); assert.ok(!JSON.stringify(connection).includes(REFRESH));
  assert.equal(await mail.decryptSecret(f.env, connection.access_token_enc, 'mail:client-a:microsoft:account@example.com:access'), ACCESS);
});

test('expired state and provider cancellation fail closed without exchanging a code', async t => {
  const f = fixture(t); const calls = microsoftMock(t);
  const start = await (await post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' })).json();
  f.sql.prepare('UPDATE oauth_states SET expires_at=?').run('2000-01-01T00:00:00.000Z');
  const response = await callback(f, 'microsoft', new URL(start.url).searchParams.get('state'));
  assert.equal(new URL(response.headers.get('location')).searchParams.get('errorCode'), 'state_invalid');
  const second = await (await post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' })).json();
  const cancelled = await callback(f, 'microsoft', new URL(second.url).searchParams.get('state'), actor, 'error=access_denied');
  assert.equal(new URL(cancelled.headers.get('location')).searchParams.get('mail'), 'cancelled'); assert.equal(calls.length, 0);
});

test('Microsoft callback verifies actual mailbox domain instead of trusting selection', async t => {
  const f = fixture(t); microsoftMock(t, { mailbox: 'wrong@another.example' });
  const start = await (await post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' })).json();
  const response = await callback(f, 'microsoft', new URL(start.url).searchParams.get('state'));
  assert.equal(new URL(response.headers.get('location')).searchParams.get('errorCode'), 'domain_mismatch');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM mail_connections').get().n, 0);
});

test('metadata sync is bounded, duplicate-safe and imports no message text or full sender addresses', async t => {
  const f = fixture(t);
  const messages = Array.from({ length: 43 }, (_, n) => ({ id: `opaque-${n}`, receivedDateTime: '2026-12-12T10:00:00Z', from: { emailAddress: { address: 'person@sender.example' } }, hasAttachments: n % 2 === 0, subject: 'private-subject-test', body: { content: 'private-body-test' } }));
  const calls = microsoftMock(t, { messages, truncated: true }); const connection = await connectedMicrosoft(f);
  const input = { connectionId: connection.id, idempotencyKey: 'snapshot-request-1' };
  const first = await (await post(f, 'sync', input)).json();
  assert.equal(first.data.scanned, 40); assert.equal(first.data.imported, 40); assert.equal(first.data.connection.messageCount, 40); assert.equal(first.data.truncated, true);
  const before = calls.length; const replay = await (await post(f, 'sync', input)).json(); assert.deepEqual(replay, first); assert.equal(calls.length, before);
  const second = await (await post(f, 'sync', { connectionId: connection.id })).json(); assert.equal(second.data.imported, 0); assert.equal(second.data.connection.messageCount, 40);
  const stored = JSON.stringify(f.sql.prepare('SELECT * FROM mail_messages').all());
  for (const forbidden of ['private-subject-test', 'private-body-test', 'person@sender.example']) assert.ok(!stored.includes(forbidden));
  assert.ok(stored.includes('sender.example'));
  const listCall = calls.find(x => x.url.pathname.endsWith('/messages'));
  assert.equal(listCall.url.searchParams.get('$top'), '40'); assert.equal(listCall.url.searchParams.get('$select'), 'id,receivedDateTime,from,hasAttachments');
  assert.equal(listCall.init.headers.Prefer, 'IdType="ImmutableId"');
  const safe = JSON.stringify(first); assert.ok(!safe.includes(ACCESS)); assert.ok(!safe.includes('token_enc'));
});

test('expired credentials refresh server-side and revoked authorization returns safe reauthentication state', async t => {
  const f = fixture(t); const calls = microsoftMock(t, { error: 401 }); const connection = await connectedMicrosoft(f);
  f.sql.prepare('UPDATE mail_connections SET expires_at=?').run('2000-01-01T00:00:00.000Z');
  const response = await post(f, 'sync', { connectionId: connection.id }); assert.equal(response.status, 401);
  const body = await response.json(); assert.equal(body.code, 'reauth_required'); assert.ok(!JSON.stringify(body).includes('provider-private-secret'));
  assert.equal(f.sql.prepare('SELECT status FROM mail_connections').get().status, 'reauth_required');
  const refresh = calls.filter(c => c.url.hostname === 'login.microsoftonline.com')[1];
  assert.equal(new URLSearchParams(refresh.init.body).get('grant_type'), 'refresh_token');
  assert.equal(new URLSearchParams(refresh.init.body).get('refresh_token'), REFRESH);
});

test('disconnect deletes credentials and metadata; an in-flight sync cannot restore them', async t => {
  const f = fixture(t); let connection;
  microsoftMock(t, { messages: [{ id: 'message', receivedDateTime: '2026-12-12T10:00:00Z' }], onMessages: async () => {
    const disconnected = await post(f, 'disconnect', { connectionId: connection.id }); assert.equal(disconnected.status, 200);
  } });
  connection = await connectedMicrosoft(f);
  const response = await post(f, 'sync', { connectionId: connection.id }); assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'connection_changed');
  const stored = f.sql.prepare('SELECT * FROM mail_connections').get();
  assert.equal(stored.status, 'disconnected'); assert.equal(stored.access_token_enc, null); assert.equal(stored.refresh_token_enc, null); assert.equal(stored.message_count, 0);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM mail_messages').get().n, 0);
});

test('disconnect also cancels an OAuth callback already exchanging its code', async t => {
  const f = fixture(t); microsoftMock(t); const connection = await connectedMicrosoft(f);
  const start = await (await post(f, 'connect', { provider: 'microsoft', clientId: 'client-a' })).json();
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('/token')) {
      await post(f, 'disconnect', { connectionId: connection.id });
      return reply({ access_token: ACCESS, refresh_token: REFRESH, token_type: 'Bearer', expires_in: 3600, scope: 'User.Read Mail.ReadBasic' });
    }
    return reply({ mail: 'account@example.com' });
  });
  const response = await callback(f, 'microsoft', new URL(start.url).searchParams.get('state'));
  assert.equal(new URL(response.headers.get('location')).searchParams.get('errorCode'), 'connection_changed');
  const stored = f.sql.prepare('SELECT * FROM mail_connections').get();
  assert.equal(stored.status, 'disconnected'); assert.equal(stored.access_token_enc, null); assert.equal(stored.refresh_token_enc, null);
});

const signingKeys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', signingKeys.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
async function signedToken(overrides = {}) {
  const claims = { iss: 'https://accounts.google.com', aud: 'google-test-app', sub: 'google-person', exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000), nonce: 'expected-nonce', email: 'account@example.com', email_verified: true, hd: 'example.com', ...overrides };
  const content = `${b64({ alg: 'RS256', kid: 'test-key' })}.${b64(claims)}`;
  return `${content}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKeys.privateKey, new TextEncoder().encode(content))).toString('base64url')}`;
}

test('Google identity validates signature, audience, nonce, verified email and hosted domain', async t => {
  t.mock.method(globalThis, 'fetch', async url => { assert.equal(String(url), 'https://www.googleapis.com/oauth2/v3/certs'); return reply({ keys: [jwk] }); });
  const valid = await signedToken(); assert.equal((await mail.validateGoogleIdentity(valid, 'google-test-app', 'expected-nonce', 'example.com')).email, 'account@example.com');
  for (const overrides of [{ aud: 'other-app' }, { nonce: 'wrong-nonce' }, { email_verified: false }, { exp: 1 }]) await assert.rejects(mail.validateGoogleIdentity(await signedToken(overrides), 'google-test-app', 'expected-nonce', 'example.com'), { code: 'identity_invalid' });
  await assert.rejects(mail.validateGoogleIdentity(await signedToken({ hd: 'another.example' }), 'google-test-app', 'expected-nonce', 'example.com'), { code: 'workspace_domain_mismatch' });
  await assert.rejects(mail.validateGoogleIdentity(await signedToken({ email: 'account@gmail.com', hd: undefined }), 'google-test-app', 'expected-nonce', 'example.com'), { code: 'domain_mismatch' });
  await mail.validateGoogleIdentity(await signedToken({ email: 'account@gmail.com', hd: undefined }), 'google-test-app', 'expected-nonce', 'gmail.com');
  const pieces = valid.split('.'); pieces[1] = b64({ email: 'forged@example.com' });
  await assert.rejects(mail.validateGoogleIdentity(pieces.join('.'), 'google-test-app', 'expected-nonce', 'example.com'), { code: 'identity_invalid' });
});

test('Google sync requests metadata headers only and stores attachment presence as unknown', async t => {
  const f = fixture(t); const now = new Date().toISOString(); const id = 'google-connection'; const mailbox = 'account@example.com';
  const access = await mail.encryptSecret(f.env, ACCESS, `mail:client-a:google:${mailbox}:access`);
  const refresh = await mail.encryptSecret(f.env, REFRESH, `mail:client-a:google:${mailbox}:refresh`);
  f.sql.prepare('INSERT INTO mail_connections VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, 'client-a', actor.id, 'google', mailbox, 'connected', access, refresh, new Date(Date.now() + 3600000).toISOString(), null, 0, null, now);
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(String(input)); assert.equal(url.hostname, 'gmail.googleapis.com');
    if (url.pathname.endsWith('/profile')) return reply({ emailAddress: mailbox });
    if (url.pathname.endsWith('/messages')) { assert.equal(url.searchParams.get('maxResults'), '40'); assert.equal(url.searchParams.has('q'), false); return reply({ messages: [{ id: 'google-msg' }], nextPageToken: 'next' }); }
    assert.equal(url.searchParams.get('format'), 'metadata'); assert.equal(url.searchParams.get('metadataHeaders'), 'From'); assert.equal(url.searchParams.get('fields'), 'id,internalDate,payload(headers)');
    return reply({ id: 'google-msg', internalDate: String(Date.now()), payload: { headers: [{ name: 'From', value: 'Person <name@sender.example>' }] } });
  });
  const response = await (await post(f, 'sync', { connectionId: id })).json(); assert.equal(response.data.imported, 1);
  const message = f.sql.prepare('SELECT * FROM mail_messages').get(); assert.equal(message.has_attachments, null); assert.equal(message.sender_domain, 'sender.example');
});

test('missing provider credentials return not_configured without a provider request', async t => {
  const f = fixture(t); delete f.env.GOOGLE_CLIENT_SECRET;
  t.mock.method(globalThis, 'fetch', () => { throw new Error('No network request should occur'); });
  const response = await post(f, 'connect', { provider: 'google', clientId: 'client-a' }); assert.equal(response.status, 503); assert.equal((await response.json()).code, 'not_configured');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM oauth_states').get().n, 0);
});
