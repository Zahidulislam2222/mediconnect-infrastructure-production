// Rebuilds communication-service/src/content/common-words.json: every real word that the emergency matcher would otherwise read
// as a typing slip of a listed word ("gives" -> "hives"). Run it after adding words to content/emergency.json, on a fresh build:
//   node scripts/assistant_common_words.mjs <word list> [<word list> ...]
// A word list is a text file with one word per line, or a JSON object of word counts. Words already in the file stay in it as
// long as the matcher would still confuse them. No network, nothing else is written.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const FILE = new URL('../communication-service/src/content/common-words.json', import.meta.url);
const { slipsOf } = createRequire(new URL('../communication-service/package.json', import.meta.url))('./dist/communication-service/src/utils/emergency.js');
/** Real words that are far more likely a misspelling of the listed word: "hart attack", "loosing consciousness". */
const LIKELY_SLIPS = new Set('sever seizer seizers hart harts feinted feinting loosing chocking stoke stokes breather brest vains'.split(' '));
const current = JSON.parse(readFileSync(FILE, 'utf8'));
const lists = process.argv.slice(2).map(path => { const text = readFileSync(path, 'utf8'); return path.endsWith('.json') ? Object.entries(JSON.parse(text)).filter(([, count]) => count >= 3).map(([word]) => word) : text.split(/\r?\n/); });
const words = [...new Set([...current.words.flatMap(line => line.split(' ')), ...lists.flat()])].filter(word => /^\p{Ll}{3,}$/u.test(word) && !LIKELY_SLIPS.has(word) && slipsOf(word, { everydayWords: false }).length).sort();
const lines = []; for (const word of words) { if (!lines.length || lines.at(-1).length + word.length > 150) lines.push(word); else lines[lines.length - 1] += ` ${word}`; }
writeFileSync(FILE, JSON.stringify({ note: current.note, words: lines }, null, 2) + '\n');
console.log(`${words.length} words`);
