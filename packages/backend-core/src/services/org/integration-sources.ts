import type { MapleDb } from "@maple/db/client"
import {
	type AwsConnectionRow,
	AwsConnections,
	GcpConnectors,
	OAuthConnections,
	PlanetscaleConnections,
	RailwayConnections,
	ScrapeTargets,
	Sources,
	SupabaseConnections,
	VcsInstallations,
	VercelConnections,
} from "@maple/db/tables"
import { AWS_METRICS_OFF, AWS_NO_DELIVERY, awsStreamState } from "@maple/domain/aws"
import type { SourceResourceCount } from "@maple/domain/source-health"
import { SourcePublicId } from "@maple/domain/http/v2"
import type { OrgId, PullSourcePlatform, SourceId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Number as Num, Array as Arr, Effect, Schema, Record as Rec, Option } from "effect"
import {
	isPausedAt,
	newSourceId,
	type PullSourceRef,
	pullSourceRow,
	type SourceHealthOverrides,
} from "./source-rows"

const SCRAPE_MIN_STALE_MS = Num.multiply(Num.multiply(10, 60), 1000)

/** How long a scrape target may go without a good scrape: ten intervals, at least 10 minutes. */
export const scrapeStaleAfterMs = (scrapeIntervalSeconds: number) =>
	Num.ReducerMax.combine(SCRAPE_MIN_STALE_MS, Num.multiply(Num.multiply(scrapeIntervalSeconds, 10), 1000))

const encodeSourceId = Schema.encodeSync(SourcePublicId)

/** The `src_` id pollers stamp as `maple_source_id`. */
export const publicSourceId = (id: SourceId) => encodeSourceId(id)

/** Display names for integration sources, given when an integration connects. */
export const integrationSourceName = {
	prometheus: (target: { readonly name: string }) => target.name,
	gcp: (connector: { readonly scopeId: string }) => `Google Cloud ${connector.scopeId}`,
	railway: (connection: { readonly workspaceNames: string | null }) =>
		connection.workspaceNames ?? "Railway",
	vercel: (connection: { readonly teamName: string }) => connection.teamName,
	planetscale: (organization: string | undefined) =>
		organization === undefined ? "PlanetScale" : `PlanetScale ${organization}`,
	cloudflare: (connection: { readonly externalAccountName: string | null }) =>
		connection.externalAccountName ?? "Cloudflare",
	github: (installation: { readonly accountLogin: string }) => `GitHub ${installation.accountLogin}`,
	aws: (connection: { readonly accountId: string }) => `AWS ${connection.accountId}`,
	supabase: (organization: { readonly name: string }) => `Supabase ${organization.name}`,
} satisfies Record<PullSourcePlatform, (owner: never) => string>

/** A new integration source. Create it in the transaction that writes the row pointing at it. */
export const createIntegrationSource = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	ref: PullSourceRef,
	now: number,
) {
	const id = newSourceId()
	yield* db.run(PG.insertInto(Sources).values({ ...pullSourceRow(orgId, ref, now), id }))
	return id
})

/**
 * Upserts an integration row with its source: the source of the row it replaces, or a new one.
 * A source created for a row that lost the race to a concurrent upsert is deleted again.
 */
export const upsertWithSource = <Row extends { readonly sourceId: SourceId | null }, E1, E2>(
	db: MapleDb,
	orgId: OrgId,
	ref: PullSourceRef,
	now: number,
	current: Effect.Effect<SourceId | null, E1>,
	upsert: (sourceId: SourceId) => Effect.Effect<Row | undefined, E2>,
) =>
	Effect.gen(function* () {
		const existing = yield* current
		const sourceId = existing ?? (yield* createIntegrationSource(db, orgId, ref, now))
		const row = yield* upsert(sourceId)
		if (existing === null && row?.sourceId !== sourceId) {
			yield* deleteSourcesOf(db, orgId, [{ sourceId }])
		}
		return row
	})

/**
 * Deletes the integration sources of `rows` and, through `ON DELETE CASCADE`, every row that still
 * sends as them. `platform` limits it to sources of that platform.
 */
export const deleteSourcesOf = (
	db: MapleDb,
	orgId: OrgId,
	rows: ReadonlyArray<{ readonly sourceId: SourceId | null }>,
	platform?: PullSourcePlatform,
) => {
	const ids = Arr.flatMap(rows, (row) => (row.sourceId === null ? [] : [row.sourceId]))
	return ids.length === 0
		? Effect.void
		: db
				.run(
					PG.deleteFrom(Sources).where(($) => [
						$.orgId.eq(orgId),
						PG.inList($.id, ids),
						$.kind.eq("integration"),
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(platform), (platform) =>
								$.platform.eq(platform),
							),
						),
					]),
				)
				.pipe(Effect.asVoid)
}

