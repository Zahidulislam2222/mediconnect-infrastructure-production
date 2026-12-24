// The lock of ./fixtures/no-cloud.mjs holds for every kind of client, and every suite has it as its first import.
import { refusedHosts } from './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { get as secureGet } from 'node:https';
import { connect as secureConnect } from 'node:tls';
import { once } from 'node:events';
import { createRequire } from 'node:module';

const HOST = 'cloud.example.invalid';
const failure = request => new Promise((resolve, reject) => { request.on('error', resolve); request.on('response', () => reject(new Error('answered'))); });

test('no library reaches another computer; this computer stays reachable', async () => {
  for (const error of [await failure(get(`http://${HOST}/`)), await failure(secureGet(`https://${HOST}/`)), (await fetch(`https://${HOST}/`).catch(caught => caught)).cause]) {
    assert.match(error.message, new RegExp(`may not connect to ${HOST}`));
  }
  const direct = await failure(secureConnect({ host: HOST, port: 443, path: '/not/a/pipe' })); assert.match(direct.message, /may not connect/);
  assert.deepEqual(refusedHosts, [HOST, HOST, HOST, HOST]);
  const server = createServer((_req, res) => res.end('here')).listen(0, '127.0.0.1'); await once(server, 'listening');
  try { for (const host of ['127.0.0.1', 'localhost']) assert.equal(await (await fetch(`http://${host}:${server.address().port}/`)).text(), 'here'); } finally { server.close(); }
});

test('a client that a controller builds itself finds neither the network nor a sign-in', async () => {
  const require = createRequire(new URL('../communication-service/package.json', import.meta.url));
  const { ChimeSDKMeetingsClient, CreateMeetingCommand } = require('@aws-sdk/client-chime-sdk-meetings');
  const client = new ChimeSDKMeetingsClient({ region: 'us-east-1', maxAttempts: 1 });
  assert.equal((await client.config.credentials()).accessKeyId, 'test-key-id');
  await assert.rejects(client.send(new CreateMeetingCommand({ ClientRequestToken: 'x', MediaRegion: 'us-east-1', ExternalMeetingId: 'x' })), /may not connect/);
});

test('a process that a suite starts is locked as well', () => {
  const script = `fetch('https://${HOST}/').catch(error => console.log(error.cause.message))`;
  assert.match(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }), /may not connect/);
});

test('every suite has the lock as its first import', () => {
  const suites = [['./', '_test.mjs', './fixtures/'], ['./__tests__/', '.test.mjs', '../fixtures/']].flatMap(([folder, ending, fixtures]) =>
    readdirSync(new URL(folder, import.meta.url)).filter(name => name.endsWith(ending)).map(name => [folder + name, fixtures]));
  assert.ok(suites.length > 80);
  const open = suites.filter(([name, fixtures]) => {
    const first = readFileSync(new URL(name, import.meta.url), 'utf8').match(/^import .*$/m)?.[0] ?? '';
    return !first.includes(`'${fixtures}no-cloud.mjs'`);
  }).map(([name]) => name);
  assert.deepEqual(open, []);
});
