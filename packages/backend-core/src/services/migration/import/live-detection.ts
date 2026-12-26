// Finds the moment each service's own data began to arrive in Maple. History is imported up to it.

import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	MigrationServices,
	type MigrationPullRequestRow,
	type MigrationRow,
	type MigrationServiceRow,
} from "@maple/db/tables"
import { MIGRATION_DAY_MS, type MigrationLiveSince } from "@maple/domain/migration/model"
import { firstLiveAt, movingServices, serviceLiveSince } from "@maple/domain/migration/next-step"
import type { MigrationId, OrgId } from "@maple/primitives"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, DateTime, Effect, Number as Num, Option } from "effect"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { writeActivity } from "../migration-activity"

/** Also how long a service's other signals are looked for once its first one arrived. */
const LOOK_BACK_MS = MIGRATION_DAY_MS
/** The first look after a merge: people and agents report one late. */
const FIRST_LOOK_BACK_MS = Num.multiply(7, MIGRATION_DAY_MS)

const MINUTE_MS = 60_000
const HOUR_MS = Num.multiply(60, MINUTE_MS)
/** While the pull requests wait for a person. */
const LOOK_WHILE_OPEN_MS = Num.multiply(5, MINUTE_MS)
/** How long after the last merge or first live data to look how often. */
const LOOKS = [
	{ within: Num.multiply(180, MINUTE_MS), every: MINUTE_MS },
	{ within: Num.multiply(7, MIGRATION_DAY_MS), every: Num.multiply(15, MINUTE_MS) },
] as const
const LOOK_LATER_MS = Num.multiply(60, MINUTE_MS)

/**
 * The next full `stepMs`. A migration may be woken from several sides; answering all of them with the
 * same time makes one wake of them again.
 */
export const nextFull = (stepMs: number, now: number) =>
	Num.sum(Num.subtract(now, Num.remainder(now, stepMs)), stepMs)

const NOT_PRODUCTION =
	/(?:^|[-_./ ])(?:dev|develop|development|local|localhost|test|testing|stage|staging|stg|preview|qa|uat|sandbox|ci|pr)(?=[-_./ \d]|$)/iu

/**
 * Whether live data of this environment counts as the switch. A service on a laptop or a preview
 * sends long before the deploy. An environment without a name or with an unusual one counts here;
 * `readLiveServices` waits with the ones without a name until something is merged.
 */
export const isProductionEnvironment = (environment: string): boolean => !NOT_PRODUCTION.test(environment)

const LIVE_SIGNALS = ["traces", "logs", "metrics"] as const satisfies ReadonlyArray<keyof MigrationLiveSince>

const isIncomplete = (service: MigrationServiceRow, now: number) => {
	if (Arr.every(LIVE_SIGNALS, (signal) => service.liveSince[signal] !== null)) return false
	const first = serviceLiveSince(service.liveSince)
	return first === null || Num.subtract(now, first) < LOOK_BACK_MS
}

/**
 * The services worth asking the warehouse about, since when, and when to ask. Null when there is
 * nothing to find. One that was left out counts as long as more may be imported: its history is
 * imported too, and it may go live all the same.
 */
export const liveSearchOf = (
	{
		liveLookedAt,
		createdAt,
		importState,
	}: Pick<MigrationRow, "liveLookedAt" | "createdAt" | "importState">,
	services: ReadonlyArray<MigrationServiceRow>,
	pullRequests: ReadonlyArray<MigrationPullRequestRow>,
	now: number,
) => {
	const sends = Arr.filter(pullRequests, ({ purpose, state }) => purpose === "send" && state !== "closed")
	// Of one that was merged before it was reported, nobody knows when: some time after the start.
	const opened = Arr.map(sends, (pullRequest) =>
		pullRequest.state === "merged" && pullRequest.stateChangedAt === pullRequest.createdAt
			? createdAt
			: pullRequest.createdAt,
	)
	const merged = Arr.map(
		Arr.filter(sends, ({ state }) => state === "merged"),
		(pullRequest) => pullRequest.stateChangedAt,
	)
	const moving = movingServices(services)
	const isImportOver = importState === "done" && Arr.every(moving, ({ liveSince }) => liveSince !== null)
	const incomplete = Arr.filter(
		services,
		(service) => !(service.skipped && isImportOver) && isIncomplete(service, now),
	)
	if (!Arr.isReadonlyArrayNonEmpty(opened) || incomplete.length === 0) return null

	const lastMerge = Arr.isReadonlyArrayNonEmpty(merged) ? Arr.max(merged, Num.Order) : null
	const firstLive = firstLiveAt(moving)
	const since =
		lastMerge === null || firstLive === null ? (lastMerge ?? firstLive) : Num.max(lastMerge, firstLive)
	const every =
		since === null
			? LOOK_WHILE_OPEN_MS
			: Option.match(
					Arr.findFirst(LOOKS, ({ within }) => Num.subtract(now, since) < within),
					{ onNone: () => LOOK_LATER_MS, onSome: (look) => look.every },
				)
	const isFirstAfterMerge = lastMerge !== null && (liveLookedAt === null || liveLookedAt < lastMerge)
	return {
		services: incomplete,
		from: Num.max(
			Arr.min(opened, Num.Order),
			Num.subtract(now, isFirstAfterMerge ? FIRST_LOOK_BACK_MS : LOOK_BACK_MS),
		),
		/** Rows that name no environment may be a test of the agent until something is merged. */
		takesUnnamed: lastMerge !== null,
		createdAt,
		/** When the last one was merged. Null while one is open. */
		mergedAt: Arr.every(sends, ({ state }) => state === "merged") ? lastMerge : null,
		/** When the next look is due: now when it is not later than that. */
		dueAt: liveLookedAt === null ? now : nextFull(every, liveLookedAt),
	}
}

