/** Names of medicines and illnesses (content/medicine-names.json) for the scrubber and the checks on model answers. */
import { z } from 'zod';
import source from '../content/medicine-names.json';

const list = z.array(z.string().regex(/^[a-z][a-z' -]+$/)).nonempty();
const names = z.object({ note: z.string(), endings: list, salts: list, forms: list, names: list, illnesses: list, complaints: list }).strict().parse(source);

const oneOf = (words: string[]) => [...words].sort((a, b) => b.length - a.length).join('|');
/** A generic name by its ending ("metoprolol"); "april" is a month. */
const BY_ENDING = `(?!april\\b)[a-z]{2,}(?:${oneOf(names.endings)})`;
/** Regular expression sources for text in lower case without accents. */
export const MEDICINE_NAME = `(?:${oneOf(names.names)}|${BY_ENDING})`;
export const ILLNESS = `(?:${oneOf(names.illnesses)}|[a-z]{2,}(?:itis|entzundung))`;
export const COMPLAINT = `(?:${oneOf(names.complaints)})`;

const parts = new Set([...names.salts, ...names.forms, ...names.names.filter(name => !name.includes(' '))]);
const ending = new RegExp(`^${BY_ENDING}$`);
/** Whether one word (lower case, no accents) belongs to the name of a medicine: "metoprolol", "succinate", "turbohaler". */
export const isMedicineWord = (word: string): boolean => parts.has(word) || (word.length >= 6 && ending.test(word));
