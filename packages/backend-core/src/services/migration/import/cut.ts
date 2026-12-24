// Which records of a file are left out because Maple has that data already: from the service itself,
// or from an earlier migration.

import type {
	MigrationHistorySignal,
	MigrationKnownDays,
	MigrationLiveSince,
} from "@maple/domain/migration/model"
import { utcDayOf } from "@maple/domain/migration/history-range"
import { serviceLiveSince } from "@maple/domain/migration/next-step"
import { Array as Arr, Number as Num, Option } from "effect"

export interface CutService {
	readonly service: string
	readonly skipped: boolean
	readonly liveSince: MigrationLiveSince
	readonly knownDays: MigrationKnownDays | null
}

/** What an earlier migration of the organization found out about a service. */
export type EarlierService = Omit<CutService, "skipped"> & {
	readonly migrationId: string
	/** Product events came to Maple from then on too: one of its tools had some. */
	readonly movedEvents: boolean
}

/**
 * When the live data of a signal began, or null while the service sends nothing. A signal that has
 * not arrived counts from the first of the service's others, because one deploy turns on all of them.
 */
export const liveFrom = (liveSince: MigrationLiveSince, signal: MigrationHistorySignal): number | null => {
	const first = serviceLiveSince(liveSince)
	return signal === "events" ? first : (liveSince[signal] ?? first)
}

/**
 * When a signal of a service went live in an earlier migration: the first time, if there were several.
 * Null for one that did not arrive then.
 */
export const liveBeforeOf = (
	earlier: ReadonlyArray<EarlierService>,
	service: string,
	signal: MigrationHistorySignal,
): number | null => {
	const times = Arr.getSomes(
		Arr.map(
			Arr.filter(earlier, (other) => other.service === service),
			({ liveSince, movedEvents }) =>
				Option.fromNullOr(
					signal !== "events"
						? liveSince[signal]
						: movedEvents
							? serviceLiveSince(liveSince)
							: null,
				),
		),
	)
	return Arr.isReadonlyArrayNonEmpty(times) ? Arr.min(times, Num.Order) : null
}

/**
 * Whether a record of this file at `atMs` is left out. A day an earlier migration imported of the same
 * tool and signal is left out as a whole: then nothing is there twice. A service that never went live
 * sends nothing twice, so its history has no end; one that was left out may be live all the same.
 * Without a service of the migration (events may name none, and tools hold names of their own) the
 * first live service that moves ends it, or its own live data where an earlier migration saw that.
 */
export const cutOf = (
	services: ReadonlyArray<CutService>,
	file: {
		readonly signal: MigrationHistorySignal
		readonly day: string
		readonly wasImportedBefore: boolean
		readonly earlier: ReadonlyArray<EarlierService>
	},
) => {
	const { signal, day, wasImportedBefore, earlier } = file
	const endOf = ({ service, liveSince }: CutService): number | null => {
		const end = liveFrom(liveSince, signal)
		const before = liveBeforeOf(earlier, service, signal)
		// The days after it are known one by one, except those of events.
		return before !== null && (signal === "events" || utcDayOf(before) === day)
			? Num.min(before, end ?? before)
			: end
	}
	const ends = new Map(Arr.map(services, (service) => [service.service, endOf(service)]))
	const known = Arr.getSomes(
		Arr.map(
			Arr.filter(services, ({ skipped }) => !skipped),
			({ service }) => Option.fromNullishOr(ends.get(service)),
		),
	)
	const firstEnd = Arr.isReadonlyArrayNonEmpty(known) ? Arr.min(known, Num.Order) : null
	// Services only an earlier migration knows.
	const others = Arr.filter(earlier, ({ service }) => !ends.has(service))
	const earlierEnds = Arr.map(others, ({ service }) => {
		const before = liveBeforeOf(earlier, service, signal)
		return [service, before === null ? firstEnd : Num.min(before, firstEnd ?? before)] as const
	})
	const allEnds = new Map([...earlierEnds, ...ends])
	const hasDay = new Set(
		signal === "events"
			? []
			: Arr.map(
					Arr.filter([...services, ...others], ({ knownDays }) =>
						Arr.contains(knownDays?.[signal] ?? [], day),
					),
					({ service }) => service,
				),
	)
	return (service: string | undefined, atMs: number): boolean => {
		const own = allEnds.get(service ?? "")
		if (wasImportedBefore || hasDay.has(service ?? "")) return true
		const end = own === undefined ? firstEnd : own
		return end !== null && atMs >= end
	}
}
