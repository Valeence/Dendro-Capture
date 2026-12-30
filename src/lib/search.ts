// Library search. A query is split into words (double quotes keep a phrase together). A capture matches
// when every word is found in its recognized text, app name, window title or file name, or matches its
// date or media kind ("today", "hier", "november", "2026", "16/11", "video"). Matching ignores case and
// accents. When nothing matches exactly, a second pass accepts words that are one edit away.
import type { LibraryItem } from './types';

export type MatchField = 'text' | 'app' | 'window';

export interface SearchHit {
  item: LibraryItem;
  score: number;
  /** Excerpt around a match for the result card, preferring the text, then the window title, then the app. */
  snippet?: { field: MatchField; before: string; match: string; after: string };
}

export type KindFilter = 'all' | 'image' | 'video' | 'text';

/** Lowercases a string and strips its diacritics. */
const fold = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Folded search fields of one capture, cached by capture id. */
interface IndexEntry {
  /** Built from the source fields; the entry is rebuilt when it changes. OCR text counts by length only. */
  key: string;
  app: string;
  window: string;
  file: string;
  /** Folded OCR text, the same length as `ocrRaw` so match offsets apply to both. */
  ocr: string;
  /** OCR text with whitespace collapsed, used for snippets. */
  ocrRaw: string;
  date: Date;
  /** Word set for the fuzzy pass, built on first use. */
  words: Set<string> | null;
}

const cache = new Map<string, IndexEntry>();

/** Folds character by character so the result keeps the input's length (NFKD alone can change it). */
const foldSameLength = (value: string): string => {
  let out = '';
  for (const char of value) {
    const folded = fold(char);
    out += folded.length === char.length ? folded : char.toLowerCase().slice(0, char.length).padEnd(char.length, ' ');
  }
  return out;
};

const indexEntry = (item: LibraryItem): IndexEntry => {
  const key = `${item.ocrText?.length ?? 0}|${item.appName ?? ''}|${item.windowTitle ?? ''}|${item.sourceName ?? ''}`;
  const known = cache.get(item.id);
  if (known && known.key === key) return known;
  const ocrRaw = (item.ocrText ?? '').replace(/\s+/g, ' ');
  const entry: IndexEntry = {
    key,
    app: fold(item.appName ?? ''),
    window: fold(item.windowTitle ?? ''),
    file: fold(item.sourceName ?? ''),
    ocr: foldSameLength(ocrRaw),
    ocrRaw,
    date: new Date(item.capturedAt),
    words: null,
  };
  cache.set(item.id, entry);
  return entry;
};

const wordsOf = (entry: IndexEntry): Set<string> => {
  if (!entry.words) {
    entry.words = new Set(`${entry.app} ${entry.window} ${entry.ocr}`.split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
  }
  return entry.words;
};

const MONTHS: Record<string, number> = {};
[
  ['january', 'janvier', 'jan', 'janv'],
  ['february', 'fevrier', 'feb', 'fev'],
  ['march', 'mars', 'mar'],
  ['april', 'avril', 'apr', 'avr'],
  ['may', 'mai'],
  ['june', 'juin', 'jun'],
  ['july', 'juillet', 'jul', 'juil'],
  ['august', 'aout', 'aug'],
  ['september', 'septembre', 'sep', 'sept'],
  ['october', 'octobre', 'oct'],
  ['november', 'novembre', 'nov'],
  ['december', 'decembre', 'dec'],
].forEach((names, month) => names.forEach((name) => (MONTHS[name] = month)));

const startOfDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const DAY = 86_400_000;

/** Returns a predicate when the token is a date or media kind keyword (English or French), else null. */
const meaning = (token: string): ((item: LibraryItem, date: Date) => boolean) | null => {
  const today = startOfDay(new Date());
  if (token === 'today' || token === 'aujourdhui' || token === "aujourd'hui") return (_, d) => startOfDay(d) === today;
  if (token === 'yesterday' || token === 'hier') return (_, d) => startOfDay(d) === today - DAY;
  if (token === 'week' || token === 'semaine') return (_, d) => d.getTime() >= today - 6 * DAY;
  if (token === 'month' || token === 'mois') return (_, d) => d.getTime() >= today - 30 * DAY;
  if (token === 'video' || token === 'videos' || token === 'recording' || token === 'enregistrement')
    return (item) => item.mediaKind === 'video';
  if (token === 'image' || token === 'images' || token === 'screenshot' || token === 'capture')
    return (item) => item.mediaKind !== 'video';
  if (token in MONTHS) return (_, d) => d.getMonth() === MONTHS[token];
  if (/^(19|20)\d{2}$/.test(token)) return (_, d) => d.getFullYear() === Number(token);
  const iso = token.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
  if (iso) {
    return (_, d) =>
      d.getFullYear() === Number(iso[1]) &&
      d.getMonth() + 1 === Number(iso[2]) &&
      (iso[3] === undefined || d.getDate() === Number(iso[3]));
  }
  const dmy = token.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?$/);
  if (dmy) {
    const year = dmy[3] ? Number(dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]) : null;
    return (_, d) =>
      d.getDate() === Number(dmy[1]) && d.getMonth() + 1 === Number(dmy[2]) && (year === null || d.getFullYear() === year);
  }
  return null;
};

