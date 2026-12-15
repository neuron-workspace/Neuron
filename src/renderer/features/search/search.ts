// Searching the workspace, not just its filenames. Note bodies are already in
// memory, so this is a scoring pass with no index or dependency; other text
// files are read when it runs (lib/use-text-search) and scored the same way.
// Past what a per-keystroke linear scan can take, swap in an inverted index
// (MiniSearch) or main-process ripgrep behind the shape of `searchNotes`.

import { TOO_LARGE_TO_OPEN } from '../../../shared/file-limits';

export interface SearchMatch {
  /** 1-based, so it can be shown to a person. */
  line: number;
  text: string;
}

export interface SearchHit {
  path: string;
  score: number;
  /** Whether the name matched, which is worth saying in the UI. */
  titleMatch: boolean;
  matches: SearchMatch[];
  /** Only the start of the file was searched (a text file past 5 MB). */
  truncated?: boolean;
}

export interface SearchOptions {
  limit?: number;
  /** Snippets to keep per note. */
  snippets?: number;
}

export interface SearchableFile {
  path: string;
  content: string;
  /** `content` is only the start of the file. */
  truncated?: boolean;
}
type Note = SearchableFile;
const searchCache = new WeakMap<Note, { path: string; content: string; lowerPath: string; lowerName: string; lowerBody: string }>();

/** Filename without its directory or extension. */
function basename(path: string): string {
  const last = path.split(/[/\\]/).pop() ?? path;
  return last.replace(/\.[^.]+$/, '');
}

/**
 * Terms are whitespace-separated and matched with AND.
 *
 * AND rather than OR because a second word is how a person narrows a search.
 * Under OR, typing more would return more, which is the opposite of what the
 * typing was for.
 */
function terms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

// Deliberately coarse: put the note you meant near the top. Tiers, per term:
// exact name, name containing it, a folder on its path, a heading, then the
// text. Each tier outweighs everything below it combined (body capped, a
// heading counts once), so repetition never climbs a tier (old weights let five
// text mentions beat a heading).
const SCORE = {
  exactName: 40,
  nameContains: 24,
  pathContains: 12,
  heading: 6,
  bodyOccurrence: 1,
  /** Past this, more mentions of the same word stop meaning more relevance. */
  bodyCap: 5,
};

export function searchNotes(notes: readonly Note[], rawQuery: string, options: SearchOptions = {}): SearchHit[] {
  const wanted = terms(rawQuery);
  if (wanted.length === 0) return [];

  const limit = options.limit ?? 200;
  const snippetCount = options.snippets ?? 3;
  const hits: SearchHit[] = [];

  for (const note of notes) {
    // Past 25 MB main never reads a note, so there is nothing of it to search;
    // App leaves it out, and should its answer slip through it is not text.
    if (note.content === TOO_LARGE_TO_OPEN) continue;
    let cached = searchCache.get(note);
    if (!cached || cached.path !== note.path || cached.content !== note.content) {
      cached = { path: note.path, content: note.content, lowerPath: note.path.toLowerCase(), lowerName: basename(note.path).toLowerCase(), lowerBody: note.content.toLowerCase() };
      searchCache.set(note, cached);
    }
    const { lowerPath, lowerName, lowerBody } = cached;

    // Every term has to appear somewhere in this note.
    if (!wanted.every((t) => lowerName.includes(t) || lowerPath.includes(t) || lowerBody.includes(t))) continue;

    let score = 0;
    let titleMatch = false;

    for (const term of wanted) {
      if (lowerName === term) { score += SCORE.exactName; titleMatch = true; }
      else if (lowerName.includes(term)) { score += SCORE.nameContains; titleMatch = true; }
      if (lowerPath.includes(term) && !lowerName.includes(term)) score += SCORE.pathContains;
      score += Math.min(countOccurrences(lowerBody, term), SCORE.bodyCap) * SCORE.bodyOccurrence;
    }

    // Headings are what a note says it is about, so a match there outranks the
    // same word buried in a paragraph. Once per term, however many headings.
    const lines = note.content.split(/\r?\n/);
    const matches: SearchMatch[] = [];
    const inHeading = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lower = line.toLowerCase();
      if (!wanted.some((t) => lower.includes(t))) continue;
      if (/^\s{0,3}#{1,6}\s/.test(line)) for (const t of wanted) if (lower.includes(t)) inHeading.add(t);
      if (matches.length < snippetCount) matches.push({ line: i + 1, text: line.trim() });
    }
    score += inHeading.size * SCORE.heading;

    hits.push(note.truncated ? { path: note.path, score, titleMatch, matches, truncated: true } : { path: note.path, score, titleMatch, matches });
  }

  // Score first; ties broken by path so the order never wobbles between renders.
  hits.sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
  return hits.slice(0, limit);
}

/** Just the paths, for callers that only need to filter something by them. */
export function searchPaths(notes: readonly Note[], rawQuery: string, options?: SearchOptions): string[] {
  return searchNotes(notes, rawQuery, options).map((hit) => hit.path);
}
