# Board format version 4

Readers accept versions 1 through 4. Opening a board leaves its version unchanged. Saves follow the [version 3 rules](board-format-v3.md) until a version 4 feature is used. A version 4 board stays at version 4 even after its last new feature is removed. Earlier versions cannot contain any of the additions below, including empty `layers` or `tours` arrays. Unknown extra fields survive a round trip.

## Layers

The optional document array `layers` holds up to 50 layers. Each layer has a unique `id` (1–256 characters), a `name` (1–200 characters) and two booleans, `visible` and `locked`. Any object may have a `layerId` matching an entry in this array. Omit it for an object without a layer.

## Connectors and shapes

Connectors may have a numeric `width` from 1 to 12 and a `dash` of `solid`, `dashed` or `dotted`. The existing boolean `dashed` remains valid. Shape objects also accept `terminator`, `parallelogram`, `triangle` and `cylinder` as their `shape`. Their text, fill, stroke and geometry follow the existing shape rules.

## Charts and cards

Both object types use the common object geometry and require a workspace-relative `path` ending in `.csv` or `.db`. The same restrictions as for `file` apply, including the 4,096-character limit, forward slashes and no absolute paths, URLs, empty segments or traversal.

| Type | Required in addition to `path` | Optional |
| --- | --- | --- |
| `chart` | `chart` (`bar`, `line` or `pie`), `xColumn`, `yColumn` | `table` |
| `card` | `rowKey` | `fields`, an array of up to 20 strings |

Each column name, table name, row key and entry in `fields` is a string of 1–256 characters.

## Tours

The optional document array `tours` holds up to 50 tours. Each tour has an `id` (1–256 characters), a `name` (1–200 characters) and an ordered `steps` array with up to 200 entries. Each step requires finite `x` and `y` coordinates from −1,000,000 to 1,000,000, a numeric `zoom` from 0.05 to 4 and a `note` string of up to 2,000 characters. The note may be empty.
