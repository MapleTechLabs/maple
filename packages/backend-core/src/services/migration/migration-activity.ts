import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { MigrationActivity } from "@maple/db/tables"
import type { MigrationActivityTone, MigrationActor } from "@maple/domain/migration/model"
import type { MigrationId, OrgId } from "@maple/primitives"
import { Array as Arr, Effect, Number as Num } from "effect"

export interface MigrationActivityLine {
	readonly tone: MigrationActivityTone
	readonly text: string
	readonly detail?: string | null
}

/** Lines the person reads under "Activity", in this order. */
export const writeActivity = (
	db: MapleDb,
	migration: { readonly orgId: OrgId; readonly id: MigrationId },
	actor: MigrationActor,
	now: number,
	lines: ReadonlyArray<MigrationActivityLine>,
) =>
	Arr.isReadonlyArrayNonEmpty(lines)
		? db.run(
				PG.insertInto(MigrationActivity).values(
					Arr.map(lines, (line, index) => ({
						id: randomUUID(),
						orgId: migration.orgId,
						migrationId: migration.id,
						// A millisecond apart, so the lines of one report keep their order.
						at: Num.sum(now, index),
						actor,
						tone: line.tone,
						text: line.text,
						detail: line.detail ?? null,
					})),
				),
			)
		: Effect.succeed([])

const NAMES_IN_A_LINE = 5

/** "Sentry", "Sentry and Datadog", "a, b, c, d, e and 4 more". */
export const namesOf = (names: ReadonlyArray<string>): string => {
	const shown =
		names.length > Num.increment(NAMES_IN_A_LINE)
			? [...Arr.take(names, NAMES_IN_A_LINE), `${Num.subtract(names.length, NAMES_IN_A_LINE)} more`]
			: names
	const last = shown[Num.decrement(shown.length)] ?? ""
	return shown.length < 2 ? last : `${Arr.join(Arr.dropRight(shown, 1), ", ")} and ${last}`
}