/** Whether two strings are at most one edit apart (insertion, deletion, substitution or adjacent swap). */
const nearlyEqual = (a: string, b: string): boolean => {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i += 1;
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
};

/** Splits a query into folded tokens. A double-quoted phrase is kept as one token. */
const tokenize = (query: string): string[] => {
  const tokens: string[] = [];
  const pattern = /"([^"]+)"|(\S+)/g;
  for (let match = pattern.exec(query); match; match = pattern.exec(query)) {
    const token = fold(match[1] ?? match[2]).trim();
    if (token) tokens.push(token);
  }
  return tokens;
};

/** Excerpt of `raw` around a match, with ellipses where it was cut. */
const snippetAround = (raw: string, at: number, length: number) => {
  const from = Math.max(0, at - 36);
  const to = Math.min(raw.length, at + length + 48);
  return {
    before: `${from > 0 ? '…' : ''}${raw.slice(from, at)}`,
    match: raw.slice(at, at + length),
    after: `${raw.slice(at + length, to)}${to < raw.length ? '…' : ''}`,
  };
};

const passesKind = (item: LibraryItem, kind: KindFilter): boolean =>
  kind === 'all' ||
  (kind === 'video' ? item.mediaKind === 'video' : kind === 'image' ? item.mediaKind !== 'video' : Boolean(item.ocrText));

/** Scores the items that match every token. `fuzzy` also accepts words one edit away from a token. */
const matchItems = (items: LibraryItem[], tokens: string[], kind: KindFilter, fuzzy: boolean): SearchHit[] => {
  const meanings = tokens.map(meaning);
  const hits: SearchHit[] = [];
  for (const item of items) {
    if (!passesKind(item, kind)) continue;
    const entry = indexEntry(item);
    let score = 0;
    let snippet: SearchHit['snippet'];
    let matched = true;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      let found = 0;
      const inApp = entry.app.indexOf(token);
      if (inApp >= 0) {
        found += inApp === 0 ? 8 : 5;
        snippet ??= { field: 'app', ...snippetAround(item.appName ?? '', inApp, token.length) };
      }
      const inWindow = entry.window.indexOf(token);
      if (inWindow >= 0) {
        found += 4;
        if (!snippet || snippet.field === 'app')
          snippet = { field: 'window', ...snippetAround(item.windowTitle ?? '', inWindow, token.length) };
      }
      const inText = entry.ocr.indexOf(token);
      if (inText >= 0) {
        // A match at the start of a word scores higher than one inside a word.
        const wordStart = inText === 0 || /[^a-z0-9]/.test(entry.ocr[inText - 1]);
        found += wordStart ? 3 : 2;
        if (!snippet || snippet.field !== 'text')
          snippet = { field: 'text', ...snippetAround(entry.ocrRaw, inText, token.length) };
      }
      if (entry.file.includes(token)) found += 1;
      if (meanings[index]?.(item, entry.date)) found += 2;
      if (!found && fuzzy && token.length >= 4) {
        for (const word of wordsOf(entry)) {
          if (word[0] === token[0] && nearlyEqual(word, token)) {
            found = 1;
            break;
          }
        }
      }
      if (!found) {
        matched = false;
        break;
      }
      score += found;
    }
    if (matched) hits.push({ item, score, snippet });
  }
  return hits;
};

/**
 * Searches the library. Hits are sorted by score, then newest first. An empty query returns every item
 * that passes the kind filter, in the given order.
 */
export const searchLibrary = (items: LibraryItem[], query: string, kind: KindFilter): SearchHit[] => {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return items.filter((item) => passesKind(item, kind)).map((item) => ({ item, score: 0 }));
  }
  let hits = matchItems(items, tokens, kind, false);
  if (hits.length === 0) hits = matchItems(items, tokens, kind, true);
  return hits.sort((a, b) => b.score - a.score || b.item.capturedAt.localeCompare(a.item.capturedAt));
};
