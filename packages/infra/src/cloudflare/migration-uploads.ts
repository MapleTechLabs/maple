/**
 * History and issues a coding agent uploads from another tool, one gzipped file per part of a day at
 * `v1/<orgId>/<migrationId>/…`. The api checks and writes them, the pollers Worker imports and
 * deletes them, and the org-eraser Worker deletes a deleted org's prefix. Stage-isolated.
 * A file lives until it is imported or its migration ends. The rule only catches what a crash left.
 * Never add or change `locationHint` or `jurisdiction`: either replaces the
 * name-pinned bucket, which GC then deletes. Colocation needs a new bucket.
 */
import { Number as Num } from "effect"
import { mapleR2Bucket } from "./r2.ts"

const DAY_SECONDS = Num.multiply(Num.multiply(24, 60), 60)

export const MigrationUploadsBucket = mapleR2Bucket("migration-uploads", "migration-uploads", {
	extra: () => ({
		lifecycleRules: [
			{
				id: "expire-migration-uploads",
				enabled: true,
				prefix: "v1/",
				deleteObjectsTransition: {
					condition: { type: "Age", maxAge: Num.multiply(90, DAY_SECONDS) },
				},
			},
		],
	}),
})
