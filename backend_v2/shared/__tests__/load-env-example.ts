// Loads backend_v2/.env.example into process.env for tests run on their own (see the Run line in rag-pipeline.test.ts),
// so settings-driven modules (model router, AI provider) see the documented values. Already-set variables win.
import { readFileSync } from 'fs';
import * as path from 'path';

for (const line of readFileSync(path.join(__dirname, '..', '..', '.env.example'), 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2] || `test-${match[1].toLowerCase()}`;
}
