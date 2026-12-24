// Preload for `node --import`: sends every DynamoDB command of a test suite to Amazon's DynamoDB Local as well as to the
// suite's own in-memory double, and records where the real engine disagrees (T8-73).
//
// The suites replace `aws.getRegionalClient` with a hand-written double that parses expressions with regular
// expressions. A double accepts things DynamoDB refuses (reserved words, a list where a set is needed, two writes to
// one item in a transaction, a row that an index cannot hold) and may judge a condition differently. This module
// wraps the double: before each write it copies the rows the command touches from the double into a real table with
// the live key and index definitions (fixtures/live-dynamodb-keys.json), runs the same command on both and compares
// the result and the stored rows. Reads are copied the same way and compared.
//
// It never contacts AWS: the endpoint must be a loopback address and the credentials are fixed dummy values.
// Run it through scripts/dynamodb_local_shadow_run.mjs, which starts every suite with this preload.
import { mock } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync, appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const require = createRequire(import.meta.url);
const { DynamoDBClient, CreateTableCommand } = require('@aws-sdk/client-dynamodb');
const lib = require('@aws-sdk/lib-dynamodb');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { Agent } = require('node:http');
// One connection per request: the local engine closes idle connections, and a reused one fails with a reset.
const requestHandler = new NodeHttpHandler({ httpAgent: new Agent({ keepAlive: false }) });

const ENDPOINT = process.env.DYNAMODB_LOCAL_ENDPOINT ?? '';
const REPORT = process.env.DYNAMODB_LOCAL_SHADOW_REPORT;
const PROBE = process.env.DYNAMODB_LOCAL_SHADOW_PROBE !== '0';
const SCHEMA_REGION = process.env.DYNAMODB_LOCAL_SCHEMA_REGION === 'EU' ? 'EU' : 'US';
const SUITE = process.env.DYNAMODB_LOCAL_SHADOW_SUITE ?? process.argv[1] ?? 'unknown';
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(ENDPOINT)) {
  throw new Error('DYNAMODB_LOCAL_ENDPOINT must be http://127.0.0.1:<port> (DynamoDB Local on this machine)');
}
if (!REPORT) throw new Error('DYNAMODB_LOCAL_SHADOW_REPORT (a .jsonl path) is required');

// The translate options are the production ones (shared/aws-config.ts): they decide what is stored.
const real = lib.DynamoDBDocumentClient.from(new DynamoDBClient({
  endpoint: ENDPOINT, region: 'us-east-1', maxAttempts: 1, requestHandler,
  credentials: { accessKeyId: 'localshadownone', secretAccessKey: 'localshadownone' },
}), { marshallOptions: { removeUndefinedValues: true, convertEmptyValues: true } });

const fixture = JSON.parse(readFileSync(new URL('../fixtures/live-dynamodb-keys.json', import.meta.url), 'utf8')).tables;
// Which live table a setting names differs per service (DYNAMO_TABLE is the doctors table in one service and the
// patients table in another), so every recorded meaning is a candidate and the command's key shape decides.
const settingToLive = new Map(); // setting name -> Set of live table names
const settingsFixture = JSON.parse(readFileSync(new URL('../fixtures/live-table-settings.json', import.meta.url), 'utf8'));
for (const map of [settingsFixture.settings, ...Object.values(settingsFixture.byService ?? {})]) {
  for (const [name, value] of Object.entries(map)) {
    if (fixture[value]) settingToLive.set(name, (settingToLive.get(name) ?? new Set()).add(value));
  }
}
const resolved = new Map(); // test table name -> live table name

/**
 * The live table a test table name stands for: the name itself, or what the settings currently holding that name
 * mean. `shape` (key names of the command, attribute names of a written row, index name) picks between candidates.
 */
