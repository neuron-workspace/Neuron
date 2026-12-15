/** Bound concurrent IPC reads while preserving the order of the note list. */
export async function readNotesBatched(paths: string[], read: (path: string) => Promise<string>, current: () => boolean) {
  const data: Array<{ path: string; content: string }> = [];
  for (let i = 0; i < paths.length && current(); i += 32) {
    const batch = await Promise.all(paths.slice(i, i + 32).map(async (path) => ({ path, content: await read(path) })));
    data.push(...batch);
  }
  return data;
}
