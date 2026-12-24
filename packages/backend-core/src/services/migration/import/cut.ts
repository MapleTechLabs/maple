// Which records of a file are left out because Maple has that data already: from the service itself,
// or from an earlier migration.

import type {
	MigrationHistorySignal,
	MigrationKnownDays,
	MigrationLiveSince,
} from "@maple/domain/migration/model"
import { serviceLiveSince } from "@maple/domain/migration/next-step"
import { Array as Arr, Number as Num, Option } from "effect"

export interface CutService {
	readonly service: string
	readonly skipped: boolean
	readonly liveSince: MigrationLiveSince
	readonly knownDays: MigrationKnownDays | null
}

/**
 * When the history of one service and signal ends, or null when it has no end: a service that never
 * went live or was left out sends nothing twice. A signal that has not arrived ends with the first
 * of the service's other signals, because one deploy turns on all of them.
 */
const endOf = (service: CutService, signal: MigrationHistorySignal): number | null => {
	if (service.skipped) return null
	const first = serviceLiveSince(service.liveSince)
	return signal === "events" ? first : (service.liveSince[signal] ?? first)
}

/**
 * Whether a record of this file at `atMs` is left out. A day an earlier migration imported of the same
 * tool and signal is left out as a whole: then nothing is there twice. Without a service of the
 * migration (events may name none, and tools hold names of their own) the first live service ends it.
 */
export const cutOf = (
	services: ReadonlyArray<CutService>,
	file: {
		readonly signal: MigrationHistorySignal
		readonly day: string
		readonly wasImportedBefore: boolean
	},
) => {
	const { signal, day, wasImportedBefore } = file
	const ends = new Map(Arr.map(services, (service) => [service.service, endOf(service, signal)]))
	const known = Arr.getSomes(Arr.map(Arr.fromIterable(ends.values()), Option.fromNullOr))
	const firstEnd = Arr.isReadonlyArrayNonEmpty(known) ? Arr.min(known, Num.Order) : null
	const hasDay = new Set(
		signal === "events"
			? []
			: Arr.map(
					Arr.filter(services, ({ knownDays }) => Arr.contains(knownDays?.[signal] ?? [], day)),
					({ service }) => service,
				),
	)
	return (service: string | undefined, atMs: number): boolean => {
		const own = ends.get(service ?? "")
		if (wasImportedBefore || hasDay.has(service ?? "")) return true
		const end = own === undefined ? firstEnd : own
		return end !== null && atMs >= end
	}
}