/**
 * Whether one integration row's source is paused; a row not linked yet is not. Pollers skip a
 * paused source instead of reading data the gateway would drop.
 */
export const isSourcePaused = (db: MapleDb, sourceId: SourceId | null, now: number) =>
	sourceId === null
		? Effect.succeed(false)
		: db
				.run(
					PG.from(Sources)
						.select("pausedAt", "pausedUntil")
						.where(($) => [$.id.eq(sourceId)])
						.limit(1),
				)
				.pipe(Effect.map(([source]) => source !== undefined && isPausedAt(source, now)))

/**
 * What one poll tick found, written onto the integration's source for its health. `resources` is
 * undefined when the tick did not count them, as most pollers forward a count they may lack.
 */
export type PollOutcome =
	| { readonly _tag: "Ok"; readonly resources?: SourceResourceCount | undefined }
	| {
			readonly _tag: "Failed"
			readonly error: string
			readonly resources?: SourceResourceCount | undefined
	  }
	/** The grant is revoked, suspended or rejected: nothing can be read until it is reconnected. */
	| { readonly _tag: "Disconnected"; readonly reason: string }

/** A tick that changes nothing rewrites the row at most once a minute. */
const POLL_REPORT_INTERVAL_MS = 60_000

const pollError = (outcome: PollOutcome) =>
	outcome._tag === "Ok" ? null : outcome._tag === "Failed" ? outcome.error : outcome.reason

/**
 * Whether a tick changes what its source last recorded, or the record is over a minute old. The
 * same test `reportPoll` writes with, for a caller that already holds the source's poll state.
 */
export const pollReportDue = (
	current: {
		readonly lastPollAt: number | null
		readonly lastPollError: string | null
		readonly disconnectedAt: number | null
	},
	outcome: PollOutcome,
	now: number,
) =>
	current.lastPollAt === null ||
	current.lastPollAt < Num.subtract(now, POLL_REPORT_INTERVAL_MS) ||
	(outcome._tag === "Disconnected") !== (current.disconnectedAt !== null) ||
	pollError(outcome) !== current.lastPollError

/** Records a poll tick on its source; a row not linked yet has nowhere to record it. */
export const reportPoll = (db: MapleDb, sourceId: SourceId | null, outcome: PollOutcome, now: number) => {
	if (sourceId === null) return Effect.void
	const error = pollError(outcome)
	const tick: PG.UpdateSetOf<typeof Sources> = {
		lastPollAt: now,
		lastPollError: error,
		disconnectedAt: outcome._tag === "Disconnected" ? now : null,
		pollResources: outcome._tag === "Disconnected" ? null : (outcome.resources ?? null),
	}
	const set = outcome._tag === "Ok" ? { ...tick, lastPollOkAt: now } : tick
	return db
		.run(
			PG.update(Sources)
				.set(set)
				.where(($) => [
					$.id.eq(sourceId),
					PG.or(
						$.lastPollAt.isNull(),
						$.lastPollAt.lt(Num.subtract(now, POLL_REPORT_INTERVAL_MS)),
						outcome._tag === "Disconnected"
							? $.disconnectedAt.isNull()
							: $.disconnectedAt.isNotNull(),
						error === null
							? $.lastPollError.isNotNull()
							: PG.or($.lastPollError.isNull(), $.lastPollError.neq(error)),
					),
				]),
		)
		.pipe(Effect.asVoid)
}

/** The `src_` id a row stamps as `maple_source_id`; undefined for a row not linked yet. */
export const stampedSourceId = (sourceId: SourceId | null) =>
	sourceId === null ? undefined : publicSourceId(sourceId)

const SCRAPING_OFF = "Scraping is turned off"

/** What a Prometheus source's targets add to its health: off when none is enabled, else their slowest window. */
const scrapeOverrides = (
	group: ReadonlyArray<{ readonly enabled: boolean; readonly scrapeIntervalSeconds: number }>,
): SourceHealthOverrides => {
	const enabled = Arr.filter(group, (target) => target.enabled)
	return enabled.length === 0
		? { turnedOff: SCRAPING_OFF }
		: {
				staleAfterMs: Num.ReducerMax.combineAll(
					Arr.map(enabled, (target) => scrapeStaleAfterMs(target.scrapeIntervalSeconds)),
				),
			}
}

const overridesBySource = (
	targets: ReadonlyArray<{
		readonly sourceId: SourceId | null
		readonly enabled: boolean
		readonly scrapeIntervalSeconds: number
	}>,
) => {
	const bySource = Arr.groupBy(
		Arr.flatMap(targets, (target) =>
			target.sourceId === null ? [] : [{ ...target, sourceId: target.sourceId }],
		),
		(target) => target.sourceId,
	)
	return new Map(
		Arr.map(Rec.values(bySource), (group): readonly [SourceId, SourceHealthOverrides] => [
			group[0].sourceId,
			scrapeOverrides(group),
		]),
	)
}

