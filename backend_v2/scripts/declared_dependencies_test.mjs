// Every package a service's source imports must be a production dependency of that service (or of the workspace
// root). Local tests run against the full dev install, so an undeclared import that only resolved through another
// package's hoisted copy passes every test and then crashes the production container (2026-12-05: removing
// firebase-admin took the hoisted form-data with it and patient-service failed to start).
import './fixtures/no-cloud.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtins = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`)]);
const rootDeps = Object.keys(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies ?? {});

function sourceFiles(dir) {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === 'node_modules' || name === 'dist' || name === '__tests__' ? [] : sourceFiles(full);
    return /\.(ts|mts|cts)$/.test(name) && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts') ? [full] : [];
  });
}

function importedPackages(file) {
  const text = readFileSync(file, 'utf8');
  const found = new Set();
  for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)) {
    const spec = match[1];
    if (spec.startsWith('.') || spec.startsWith('/') || builtins.has(spec) || builtins.has(spec.split('/')[0])) continue;
    found.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
  }
  return found;
}

const services = readdirSync(root).filter(name => existsSync(path.join(root, name, 'package.json')) && existsSync(path.join(root, name, 'src')));

test('services import only declared production dependencies', () => {
  assert.ok(services.length > 0, 'found service workspaces');
  const missing = [];
  for (const service of services) {
    const manifest = JSON.parse(readFileSync(path.join(root, service, 'package.json'), 'utf8'));
    const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...rootDeps]);
    for (const file of sourceFiles(path.join(root, service, 'src'))) {
      for (const pkg of importedPackages(file)) {
        if (!declared.has(pkg)) missing.push(`${service}: ${pkg} (${path.relative(root, file)})`);
      }
    }
  }
  assert.deepEqual(missing, [], `undeclared production imports:\n${missing.join('\n')}`);
});
