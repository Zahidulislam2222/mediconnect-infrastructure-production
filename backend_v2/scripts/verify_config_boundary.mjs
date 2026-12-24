import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const backendRoot = path.resolve(import.meta.dirname, "..");
const repositoryRoot = path.resolve(backendRoot, "..");
const scopeArguments = process.argv.slice(2);
if (scopeArguments.length !== 0 &&
    (scopeArguments.length !== 2 || scopeArguments[0] !== "--frontend-root" || !scopeArguments[1].trim())) {
  throw new Error("Usage: node scripts/verify_config_boundary.mjs [--frontend-root PATH]");
}
// Standalone checkouts own backend coverage. Explicit client scope must fail
// if its requested checkout or configuration is missing.
const frontendRoot = scopeArguments.length === 2 ? path.resolve(scopeArguments[1]) : null;

const forbiddenResourceNames = [
  "mediconnect-drug-interactions",
  "mediconnect-chat-history",
  "mediconnect-chat-connections",
  "mediconnect-consent-ledger",
  "mediconnect-knowledge-base",
  "mediconnect-dicom-studies",
  "mediconnect-hl7-messages",
  "mediconnect-health-records",
  "mediconnect-pharmacy-inventory",
];

const ignoredDirectories = new Set([
  ".git",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "site-packages",
  "tests",
  "venv",
  ".venv",
  "__tests__",
]);

function walk(directory, extensions) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(fullPath, extensions));
    else if (extensions.has(path.extname(entry.name))) files.push(fullPath);
  }
  return files;
}

function envKeys(examplePath) {
  return new Set(
    fs
      .readFileSync(examplePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1])
      .filter(Boolean),
  );
}

function collectMatches(files, expressions) {
  const names = new Set();
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const expression of expressions) {
      for (const match of content.matchAll(expression)) names.add(match[1]);
    }
  }
  return names;
}

const maintainedBackendFiles = [
  ...walk(backendRoot, new Set([".ts", ".js", ".mjs", ".py"])),
  ...walk(path.join(repositoryRoot, "legacy_lambdas"), new Set([".js", ".mjs", ".py"])),
].filter(
  (file) =>
    (!file.startsWith(path.join(repositoryRoot, "legacy_lambdas")) ||
      path.relative(repositoryRoot, file).split(path.sep).length <= 3) &&
    !new Set([
      "verify_data_integrity.js",
      "verify_config_boundary.mjs",
      "service_health_test.mjs",
    ]).has(
      path.basename(file),
    ),
);

const failures = [];
for (const service of ['patient', 'doctor', 'booking', 'communication', 'staff']) {
  const entry = fs.readFileSync(path.join(backendRoot, `${service}-service/src/index.ts`), 'utf8');
  if (!entry.includes('getApiBrowserPolicy()') || /const (?:allowedOrigins|mobileOrigins)\s*=|const allowedOrigins:/.test(entry)) {
    failures.push(`${service} duplicates browser origin configuration instead of the shared policy`);
  }
  if (/https?:\/\/(?:localhost|\*\.)/.test(entry)) {
    failures.push(`${service} contains a hardcoded browser origin or wildcard provider host`);
  }
}
const configurationFallback = /process\.env\.[A-Z][A-Z0-9_]*\s*\|\|\s*["']/;
const obviousSecretPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bgh[pousr]_[0-9A-Za-z]{36,}\b/,
  // Anthropic and OpenRouter API keys (Phase 6 providers; review 2 #9).
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bsk-or-v1-[0-9a-f]{32,}/,
];

for (const file of maintainedBackendFiles) {
  const content = fs.readFileSync(file, "utf8");
  if (configurationFallback.test(content)) {
    failures.push(`${path.relative(repositoryRoot, file)} contains a scattered environment fallback`);
  }
  if (obviousSecretPatterns.some((pattern) => pattern.test(content))) {
    failures.push(`${path.relative(repositoryRoot, file)} contains an obvious secret pattern`);
  }
  for (const resourceName of forbiddenResourceNames) {
    if (content.includes(resourceName)) {
      failures.push(`${path.relative(repositoryRoot, file)} contains ${resourceName}`);
    }
  }
}

