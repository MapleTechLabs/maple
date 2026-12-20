/**
 * Uploaded JavaScript source maps, one object per file at `v1/<orgId>/<fileId>`. The api writes
 * and reads them, the alerting Worker reads them (read-only) to group errors on mapped frames, and
 * the org-eraser Worker deletes a deleted org's prefix. Stage-isolated.
 * No lifecycle rule: retention is by last use, swept in code with the `source_map_files` rows.
 * Never add or change `locationHint` or `jurisdiction`: either replaces the
 * name-pinned bucket, which GC then deletes. Colocation needs a new bucket.
 */
import { mapleR2Bucket } from "./r2.ts"

export const SourceMapsBucket = mapleR2Bucket("source-maps", "source-maps")
