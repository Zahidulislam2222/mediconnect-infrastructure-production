// Runs every scripts/*_test.mjs and scripts/__tests__/*.test.mjs, so a new suite is part of `npm test` without being listed anywhere.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

/** Takes a service name as argument; every service's own `npm test` runs it. */
const RUN_BY_SERVICES = new Set(['service_health_test.mjs']);
const files = [['.', '_test.mjs'], ['__tests__', '.test.mjs']].flatMap(([folder, ending]) =>
  readdirSync(path.join(import.meta.dirname, folder)).filter(name => name.endsWith(ending) && !RUN_BY_SERVICES.has(name)).sort()
    .map(name => path.join(import.meta.dirname, folder, name)));
if (!files.length) throw new Error('no suites found');
run({ files, concurrency: 2 }).on('test:fail', () => { process.exitCode = 1; }).compose(new spec()).pipe(process.stdout);
