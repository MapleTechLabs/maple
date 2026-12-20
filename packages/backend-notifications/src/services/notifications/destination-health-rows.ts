import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertDestinations, type AlertDestinationRow } from "@maple/db/tables"

/** Reset a destination's consecutive failure streak after a successful delivery. */
export const clearDestinationFailureStreakRow = (
	db: MapleDb,
	destinationId: AlertDestinationRow["id"],
	currentTime: number,
) =>
	db.run(
		PG.update(AlertDestinations)
			.set({
				consecutiveFailures: 0,
				lastFailureAt: null,
				updatedAt: currentTime,
			})
			.where(($) => [$.id.eq(destinationId), $.consecutiveFailures.gte(1)]),
	)

/**
 * Increment a destination's terminal failure streak and atomically disable it once
 * `disableAfterFailures` is reached.
 */
export const recordTerminalDestinationFailureRow = (
	db: MapleDb,
	options: {
		readonly destinationId: AlertDestinationRow["id"]
		readonly currentTime: number
		readonly reason: string
		readonly disableAfterFailures: number
	},
) =>
	db.run(
		PG.update(AlertDestinations)
			.set(($) => {
				const crossesThreshold = $.consecutiveFailures.add(1).gte(options.disableAfterFailures)
				const columns = AlertDestinations.columns
				return {
					consecutiveFailures: $.consecutiveFailures.add(1),
					lastFailureAt: options.currentTime,
					updatedAt: options.currentTime,
					enabled: PG.caseWhen(
						[[crossesThreshold, PG.typedValue(columns.enabled, false)]],
						$.enabled,
					),
					disabledAt: PG.caseWhen(
						[[crossesThreshold, PG.typedValue(columns.disabledAt, options.currentTime)]],
						$.disabledAt,
					),
					disabledReason: PG.caseWhen(
						[[crossesThreshold, PG.typedValue(columns.disabledReason, options.reason)]],
						$.disabledReason,
					),
				}
			})
			.where(($) => [$.id.eq(options.destinationId), $.enabled.eq(true)])
			.returning("consecutiveFailures", "enabled"),
	)
