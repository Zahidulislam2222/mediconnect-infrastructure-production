#!/usr/bin/env node
// Which settings a release needs: lists the names of .env.example that a service's build reads and the running service does not have.
//   npm run build --workspace booking-service
//   gcloud run services describe <name> --region <region> --project <project> --format=json | node scripts/release_settings.mjs booking-service
// Only names are read and printed, never a value. It changes nothing.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const documented = () => new Set([...readFileSync(join(root, '.env.example'), 'utf8').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(match => match[1]));

/** Every file the service loads at run time, its own and the shared ones. */
function loadedFiles(service) {
  const folder = join(root, service), entry = join(folder, 'dist', service, 'src', 'index.js');
  if (existsSync(join(folder, 'main.py'))) return readdirSync(folder, { recursive: true }).map(String).filter(name => name.endsWith('.py') && !/(^|[\\/])(tests|\.?venv[^\\/]*|__pycache__)[\\/]/.test(name)).map(name => join(folder, name));
  if (!existsSync(entry)) throw new Error(`Build ${service} first: ${entry} is missing`);
  const seen = new Set(), open = [entry];
  while (open.length) {
    const file = open.pop(); if (seen.has(file)) continue; seen.add(file);
    for (const [, name] of readFileSync(file, 'utf8').matchAll(/(?:require|import)\(["'](\.[^"']+)["']\)/g)) {
      const target = resolve(dirname(file), name), found = [target, `${target}.js`, join(target, 'index.js')].find(path => path.endsWith('.js') && existsSync(path));
      if (found) open.push(found);
    }
  }
  return [...seen];
}

const NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
/** shared/settings.ts names every setting there is: only the parts of it that the other files use count. */
function usedParts(settings, others) {
  const parts = settings.replace(/^exports\..*= void 0;$/m, '').split(/^(?=(?:async )?function |const |exports\.)/m).map(text => ({ text, name: text.match(/^(?:async function|function|const|exports\.) ?([A-Za-z_$][\w$]*)/)?.[1] }));
  const used = new Set(); let wanted = others;
  for (let grown = true; grown;) {
    grown = false;
    for (const part of parts) if (part.name && !used.has(part) && new RegExp(`\\b${part.name.replace(/\$/g, '\\$')}\\b`).test(wanted)) { used.add(part); wanted += part.text; grown = true; }
  }
  return [...used].map(part => part.text).join('\n');
}

/** The code of a file without its comment lines. */
const code = file => readFileSync(file, 'utf8').replace(/^\s*(\/\/|\/?\*|#).*$/gm, '');

export function settingsReadBy(service) {
  const known = documented(), files = loadedFiles(service), isSettings = file => /[\\/]shared[\\/]settings\.js$/.test(file);
  const others = files.filter(file => !isSettings(file)).map(code).join('\n');
  const text = others + files.filter(isSettings).map(file => usedParts(code(file), others)).join('\n');
  return [...new Set((text.match(NAME) ?? []).filter(name => known.has(name)))].sort();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const service = process.argv[2];
  if (!/^[a-z]+-service$/.test(service ?? '')) { console.error('Usage: … --format=json | node scripts/release_settings.mjs <service>'); process.exit(2); }
  const running = new Set(JSON.parse(readFileSync(0, 'utf8')).spec.template.spec.containers.flatMap(one => one.env ?? []).map(one => one.name));
  const missing = settingsReadBy(service).filter(name => !running.has(name));
  console.log(missing.length ? missing.join('\n') : 'Nothing is missing.');
}
