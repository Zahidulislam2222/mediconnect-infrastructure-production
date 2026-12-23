// Field encryption and prescription signing without paid KMS keys (memory/kms-replacement-20261204/ACCEPTANCE.md
// A1–A5 and the fresh-review findings). Runs against the built doctor-service, which compiles the shared modules.
// Keys are cached per parameter path and region, so every scenario gets its own parameter paths.
import './fixtures/no-cloud.mjs';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync, randomBytes, sign, verify, constants } from 'node:crypto';
import { readFile } from 'node:fs/promises';

for (const line of (await readFile(new URL('../.env.example', import.meta.url), 'utf8')).split(/\r?\n/)) {
  const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}

process.env.PRIVACY_US_REGION = 'us-east-1';
process.env.PRIVACY_EU_REGION = 'eu-central-1';
process.env.AWS_EC2_METADATA_DISABLED = 'true';

const require = createRequire(new URL('../doctor-service/package.json', import.meta.url));
const aws = require('./dist/shared/aws-config.js');
const crypto = require('./dist/shared/kms-crypto.js');
const signing = require('./dist/shared/prescription-signing.js');
const settings = require('./dist/shared/settings.js');

const keys = { US: randomBytes(32).toString('base64'), EU: randomBytes(32).toString('base64') };
const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const retired = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = key => key.export({ type: key.type === 'private' ? 'pkcs8' : 'spki', format: 'pem' });
const rsaSign = (payload, privateKey) =>
  sign('sha256', Buffer.from(payload), { key: privateKey, padding: constants.RSA_PKCS1_PADDING }).toString('base64');

let scenarioCount = 0;
let store;
const ssmCalls = [];

/** Fresh parameter paths (so no cached key leaks between scenarios) plus the values stored under them; null = absent. */
function scenario({ data = keys, signingKey = pem(signer.privateKey),
  verifyKeys = JSON.stringify([pem(signer.publicKey), pem(retired.publicKey)]), delayMs = 0 } = {}) {
  const base = `/test/crypto/s${++scenarioCount}`;
  const paths = { data: `${base}/phi_data_key`, signing: `${base}/signing_key`, verify: `${base}/verify_keys` };
  process.env.PHI_DATA_KEY_PARAMETER = paths.data;
  process.env.PRESCRIPTION_SIGNING_KEY_PARAMETER = paths.signing;
  process.env.PRESCRIPTION_VERIFY_KEYS_PARAMETER = paths.verify;
  store = {};
  for (const [label, value] of Object.entries(data)) if (value !== undefined) store[`${paths.data}@${label}`] = value;
  if (signingKey !== null) store[`${paths.signing}@US`] = signingKey;
  if (verifyKeys !== null) store[`${paths.verify}@US`] = verifyKeys;
  mock.method(aws, 'getSSMParameter', async (path, region, secure) => {
    ssmCalls.push({ path, region, secure });
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    return store[`${path}@${region}`];
  });
  return paths;
}

test.beforeEach(() => {
  mock.restoreAll();
  ssmCalls.length = 0;
  mock.method(aws, 'getRegionalKMSClient', () => ({ send: async command => {
    if (command.constructor.name !== 'DecryptCommand') assert.fail(`unexpected KMS ${command.constructor.name}`);
    return { Plaintext: Buffer.from('legacy-secret') };
  } }));
});

test('A1: new values are aes1:<keyId>:<data> with a fresh IV, read the regional key as a SecureString, never KMS', async () => {
  const paths = scenario();
  const first = await crypto.encryptToken('refresh-token', 'US');
  const second = await crypto.encryptToken('refresh-token', 'US');
  assert.match(first, /^aes1:[0-9a-f]{16}:[A-Za-z0-9+/]+=*$/);
  assert.equal(first.split(':')[1], second.split(':')[1]);
  assert.notEqual(first, second);
  assert.ok(ssmCalls.length > 0 && ssmCalls.every(call => call.path === paths.data && call.region === 'US' && call.secure === true));
  assert.equal(crypto.isEncrypted(first), true);
  assert.equal(crypto.isEncrypted('plain'), false);
});

