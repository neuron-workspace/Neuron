# Board format version 3

Readers accept [version 2](board-format-v2.md), version 1 and version 3. Opening a board never upgrades the file. The first file link, code block, video or local vote requires version 3. Once upgraded, a board stays at version 3 through undo, clearing votes and deleting objects. Older readers that do not support version 3 should leave the file untouched.

All objects retain their existing geometry and may have an integer `votes` count from 0 to 999. A missing count means zero. Counts are local totals without voter records. Version 3 also adds three object types.

| Type | Required fields |
| --- | --- |
| `file` | Workspace-relative `path` ending in .md, .mdx, .db, .csv, .html, .board or .canvas and a plain `title` |
| `code` | Plain `language` label up to 128 characters and literal `code` up to 100,000 characters |
| `video` | Workspace-relative `path` ending in .mp4, .webm, .ogv, .mov or .m4v |

Paths follow the same rules as image references. They use forward slashes, have a 4,096-character limit and cannot contain a drive, URL, empty segment or traversal. Keep referenced files with the board when sharing a workspace. Code is displayed as text. Playback depends on available codecs.

Private mode masks sticky text in the board view and board exports until Reveal. The text remains readable in the underlying JSON. Private mode, active tools and selection are never persisted.