function liveTableFor(testName, shape = {}) {
  if (resolved.has(testName)) return resolved.get(testName);
  let candidates = new Set(fixture[testName] ? [testName] : []);
  if (!candidates.size) {
    for (const [setting, liveNames] of settingToLive) if (process.env[setting] === testName) for (const n of liveNames) candidates.add(n);
  }
  const fits = liveName => {
    const entry = fixture[liveName];
    if (shape.keyNames && !(shape.keyNames.length === entry.key.length && entry.key.every(k => shape.keyNames.includes(k)))) return false;
    if (shape.itemNames && !entry.key.every(k => shape.itemNames.includes(k))) return false;
    if (shape.indexName && !entry.indexDetails[shape.indexName]) return false;
    return true;
  };
  const fitting = [...candidates].filter(fits);
  if (fitting.length !== 1) return null;
  resolved.set(testName, fitting[0]);
  return fitting[0];
}
function schemaFor(liveName) {
  const entry = fixture[liveName];
  const eu = SCHEMA_REGION === 'EU';
  return { key: entry.key, types: (eu && entry.typesEu) || entry.types, indexes: (eu && entry.indexDetailsEu) || entry.indexDetails };
}

const out = record => appendFileSync(REPORT, JSON.stringify({ suite: SUITE, ...record }) + '\n');
let generation = 0, sequence = 0;
const created = new Map(); // mirror table name -> Promise<schema>

function mirrorName(gen, region, testName) {
  return `s${process.pid}-g${gen}-${String(region ?? 'default').replace(/[^A-Za-z0-9_.-]/g, '_')}-${testName.replace(/[^A-Za-z0-9_.-]/g, '_')}`.slice(0, 255);
}
function ensureTable(gen, region, testName, shape) {
  const liveName = liveTableFor(testName, shape);
  if (!liveName) return null;
  const name = mirrorName(gen, region, testName);
  if (!created.has(name)) {
    const schema = schemaFor(liveName);
    const indexes = Object.entries(schema.indexes).map(([IndexName, index]) => ({
      IndexName,
      KeySchema: [{ AttributeName: index.hash, KeyType: 'HASH' }, ...(index.range ? [{ AttributeName: index.range, KeyType: 'RANGE' }] : [])],
      Projection: { ProjectionType: index.projection, ...(index.include.length ? { NonKeyAttributes: index.include } : {}) },
    }));
    created.set(name, real.send(new CreateTableCommand({
      TableName: name, BillingMode: 'PAY_PER_REQUEST',
      KeySchema: schema.key.map((AttributeName, i) => ({ AttributeName, KeyType: i === 0 ? 'HASH' : 'RANGE' })),
      AttributeDefinitions: Object.entries(schema.types).map(([AttributeName, AttributeType]) => ({ AttributeName, AttributeType })),
      ...(indexes.length ? { GlobalSecondaryIndexes: indexes } : {}),
    })).then(() => ({ name, liveName, ...schema })));
  }
  return created.get(name);
}

/** Stored form: DynamoDB keeps no undefined, and the production client stores '' and empty sets as NULL. */
function stored(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (value instanceof Set) return value.size ? { $set: [...value].map(stored).sort() } : null;
  if (value instanceof Uint8Array) return value.length ? { $binary: Buffer.from(value).toString('hex') } : null;
  if (Array.isArray(value)) return value.filter(v => v !== undefined).map(stored);
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'object') {
    const copy = {};
    for (const key of Object.keys(value).sort()) { const v = stored(value[key]); if (v !== undefined) copy[key] = v; }
    return copy;
  }
  return value;
}
const same = (a, b) => isDeepStrictEqual(stored(a), stored(b));
const hasEmptyString = value => value === '' || (value && typeof value === 'object' && !(value instanceof Set)
  && Object.values(value).some(hasEmptyString));
const keyOf = (schema, item) => Object.fromEntries(schema.key.map(k => [k, item?.[k]]));
const keyText = key => Object.values(key).join('|');
const clone = value => structuredClone(value);