test('A2: round trip in both regions; region, tampering and malformed values fail closed', async () => {
  scenario();
  const us = await crypto.encryptToken('synthetic name', 'us-east-1');
  const eu = await crypto.encryptToken('synthetic name', 'EU');
  assert.equal(await crypto.decryptToken(us, 'US'), 'synthetic name');
  assert.equal(await crypto.decryptToken(eu, 'eu-central-1'), 'synthetic name');
  await assert.rejects(crypto.decryptToken(eu, 'US'), /Failed to decrypt/);

  const [, keyId, encoded] = us.split(':');
  const packed = Buffer.from(encoded, 'base64');
  packed[packed.length - 20] ^= 1;
  await assert.rejects(crypto.decryptToken(`aes1:${keyId}:${packed.toString('base64')}`, 'US'), /Failed to decrypt/);
  await assert.rejects(crypto.decryptToken(`aes1:${encoded}`, 'US'), /Failed to decrypt/);
  await assert.rejects(crypto.decryptToken(`${us}:extra`, 'US'), /Failed to decrypt/);
});

test('A2: the same key in both regions still rejects a value moved across regions (region-bound data)', async () => {
  scenario({ data: { US: keys.US, EU: keys.US } });
  const eu = await crypto.encryptToken('synthetic name', 'EU');
  assert.equal(eu.split(':')[1], (await crypto.encryptToken('x', 'US')).split(':')[1]);
  await assert.rejects(crypto.decryptToken(eu, 'US'), /Failed to decrypt/);
});

test('Key ID: a value written under another data key fails with a clear key-ID error, not garbage', async () => {
  scenario();
  const written = await crypto.encryptToken('synthetic name', 'US');
  scenario({ data: { US: randomBytes(32).toString('base64') } });
  const logged = [];
  const logger = require('./dist/shared/logger.js');
  mock.method(logger.logger, 'error', (...args) => logged.push(args));
  await assert.rejects(crypto.decryptToken(written, 'US'), error =>
    /Failed to decrypt/.test(error.message) && /CRYPTO_KEY_ID_UNKNOWN/.test(error.cause?.message));
  assert.ok(logged.some(([, meta]) => /CRYPTO_KEY_ID_UNKNOWN/.test(meta?.reason)), 'the reason reaches the JSON log');
});

test('A2: legacy plaintext passes through; legacy kms values still decrypt through KMS', async () => {
  scenario();
  assert.equal(await crypto.decryptToken('old-plaintext', 'US'), 'old-plaintext');
  assert.equal(await crypto.decryptToken('kms:' + Buffer.from('blob').toString('base64'), 'US'), 'legacy-secret');
  assert.equal(await crypto.decryptToken('', 'US'), '');
});

test('A3: missing or wrong-length key or an unknown region throws; never plaintext', async () => {
  scenario({ data: {} });
  await assert.rejects(crypto.encryptToken('x', 'US'), /Failed to encrypt/);
  scenario({ data: { US: randomBytes(16).toString('base64') } });
  await assert.rejects(crypto.encryptToken('x', 'US'), /Failed to encrypt/);
  scenario();
  await assert.rejects(crypto.encryptToken('x', 'ap-south-1'), /INVALID_AUTH_REGION/);
  await assert.rejects(crypto.decryptToken('aes1:00:AAAA', 'ap-south-1'), /INVALID_AUTH_REGION/);
});

test('Cache: 50 parallel encryptions on a cold instance make one Parameter Store read; a failed read is retried', async () => {
  scenario({ delayMs: 20 });
  const values = await Promise.all(Array.from({ length: 50 }, (_, i) => crypto.encryptToken(`v${i}`, 'US')));
  assert.equal(values.length, 50);
  assert.equal(ssmCalls.length, 1);

  const paths = scenario({ data: {} });
  await assert.rejects(crypto.encryptToken('x', 'US'), /Failed to encrypt/);
  store[`${paths.data}@US`] = keys.US;
  assert.match(await crypto.encryptToken('x', 'US'), /^aes1:/);
  assert.equal(ssmCalls.length, 3, 'one cold read, one failed read, one retry');
});

test('PHI records: non-empty fields get phi:aes1, round-trip, and are recognised by isPhiCiphertext', async () => {
  scenario();
  const sealed = await crypto.encryptPHI({ name: 'Synthetic Patient', phone: '', email: 'patient@example.test' }, 'EU');
  assert.match(sealed.name, /^phi:aes1:/);
  assert.equal(sealed.phone, '');
  assert.doesNotMatch(JSON.stringify(sealed), /Synthetic Patient|example\.test/);
  assert.deepEqual(await crypto.decryptPHI(sealed, 'EU'), { name: 'Synthetic Patient', phone: '', email: 'patient@example.test' });
  assert.equal(crypto.isPhiCiphertext(sealed.name), true);
  assert.equal(crypto.isPhiCiphertext('phi:kms:AAAA'), true);
  for (const value of ['phi:plain', 'aes1:abc:def', 'Synthetic Patient', '', null, undefined, 42, {}]) {
    assert.equal(crypto.isPhiCiphertext(value), false, String(value));
  }
});

