import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { MigrationItems, type MigrationItemRow } from "@maple/db/tables"

/** Lists an imported issue among what the migration moved, with the issue of Maple it became. */
export const saveIssueItem = (
	db: MapleDb,
	{
		orgId,
		migrationId,
		tool,
		sourceId,
		...found
	}: Pick<
		MigrationItemRow,
		"orgId" | "migrationId" | "tool" | "sourceId" | "sourceUrl" | "name" | "mapleId"
	>,
	now: number,
) => {
	const item = { ...found, state: "created" as const, reason: null, updatedAt: now }
	return db.run(
		PG.insertInto(MigrationItems)
			.values({
				id: randomUUID(),
				orgId,
				migrationId,
				tool,
				kind: "issue",
				sourceId,
				checkState: "unchecked",
				check: null,
				createdAt: now,
				...item,
			})
			.onConflictDoUpdate({ target: ["migrationId", "tool", "kind", "sourceId"], set: item }),
	)
}