type AwsHealthRow = Pick<
	AwsConnectionRow,
	| "sourceId"
	| "verifiedAt"
	| "metricStream"
	| "metricStreamChangedAt"
	| "streamLastReceivedAt"
	| "streamLastError"
>

/**
 * What an AWS connection adds to its source's health: the stream is all it reads, so no stream is
 * off, and a refused delivery or a stream that never delivered fails. Its last delivery counts as
 * data, so the source is not stale while `sources.last_used_at` lags the stream.
 */
export const awsHealthOverrides = (connection: AwsHealthRow, now: number): SourceHealthOverrides => {
	const state = awsStreamState(
		{
			verifiedAt: connection.verifiedAt,
			metricStream: connection.metricStream,
			metricStreamChangedAt: connection.metricStreamChangedAt,
			metricsLastReceivedAt: connection.streamLastReceivedAt,
			metricsLastError: connection.streamLastError,
		},
		now,
	)
	switch (state._tag) {
		// Before the role is deployed the setup is still being done: the source stays pending.
		case "off":
			return connection.verifiedAt === null ? {} : { turnedOff: AWS_METRICS_OFF }
		case "refused":
			return { failing: state.error }
		case "undelivered":
			return { failing: AWS_NO_DELIVERY }
		case "waiting":
			return {}
		case "silent":
		case "delivering":
			return { deliveredAt: state.receivedAt }
	}
}

const AWS_HEALTH_COLUMNS = [
	"id",
	"sourceId",
	"verifiedAt",
	"metricStream",
	"metricStreamChangedAt",
	"streamLastReceivedAt",
	"streamLastError",
] as const

const readAwsHealth = (db: MapleDb, orgId: OrgId) =>
	db.run(
		PG.from(AwsConnections)
			.select(...AWS_HEALTH_COLUMNS)
			.where(($) => [$.orgId.eq(orgId)]),
	)

const awsOverridesBySource = (connections: ReadonlyArray<AwsHealthRow>, now: number) =>
	Arr.flatMap(connections, (connection): ReadonlyArray<readonly [SourceId, SourceHealthOverrides]> =>
		connection.sourceId === null ? [] : [[connection.sourceId, awsHealthOverrides(connection, now)]],
	)

/** What each of an org's integration sources' own rows add to its health: scrape targets, AWS streams. */
export const readHealthOverrides = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId, now: number) {
	const [targets, connections] = yield* Effect.all(
		[
			db.run(
				PG.from(ScrapeTargets)
					.select("sourceId", "enabled", "scrapeIntervalSeconds")
					.where(($) => [$.orgId.eq(orgId), $.managedBy.isNull()]),
			),
			readAwsHealth(db, orgId),
		],
		{ concurrency: "unbounded" },
	)
	return new Map([...overridesBySource(targets), ...awsOverridesBySource(connections, now)])
})

/**
 * For each of an org's integration sources: the integration row it stands for (a scrape target,
 * a connector, a connection; a PlanetScale-managed target sends as its connection), and what its
 * scrape targets and AWS streams add to its health.
 */
export const readSourceOwners = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId, now: number) {
	// Keyed by every pull platform, so a new integration's rows cannot go unlinked from their source.
	const owners = yield* Effect.all(
		{
			prometheus: db.run(
				PG.from(ScrapeTargets)
					.select("id", "sourceId", "enabled", "scrapeIntervalSeconds")
					.where(($) => [$.orgId.eq(orgId), $.managedBy.isNull()]),
			),
			aws: readAwsHealth(db, orgId),
			gcp: db.run(
				PG.from(GcpConnectors)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			railway: db.run(
				PG.from(RailwayConnections)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			vercel: db.run(
				PG.from(VercelConnections)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			planetscale: db.run(
				PG.from(PlanetscaleConnections)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			supabase: db.run(
				PG.from(SupabaseConnections)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
			// Only Cloudflare OAuth grants own a source; Supabase and PlanetScale link theirs on their own rows.
			cloudflare: db.run(
				PG.from(OAuthConnections)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId), $.sourceId.isNotNull()]),
			),
			github: db.run(
				PG.from(VcsInstallations)
					.select("id", "sourceId")
					.where(($) => [$.orgId.eq(orgId)]),
			),
		} satisfies Record<
			PullSourcePlatform,
			Effect.Effect<ReadonlyArray<{ readonly id: string; readonly sourceId: SourceId | null }>, unknown>
		>,
		{ concurrency: "unbounded" },
	)
	const linked = Arr.flatMap(Rec.values(owners).flat(), (owner) =>
		owner.sourceId === null ? [] : [[owner.sourceId, owner.id] as const],
	)
	return {
		integrationIds: new Map(linked),
		overrides: new Map([
			...overridesBySource(owners.prometheus),
			...awsOverridesBySource(owners.aws, now),
		]),
	}
})