test('PHI records: decryptPHI removes exactly one layer, so stored ciphertext is never an oracle (review 2026-12-11)', async () => {
  scenario();
  const victim = (await crypto.encryptPHI({ name: 'Victim Secret Name' }, 'US')).name;
  const token = `phi:${await crypto.encryptToken('synthetic-refresh-token', 'US')}`;
  // A user who stores someone else's ciphertext as their own name gets that ciphertext back, never its plain text.
  for (const planted of [victim, token]) {
    const stored = (await crypto.encryptPHI({ name: planted }, 'US')).name;
    const read = (await crypto.decryptPHI({ name: stored }, 'US')).name;
    assert.equal(read, planted);
    assert.doesNotMatch(read, /Victim Secret Name|synthetic-refresh-token/);
  }
  // A first layer that only looks like ciphertext is returned as text, not turned into a failure.
  const lookalike = (await crypto.encryptPHI({ name: 'phi:aes1:x:y' }, 'US')).name;
  assert.deepEqual(await crypto.decryptPHI({ name: lookalike }, 'US'), { name: 'phi:aes1:x:y' });
});

test('Startup settings: crypto parameters must be Parameter Store paths; signing ones only when asked', () => {
  scenario();
  assert.deepEqual(Object.keys(settings.getCryptoStartupSettings()), ['PHI_DATA_KEY_PARAMETER']);
  assert.equal(Object.keys(settings.getCryptoStartupSettings({ signing: true })).length, 3);
  process.env.PHI_DATA_KEY_PARAMETER = 'replace-me';
  assert.throws(() => settings.getCryptoStartupSettings(), /PHI_DATA_KEY_PARAMETER/);
});

test('A4: prescriptions are signed locally with RSASSA-PKCS1-v1_5 SHA-256 (KMS-compatible)', async () => {
  const paths = scenario();
  const payload = JSON.stringify({ prescriptionId: 'rx-test', medication: 'synthetic' });
  const signature = await signing.signPrescription(payload, 'US');
  assert.ok(verify('sha256', Buffer.from(payload), { key: signer.publicKey, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(signature, 'base64')));
  assert.ok(ssmCalls.some(call => call.path === paths.signing && call.secure === true));
  scenario({ signingKey: null });
  await assert.rejects(signing.signPrescription(payload, 'US'), /signing key unavailable/);
});

test('A4: a signing key smaller than 2048 bits or not RSA is refused', async () => {
  const small = generateKeyPairSync('rsa', { modulusLength: 1024 });
  scenario({ signingKey: pem(small.privateKey) });
  await assert.rejects(signing.signPrescription('x', 'US'), /at least 2048 bits/);
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  scenario({ signingKey: pem(ec.privateKey) });
  await assert.rejects(signing.signPrescription('x', 'US'), /must be RSA/);
});

test('A5: verification accepts current and retired keys and rejects tampering or unknown keys', async () => {
  scenario();
  const payload = 'clinical-resource';
  const current = await signing.signPrescription(payload, 'US');
  assert.equal(await signing.verifyPrescriptionSignature(payload, current, 'US'), true);
  assert.equal(await signing.verifyPrescriptionSignature(payload, rsaSign(payload, retired.privateKey), 'US'), true);
  assert.equal(await signing.verifyPrescriptionSignature(payload + ' ', current, 'US'), false);
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal(await signing.verifyPrescriptionSignature(payload, rsaSign(payload, stranger.privateKey), 'US'), false);
  scenario({ verifyKeys: '[]' });
  await assert.rejects(signing.verifyPrescriptionSignature(payload, current, 'US'), /non-empty JSON array/);
});

test('A5: a private key placed in the public verification list is refused', async () => {
  scenario({ verifyKeys: JSON.stringify([pem(signer.publicKey), pem(signer.privateKey)]) });
  await assert.rejects(signing.verifyPrescriptionSignature('x', 'AAAA', 'US'), /public keys only/);
});