function outcomeOf(error) {
  if (!error) return 'ok';
  if (error.name === 'ConditionalCheckFailedException') return 'condition-failed';
  if (error.name === 'TransactionCanceledException') {
    return `transaction-cancelled:${(error.CancellationReasons ?? []).map(r => (r.Code === 'None' || !r.Code ? '-' : r.Code === 'ConditionalCheckFailed' ? 'C' : r.Code)).join(',')}`;
  }
  if (error.name === 'ValidationException' || error.name === 'ResourceNotFoundException') return `refused:${error.message}`;
  return `error:${error.name}:${String(error.message).slice(0, 160)}`;
}
const settled = async promise => { try { return { value: await promise }; } catch (error) { return { error }; } };

/** Every (test table, key) a write touches, with the part of the input that names the table. */
function touched(kind, input) {
  if (kind === 'PutCommand') return [{ table: input.TableName, item: input.Item }];
  if (kind === 'UpdateCommand' || kind === 'DeleteCommand') return [{ table: input.TableName, key: input.Key }];
  if (kind === 'TransactWriteCommand') {
    return input.TransactItems.map(entry => { const spec = Object.values(entry)[0]; return { table: spec.TableName, key: spec.Key, item: spec.Item }; });
  }
  if (kind === 'BatchWriteCommand') {
    return Object.entries(input.RequestItems).flatMap(([table, requests]) => requests.map(r => ({
      table, key: r.DeleteRequest?.Key, item: r.PutRequest?.Item })));
  }
  return [];
}
/** The same input with every test table name replaced by its mirror table. */
function retarget(kind, input, nameOf) {
  const copy = clone(input);
  if (copy.TableName) copy.TableName = nameOf(copy.TableName);
  if (kind === 'TransactWriteCommand' || kind === 'TransactGetCommand') {
    for (const entry of copy.TransactItems) for (const spec of Object.values(entry)) spec.TableName = nameOf(spec.TableName);
  }
  if (copy.RequestItems) copy.RequestItems = Object.fromEntries(Object.entries(copy.RequestItems).map(([t, v]) => [nameOf(t), v]));
  return copy;
}
const expressionsOf = input => {
  const list = [];
  const visit = spec => { for (const field of ['UpdateExpression', 'ConditionExpression', 'KeyConditionExpression', 'FilterExpression', 'ProjectionExpression']) if (spec?.[field]) list.push(`${field}: ${spec[field]}`); };
  visit(input);
  for (const entry of input.TransactItems ?? []) visit(Object.values(entry)[0]);
  return list;
};

