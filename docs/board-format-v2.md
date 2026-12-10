# Board format version 2

Version 2 retains the version 1 fields and adds `stroke` objects. Each stroke has the common object geometry plus `tool` (`pen` or `highlighter`), `color` (`#RRGGBB`), `strokeWidth` (positive, at most 128 world units), and `points` (1–5,000 `{x, y}` pairs). Point coordinates are finite numbers from 0 to 1, relative to the object bounding box. A single point represents a dot. Highlighters render at 35% opacity. Strokes participate in object ordering, selection, frames, movement, resizing, copying, and deletion.

Readers accept valid version 1 and 2 boards. New boards and subsequent saves use version 2; reading a version 1 board alone does not rewrite it. Unsupported versions and invalid strokes remain read-only, preserving the original file. Unknown fields continue to round-trip.

`commentThreads` is an optional document field. A thread has a unique `id`, a boolean `resolved` flag, and one to 50 `comments` ordered by posting. Each comment has plain `text` (up to 4,000 characters) and a `createdAt` timestamp in Unix milliseconds. A board may hold up to 250 threads. The optional `objectId` refers to an object on the board. Removing that object leaves its thread intact. Comments travel with a copied or synced board file. The countdown is session state and does not affect the file.
