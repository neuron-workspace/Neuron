import { parseFrontmatter, serializeFrontmatter } from '../../../shared/frontmatter';

export type MarkResult =
  | { kind: 'changed'; text: string }
  | { kind: 'already' }
  /** Not marked: unreadable (readNote's "Error:" answer), properties that do not parse (rewriting would lose them), or private. */
  | { kind: 'unreadable' | 'invalid' | 'private' };

/** Only notes are published (the build reads `.md`); folders are expanded to the notes in them. */
export const isPublishable = (path: string) => /\.md$/i.test(path);

/**
 * The note's text with `publish: true` in its properties, through the serializer the properties
 * panel uses, so comments and the other keys stay as they were. Marking is not publishing: nothing
 * leaves the machine until the exact preview is confirmed in Settings.
 */
export function markForPublish(content: string): MarkResult {
  if (content.startsWith('Error:')) return { kind: 'unreadable' };
  const parsed = parseFrontmatter(content);
  if (parsed.hasFrontmatter && !parsed.valid) return { kind: 'invalid' };
  if (parsed.data.private === true) return { kind: 'private' };
  if (parsed.data.publish === true) return { kind: 'already' };
  const entries = Object.entries({ ...parsed.data, publish: true }).map(([key, value]) => ({ key, value }));
  return { kind: 'changed', text: serializeFrontmatter(content, entries) };
}

/** The notes a "Publish…" on this path covers: the note itself, or every note under the folder. */
export function notesToMark(path: string, folder: boolean, notes: readonly string[]): string[] {
  if (!folder) return isPublishable(path) ? [path] : [];
  const prefix = path ? `${path}/` : '';
  return notes.filter((note) => note.startsWith(prefix) && isPublishable(note) && !note.split('/').some((part) => part.startsWith('.')));
}