function shadow(fake, region, gen, origin) {
  const known = new Map(); // `${mirror}|${key}` -> true once the mirror row is known to equal the double's
  let chain = Promise.resolve();
  const probe = async (table, key) => {
    if (!PROBE) return { unknown: true };
    const result = await settled(fake.send(new lib.GetCommand({ TableName: table, Key: key })));
    return result.error ? { unknown: true } : { item: result.value?.Item };
  };
  const copyRow = async (schema, key, item, finding) => {
    const result = await settled(item === undefined
      ? real.send(new lib.DeleteCommand({ TableName: schema.name, Key: key }))
      : real.send(new lib.PutCommand({ TableName: schema.name, Item: clone(item) })));
    if (result.error) {
      finding({ class: 'row-not-storable', table: schema.liveName, key: keyText(key), detail: outcomeOf(result.error) });
      return false;
    }
    known.set(`${schema.name}|${keyText(key)}`, true);
    return true;
  };

  async function run(command) {
    const kind = command.constructor.name, input = command.input, id = ++sequence;
    const findings = [];
    const finding = f => findings.push(f);
    const base = { id, gen, origin, region, kind, expressions: expressionsOf(input) };
    const tables = new Map(); // test table -> schema | null
    // What each part of the command says about its table, used to pick the live definition.
    const shapes = new Map();
    const note = (table, spec) => { if (table && !shapes.has(table)) shapes.set(table, { keyNames: spec?.Key && Object.keys(spec.Key),
      itemNames: spec?.Item && Object.keys(spec.Item).filter(k => spec.Item[k] !== undefined), indexName: spec?.IndexName }); };
    note(input.TableName, input);
    for (const entry of input.TransactItems ?? []) { const spec = Object.values(entry)[0]; note(spec.TableName, spec); }
    for (const [table, requests] of Object.entries(input.RequestItems ?? {})) {
      const first = Array.isArray(requests) ? requests[0] : { Key: requests.Keys?.[0] };
      note(table, { Key: first?.DeleteRequest?.Key ?? first?.Key, Item: first?.PutRequest?.Item });
    }
    const tableNames = new Set(shapes.keys());
    for (const name of tableNames) tables.set(name, await (ensureTable(gen, region, name, shapes.get(name)) ?? null));
    const unmapped = [...tables].filter(([, schema]) => !schema).map(([name]) => name);
    if (unmapped.length) {
      const result = await settled(fake.send(command));
      out({ ...base, tables: [...tableNames], skipped: `no live definition for ${unmapped.join(', ')}`, double: outcomeOf(result.error) });
      if (result.error) throw result.error;
      return result.value;
    }
    const nameOf = name => tables.get(name).name;
    const liveNames = [...tables.values()].map(s => s.liveName);
    const realCommand = () => new command.constructor(retarget(kind, input, nameOf));

    const writes = touched(kind, input);
    if (writes.length) {
      // 1. make the mirror rows equal to the double's rows, 2. run on both, 3. compare result and stored rows.
      let preKnown = true;
      const rows = [];
      for (const write of writes) {
        const schema = tables.get(write.table);
        const key = write.key ?? keyOf(schema, write.item);
        const before = await probe(write.table, key);
        if (before.unknown) preKnown = preKnown && known.has(`${schema.name}|${keyText(key)}`);
        else if (!await copyRow(schema, key, before.item, finding)) preKnown = false;
        rows.push({ write, schema, key, before });
      }
      let realResult = await settled(real.send(realCommand()));
      const fakeResult = await settled(fake.send(command));
      let realOutcome = outcomeOf(realResult.error);
      const fakeOutcome = outcomeOf(fakeResult.error);
      const injected = fakeOutcome.startsWith('error:');
      // Some doubles model a competing writer by changing a row inside this very call. When only the double refuses,
      // its rows are still what it judged (a refused write changes nothing): copy them again and ask the engine again.
      let rechecked = false;
      if (PROBE && preKnown && realOutcome === 'ok' && /^(condition-failed|transaction-cancelled)/.test(fakeOutcome)) {
        let copied = true;
        for (const row of rows) {
          const now = await probe(row.write.table, row.key);
          copied = copied && !now.unknown && await copyRow(row.schema, row.key, now.item, finding);
        }
        if (copied) { rechecked = true; realResult = await settled(real.send(realCommand())); realOutcome = outcomeOf(realResult.error); }
      }
      if (realOutcome.startsWith('refused:') || realOutcome.startsWith('error:')) {
        finding({ class: preKnown || !/document path|invalid for update/i.test(realOutcome) ? 'refused-by-engine' : 'refused-state-unknown', detail: realOutcome, double: fakeOutcome });
      } else if (!injected && preKnown && realOutcome !== fakeOutcome) {
        finding({ class: 'different-outcome', engine: realOutcome, double: fakeOutcome });
      }
      if (!injected && preKnown && realOutcome === 'ok' && fakeOutcome === 'ok') {
        if (input.ReturnValues && input.ReturnValues !== 'NONE' && !same(realResult.value?.Attributes, fakeResult.value?.Attributes)) {
          finding({ class: 'different-return-values', returnValues: input.ReturnValues,
            engineKeys: Object.keys(realResult.value?.Attributes ?? {}).sort(), doubleKeys: Object.keys(fakeResult.value?.Attributes ?? {}).sort() });
        }
        for (const row of rows) {
          const after = await probe(row.write.table, row.key);
          if (after.unknown) continue;
          const mine = (await real.send(new lib.GetCommand({ TableName: row.schema.name, Key: row.key, ConsistentRead: true }))).Item;
          if (!same(mine, after.item)) {
            const names = [...new Set([...Object.keys(mine ?? {}), ...Object.keys(after.item ?? {})])].filter(n => !same(mine?.[n], after.item?.[n]));
            finding({ class: 'different-stored-row', table: row.schema.liveName, key: keyText(row.key), attributes: names.sort(),
              engineHasRow: mine !== undefined, doubleHasRow: after.item !== undefined });
            await copyRow(row.schema, row.key, after.item, () => {});
          } else if (hasEmptyString(after.item)) {
            finding({ class: 'empty-string-stored-as-null', table: row.schema.liveName, key: keyText(row.key) });
          }
        }
      } else {
        for (const row of rows) known.delete(`${row.schema.name}|${keyText(row.key)}`);
      }
      out({ ...base, tables: liveNames, preKnown, engine: realOutcome, double: fakeOutcome, ...(rechecked ? { rechecked } : {}), findings });
      if (fakeResult.error) throw fakeResult.error;
      return fakeResult.value;
    }

    // Reads: the double answers first; its rows are copied into the mirror, then the same read runs on the engine.
    const fakeResult = await settled(fake.send(command));
    if (fakeResult.error) {
      out({ ...base, tables: liveNames, double: outcomeOf(fakeResult.error), skipped: 'the double failed this read' });
      throw fakeResult.error;
    }
    const value = fakeResult.value ?? {};
    if (kind === 'GetCommand') {
      const schema = tables.get(input.TableName);
      const full = input.ProjectionExpression ? await probe(input.TableName, input.Key) : { item: value.Item };
      const copied = !full.unknown && await copyRow(schema, input.Key, full.item, finding);
      const realResult = await settled(real.send(realCommand()));
      let answeredByEngine = false;
      if (realResult.error) finding({ class: 'refused-by-engine', detail: outcomeOf(realResult.error) });
      else if (copied) {
        const mine = realResult.value.Item, theirs = value.Item;
        const names = [...new Set([...Object.keys(mine ?? {}), ...Object.keys(theirs ?? {})])].filter(n => !same(mine?.[n], theirs?.[n]));
        // Most doubles ignore ProjectionExpression and hand back the whole row. Then the engine's shorter answer goes
        // to the code under test, so code that reads an attribute it did not ask for fails the suite's own checks.
        const onlyProjection = input.ProjectionExpression && (mine === undefined) === (theirs === undefined)
          && names.every(n => mine?.[n] === undefined);
        if (onlyProjection) answeredByEngine = names.length > 0;
        else if (names.length) finding({ class: 'different-read', table: schema.liveName, attributes: names.sort(), projection: input.ProjectionExpression ?? null });
      }
      out({ ...base, tables: liveNames, engine: outcomeOf(realResult.error), double: 'ok', ...(answeredByEngine ? { answeredByEngine } : {}), findings });
      return answeredByEngine ? { ...fakeResult.value, Item: realResult.value.Item } : fakeResult.value;
    }
    if (kind === 'QueryCommand' || kind === 'ScanCommand') {
      const schema = tables.get(input.TableName);
      const fakeItems = value.Items ?? [];
      const complete = fakeItems.every(item => schema.key.every(k => item[k] !== undefined));
      // A projected row cannot be copied back as it is (the other attributes would be lost): fetch the whole row first.
      let copiedAll = complete;
      for (const item of complete ? fakeItems : []) {
        const key = keyOf(schema, item);
        const whole = input.ProjectionExpression || input.Select ? await probe(input.TableName, key) : { item };
        if (whole.unknown || whole.item === undefined) copiedAll = false;
        else await copyRow(schema, key, whole.item, finding);
      }
      const realInput = retarget(kind, input, nameOf);
      delete realInput.ExclusiveStartKey;
      const realResult = await settled(real.send(new command.constructor(realInput)));
      if (realResult.error) finding({ class: 'refused-by-engine', detail: outcomeOf(realResult.error) });
      else if (copiedAll && !input.Limit && !input.ExclusiveStartKey && !value.LastEvaluatedKey && !realResult.value.LastEvaluatedKey && input.Select !== 'COUNT') {
        const keys = items => new Set(items.map(item => keyText(keyOf(schema, item))));
        const engineKeys = keys(realResult.value.Items ?? []), doubleKeys = keys(fakeItems);
        const onlyDouble = [...doubleKeys].filter(k => !engineKeys.has(k));
        let onlyEngine = [...engineKeys].filter(k => !doubleKeys.has(k));
        // A mirror row the double no longer holds in that form is stale, not a difference.
        const stale = [];
        for (const item of realResult.value.Items ?? []) {
          const key = keyOf(schema, item);
          if (!onlyEngine.includes(keyText(key))) continue;
          const now = await probe(input.TableName, key);
          if (now.unknown || !same(now.item, item)) { stale.push(keyText(key)); if (!now.unknown) await copyRow(schema, key, now.item, () => {}); }
        }
        onlyEngine = onlyEngine.filter(k => !stale.includes(k));
        if (onlyDouble.length) finding({ class: 'double-returns-rows-the-engine-does-not', table: schema.liveName, index: input.IndexName ?? null, rows: onlyDouble.length, example: onlyDouble[0] });
        if (onlyEngine.length) finding({ class: 'engine-returns-rows-the-double-does-not', table: schema.liveName, index: input.IndexName ?? null, rows: onlyEngine.length, example: onlyEngine[0] });
      }
      out({ ...base, tables: liveNames, index: input.IndexName ?? null, engine: outcomeOf(realResult.error), double: 'ok', rows: fakeItems.length, rowsCompared: copiedAll, findings });
      return fakeResult.value;
    }
    // Batch and transactional reads: only check that the engine accepts the request.
    const realResult = await settled(real.send(realCommand()));
    if (realResult.error) finding({ class: 'refused-by-engine', detail: outcomeOf(realResult.error) });
    out({ ...base, tables: liveNames, engine: outcomeOf(realResult.error), double: 'ok', findings, compared: false });
    return fakeResult.value;
  }

  // One command at a time, like one API call: copy, run and compare must not interleave with another request.
  return command => { const next = chain.then(() => run(command)); chain = next.catch(() => {}); return next; };
}

const wrappers = new WeakMap();
const originalMethod = mock.method.bind(mock);
mock.method = (object, name, implementation, options) => {
  if (name !== 'getRegionalClient' || typeof implementation !== 'function') return originalMethod(object, name, implementation, options);
  const gen = ++generation;
  // Where the double was installed: the frames inside the suite file, innermost first.
  const origin = (new Error().stack ?? '').split('\n').map(l => l.match(/([\w.-]+\.mjs):(\d+)/)).filter(m => m && !m[1].includes('dynamodb-local-shadow')).slice(0, 3).map(m => `${m[1]}:${m[2]}`).join(' < ');
  return originalMethod(object, name, function (...args) {
    const fake = implementation.apply(this, args);
    if (!fake || typeof fake.send !== 'function') return fake;
    const perRegion = wrappers.get(fake) ?? new Map();
    wrappers.set(fake, perRegion);
    const region = args[0] ?? 'default';
    if (!perRegion.has(region)) {
      const send = shadow(fake, region, gen, origin);
      perRegion.set(region, new Proxy(fake, { get: (target, property, receiver) => property === 'send' ? send : Reflect.get(target, property, receiver) }));
    }
    return perRegion.get(region);
  }, options);
};