type LiveSearch = NonNullable<ReturnType<typeof liveSearchOf>>

/** Of the rows Maple has already only the hour is known, so none would count in the first one of a day. */
const switchAt = (mergedAt: number) => {
	const day = DateTime.toEpochMillis(DateTime.startOf(DateTime.makeUnsafe(mergedAt), "day"))
	return Num.subtract(mergedAt, day) < HOUR_MS ? day : mergedAt
}

export interface LiveService {
	readonly service: string
	readonly liveSince: MigrationLiveSince
	/** Nothing of it had arrived before. */
	readonly isNew: boolean
}

/**
 * Asks the warehouse for the first production rows of these services. Only services with news come
 * back. What a service sent before the migration began says nothing about its switch: that is when
 * everything is merged, or the first row of a signal it did not send.
 */
export const readLiveServices = Effect.fn("MigrationImport.readLiveServices")(function* (
	warehouse: Pick<WarehouseQueryServiceApi, "compiledQuery">,
	orgId: OrgId,
	search: LiveSearch,
	now: number,
) {
	const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
	const window = {
		orgId,
		startTime: formatWarehouseDateTime(search.from),
		endTime: formatWarehouseDateTime(now),
	}
	const arrived = yield* warehouse.compiledQuery(
		tenant,
		CH.compile(CH.migrationArrivedQuery(Arr.map(search.services, ({ service }) => service)), window),
		{ profile: "discovery", context: "migrationArrived" },
	)
	const hasNews = ({ service, liveSince }: MigrationServiceRow) =>
		Arr.some(
			arrived,
			(row) =>
				row.service === service &&
				Arr.some(LIVE_SIGNALS, (signal) => liveSince[signal] === null && row[signal] > 0),
		)
	const arrivedServices = Arr.filter(search.services, hasNews)
	const sentBefore =
		arrivedServices.length === 0
			? []
			: yield* warehouse.compiledQuery(
					tenant,
					CH.compileUnion(
						CH.migrationFirstLiveQuery(Arr.map(arrivedServices, ({ service }) => service)),
						{
							orgId,
							startTime: formatWarehouseDateTime(Num.subtract(search.createdAt, LOOK_BACK_MS)),
							endTime: formatWarehouseDateTime(search.createdAt),
						},
					),
					{ profile: "discovery", context: "migrationSentBefore" },
				)
	const wasSent = (service: string, signals: ReadonlyArray<string>) =>
		Arr.some(
			sentBefore,
			(row) =>
				row.service === service &&
				Arr.contains(signals, row.signal) &&
				isProductionEnvironment(row.environment),
		)
	const { mergedAt } = search
	const withNews = Arr.filter(
		arrivedServices,
		({ service }) => mergedAt !== null || !wasSent(service, LIVE_SIGNALS),
	)
	yield* Effect.annotateCurrentSpan({
		"maple.org_id": orgId,
		"maple.migration.services_missing": search.services.length,
		"maple.migration.services_arrived": withNews.length,
	})
	if (withNews.length === 0) return []
	const firstRows = yield* warehouse.compiledQuery(
		tenant,
		CH.compileUnion(CH.migrationFirstLiveQuery(Arr.map(withNews, ({ service }) => service)), window),
		{ profile: "discovery", context: "migrationFirstLive" },
	)
	const firstSeen = (service: string, signal: keyof MigrationLiveSince) => {
		const times = Arr.map(
			Arr.filter(
				firstRows,
				(row) =>
					row.service === service &&
					row.signal === signal &&
					(row.environment === "" ? search.takesUnnamed : isProductionEnvironment(row.environment)),
			),
			(row) => parseWarehouseDateTime(row.firstSeen),
		)
		if (!Arr.isReadonlyArrayNonEmpty(times)) return null
		const first = Arr.min(times, Num.Order)
		return mergedAt !== null && wasSent(service, [signal]) ? Num.max(first, switchAt(mergedAt)) : first
	}
	const found = Arr.map(withNews, ({ service, liveSince }) => ({
		service,
		before: liveSince,
		liveSince: {
			traces: liveSince.traces ?? firstSeen(service, "traces"),
			logs: liveSince.logs ?? firstSeen(service, "logs"),
			metrics: liveSince.metrics ?? firstSeen(service, "metrics"),
		},
	}))
	return Arr.map(
		Arr.filter(found, ({ before, liveSince }) =>
			Arr.some(LIVE_SIGNALS, (signal) => liveSince[signal] !== before[signal]),
		),
		({ service, before, liveSince }): LiveService => ({
			service,
			liveSince,
			isNew: serviceLiveSince(before) === null,
		}),
	)
})

/** Stores when these services went live and tells the person about each new one. */
export const saveLiveServices = Effect.fnUntraced(function* (
	db: MapleDb,
	migration: { readonly orgId: OrgId; readonly id: MigrationId },
	services: ReadonlyArray<LiveService>,
	now: number,
) {
	yield* Effect.forEach(
		services,
		({ service, liveSince, isNew }) =>
			db
				.run(
					PG.update(MigrationServices)
						.set({ liveSince, updatedAt: now })
						.where(($) => [
							$.orgId.eq(migration.orgId),
							$.migrationId.eq(migration.id),
							$.service.eq(service),
						]),
				)
				.pipe(
					Effect.andThen(
						isNew
							? writeActivity(db, migration, "maple", now, [
									{ tone: "ok", text: `${service} is sending to Maple` },
								])
							: Effect.void,
					),
				),
		{ discard: true },
	)
})
