// First import of every suite: a test can reach this computer only.
// 2026-12-23: suites that stood in for the shared clients let through a client that a controller built itself, and with the
// sign-in of the developer's computer 40 real meetings and 83 paid text analyses were made in the live account.
// Two locks: every connection to another computer is refused here, whichever library asks for it, and no cloud sign-in is found.
import net from 'node:net';
import dgram from 'node:dgram';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', '::']);
/** Hosts a suite tried to reach, for a suite that wants to check it. */
export const refusedHosts = [];

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
  // net.connect hands over its arguments already sorted: [[options, callback]].
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  const host = options.host ?? 'localhost';
  // A path alone is a pipe of this computer; https adds the path of its request next to the host.
  if ((options.path && !options.host && !options.port) || LOCAL.has(host)) return connect.apply(this, args);
  refusedHosts.push(host);
  process.nextTick(() => this.destroy(Object.assign(new Error(`A test may not connect to ${host}`), { code: 'ECONNREFUSED' })));
  return this;
};
dgram.Socket.prototype.send = function guarded() { throw new Error('A test may not send datagrams'); };

for (const name of ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_SESSION_TOKEN', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'GOOGLE_APPLICATION_CREDENTIALS']) delete process.env[name];
// A stand-in for a locally started service (docs/GETTING-STARTED.md) is not one for the tests.
for (const name of Object.keys(process.env)) if (name.startsWith('AWS_ENDPOINT_URL')) delete process.env[name];
Object.assign(process.env, { AWS_ACCESS_KEY_ID: 'test-key-id', AWS_SECRET_ACCESS_KEY: 'test-secret', AWS_EC2_METADATA_DISABLED: 'true',
  AWS_SHARED_CREDENTIALS_FILE: 'no-such-file', AWS_CONFIG_FILE: 'no-such-file', CLOUDSDK_CONFIG: 'no-such-folder' });
// Processes that a suite starts get the same locks.
if (!process.env.NODE_OPTIONS?.includes('no-cloud.mjs')) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import=${import.meta.url}`.trim();