// Billing provider instances and pharmacy tables must remain behind their configuration owners.
const bookingSources = walk(path.join(backendRoot, 'booking-service', 'src'), new Set(['.ts']));
for (const file of bookingSources) {
  if (file.endsWith(path.join('providers', 'stripe.ts'))) continue;
  const source = fs.readFileSync(file, 'utf8');
  if (/new Stripe\(/.test(source) || /apiVersion\s*:\s*["']/.test(source) || /WEBHOOK_EVENT_TTL_DAYS/.test(source)) {
    failures.push(`${path.relative(repositoryRoot, file)} bypasses the billing provider configuration owner`);
  }
}
const prescriptionSource = fs.readFileSync(path.join(backendRoot, 'doctor-service/src/modules/clinical/prescription.controller.ts'), 'utf8');
if (/["']mediconnect-(?:transactions|prescriptions|graph-data)["']/.test(prescriptionSource)) {
  failures.push('Pharmacy controller contains an environment-specific table literal');
}

const backendReferences = collectMatches(maintainedBackendFiles, [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  /setting\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  /requiredResourceName\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  /requireEnv\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  // Typed settings helpers in shared/settings.ts (requiredEnv, requiredPositiveInteger, requiredUnitInterval, ...).
  /\brequired[A-Z][A-Za-z]*\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  /\brequiredEnv\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  /optionalSetting\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  /required_resource_name\(["']([A-Z][A-Z0-9_]*)["']\)/g,
  // Model-router keys are passed through a small typed loader, so they are
  // configuration names even when the helper call receives a variable.
  /["'](MODEL_[A-Z0-9_]+)["']/g,
]);
const federationSettingsSource = fs.readFileSync(path.join(backendRoot, 'shared/runtime/federation-settings.mjs'), 'utf8');
for (const match of federationSettingsSource.matchAll(/["'](FEDERATION_[A-Z0-9_]+)["']/g)) {
  backendReferences.add(match[1]);
}
// Names chosen between two settings, built from the region, or listed as data and read later (T8-55).
for (const file of maintainedBackendFiles.filter((name) => name.endsWith(".ts"))) {
  const content = fs.readFileSync(file, "utf8");
  for (const [, first, second] of content.matchAll(/(?:setting|requiredResourceName)\([^()\n]*(?:\([^()\n]*\)[^()\n]*)?\?\s*["']([A-Z][A-Z0-9_]*)["']\s*:\s*["']([A-Z][A-Z0-9_]*)["']\)/g)) {
    backendReferences.add(first).add(second);
  }
  for (const [, stem] of content.matchAll(/`([A-Z][A-Z0-9_]*_)\$\{region\}`/g)) backendReferences.add(`${stem}US`).add(`${stem}EU`);
  for (const [, name] of content.matchAll(/\b(?:setting|envVar):\s*["']([A-Z][A-Z0-9_]*)["']/g)) backendReferences.add(name);
}
const settingsSource = fs.readFileSync(path.join(backendRoot, "shared", "settings.ts"), "utf8");
const sdkInventory = settingsSource.match(/export const SDK_ENVIRONMENT_NAMES\s*=\s*\[([^\]]*)\]\s*as const/);
if (!sdkInventory) {
  failures.push("shared/settings.ts is missing its standardized SDK environment inventory");
} else {
  for (const match of sdkInventory[1].matchAll(/["']([A-Z][A-Z0-9_]*)["']/g)) {
    backendReferences.add(match[1]);
  }
}
const frontendReferences = frontendRoot === null ? new Set() : collectMatches(
  [path.join(frontendRoot, "src", "config", "env.ts")],
  [/["'](VITE_[A-Z0-9_]+)["']/g],
);

for (const file of frontendRoot === null ? [] : walk(path.join(frontendRoot, "src"), new Set([".ts", ".tsx"]))) {
  if (file.endsWith(path.join("src", "config", "env.ts"))) continue;
  // The frontend's own boundary audit holds bypass examples as string fixtures.
  if (file.endsWith(path.join("src", "config", "configuration-boundary.test.ts"))) continue;
  if (/import\.meta\.env\.VITE_|import\.meta\.env\[["']VITE_/.test(fs.readFileSync(file, "utf8"))) {
    failures.push(`${path.relative(frontendRoot, file)} bypasses src/config/env.ts`);
  }
}

const backendExample = envKeys(path.join(backendRoot, ".env.example"));
const frontendExample = frontendRoot === null ? new Set() : envKeys(path.join(frontendRoot, ".env.example"));

// NODE_OPTIONS belongs to Node itself: scripts/fixtures/no-cloud.mjs passes the network lock to child processes with it.
backendReferences.delete("NODE_OPTIONS");
for (const name of backendReferences) {
  if (!backendExample.has(name)) failures.push(`backend .env.example is missing ${name}`);
}
for (const name of frontendReferences) {
  if (!frontendExample.has(name)) failures.push(`frontend .env.example is missing ${name}`);
}

if (failures.length > 0) {
  console.error(`Configuration-boundary verification failed (${failures.length}):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `Configuration-boundary verification passed: ${backendReferences.size} backend` +
    (frontendRoot === null ? " variables documented; frontend audit not requested" : ` and ${frontendReferences.size} frontend variables documented`) +
    "; configured-scope fallback, environment-documentation, obvious-secret and forbidden-resource checks passed.",
);
