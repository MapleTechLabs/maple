// Typed Releases Queries
//
// A release, for these queries, is a commit the moment it starts serving
// traffic: the service-overview rollups pre-extract `vcs.ref.head.revision` as
// `CommitSha` and key on it, so every row here is a GROUP BY over the same
// splice the services list already reads. The optional service.version
// fallback reads retained traces because the rollups only store revisions.

import { Number as Num, Schema, Option } from "effect"
import * as T from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import { param, from, fromQuery, fromUnion, inSubquery, unionAll } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { orgIdParam } from "../tables"
import { tracesBaseWhereConditions, utcHourFloor } from "./query-helpers"
import { edgeCondition } from "./rollup-splice"
import { CHNumber } from "../schema"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import { serviceOverviewWindows } from "./services"

/**
 * At most this many (service, environment, commit) rows per request. A fleet
 * that deploys every push accumulates thousands of shas in a month; the page
 * lists the newest and says how many it left out.
 */
export const RELEASES_LIST_CAP = 500

/**
 * Values an SDK writes into `vcs.ref.head.revision` when it has no revision
 * to report. They are not releases: the services table drops them from its
 * deploy cell, and one of them showing up here as "errors from 0" was the
 * first thing the page did against live data.
 */
export const PLACEHOLDER_COMMIT_SHAS: readonly string[] = ["", "unknown", "N/A"]

export interface ReleasesListOpts {
	readonly serviceName?: string
	readonly serviceNames?: readonly string[] | undefined
	readonly environments?: readonly string[] | undefined
	readonly namespaces?: readonly string[] | undefined
	readonly excludedEnvironments?: readonly string[] | undefined
	readonly excludedNamespaces?: readonly string[]
	readonly limit?: number
}

export const releasesListRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	commitSha: Schema.String,
	firstSeen: DateTimeUtcFromWarehouse,
	// `CHNumber`, never `Schema.Number`: UInt64 counts arrive quoted on a
	// gateway that refuses `output_format_json_quote_64bit_integers=0`.
	spanCount: CHNumber,
	errorCount: CHNumber,
	p50LatencyMs: CHNumber,
	p95LatencyMs: CHNumber,
	p99LatencyMs: CHNumber,
	apdexSatisfiedCount: CHNumber,
	apdexToleratingCount: CHNumber,
})

export type ReleasesListOutput = typeof releasesListRowSchema.Type

/**
 * One row per (service, environment, commit) in the window, newest first.
 *
 * Every version of a service is a row, not just the latest — a release's
 * impact is "this version against every other version of the same service in
 * the same minutes", and the caller derives that split from these rows.
 */
export function releasesListQuery(opts: ReleasesListOpts = {}) {
	return serviceOverviewWindows({
		serviceName: opts.serviceName,
		environments: opts.environments,
		namespaces: opts.namespaces,
		excludedEnvironments: opts.excludedEnvironments,
		excludedNamespaces: opts.excludedNamespaces,
	})
		.select(($) => ({
			serviceName: $.bServiceName,
			environment: $.bEnvironment,
			commitSha: $.bCommitSha,
			firstSeen: CH.min_($.bFirstSeen),
			spanCount: CH.sum($.bSpanCount),
			errorCount: CH.sum($.bErrorCount),
			p50LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 1) / 1000000",
				T.float64,
			),
			p95LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 2) / 1000000",
				T.float64,
			),
			p99LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 3) / 1000000",
				T.float64,
			),
			apdexSatisfiedCount: CH.sum($.bApdexSatisfiedCount),
			apdexToleratingCount: CH.sum($.bApdexToleratingCount),
		}))
		.where(($) => [
			CH.notInList($.bCommitSha, PLACEHOLDER_COMMIT_SHAS),
			opts.serviceNames !== undefined && opts.serviceNames.length > 0
				? CH.inList($.bServiceName, opts.serviceNames)
				: undefined,
		])
		.groupBy("serviceName", "environment", "commitSha")
		.orderBy(["firstSeen", "desc"], ["spanCount", "desc"])
		.limit(opts.limit ?? RELEASES_LIST_CAP)
		.format("JSON")
}

// Which commit each service served traffic from in the window, for the dependency scanner: a
// vulnerable package matters most in the commit a busy service is running.

/** At most this many (service, environment, commit) rows, busiest first. */
export const RUNNING_COMMITS_CAP = 200

export const runningCommitsRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	commitSha: Schema.String,
	spanCount: CHNumber,
})

/** The releases list without its latency and error columns, ordered by traffic. */
export function runningCommitsQuery() {
	return serviceOverviewWindows({})
		.select(($) => ({
			serviceName: $.bServiceName,
			environment: $.bEnvironment,
			commitSha: $.bCommitSha,
			// Sample-weighted, so a sampled service ranks by the traffic it served.
			spanCount: CH.sum($.bEstimatedSpanCount),
		}))
		.where(($) => [CH.notInList($.bCommitSha, PLACEHOLDER_COMMIT_SHAS)])
		.groupBy("serviceName", "environment", "commitSha")
		.orderBy(["spanCount", "desc"])
		.limit(RUNNING_COMMITS_CAP)
		.format("JSON")
}

// The releases list plus when each version last served, for deploy
// verification in one call. `lastSeen` is the start of the last bucket the
// version had traffic in: minute precision without the hourly tier, hour
// precision for hours wholly inside the window with it.

export interface ServiceDeploymentsOpts {
	readonly serviceName?: string
	readonly environments?: readonly string[]
	/** Read minutely buckets for the whole window so `lastSeen` is minute-exact. */
	readonly minutePrecision: boolean
	readonly limit?: number
	/** Versions kept per (service, environment), most recently serving first. */
	readonly perServiceLimit?: number
}

export const serviceDeploymentsRowSchema = Schema.Struct({
	...releasesListRowSchema.fields,
	lastSeen: DateTimeUtcFromWarehouse,
})

export type ServiceDeploymentsOutput = typeof serviceDeploymentsRowSchema.Type

export const DEPLOYMENTS_PER_SERVICE_CAP = 20

type DeploymentKey = keyof ServiceDeploymentsOutput
type VersionKey = Exclude<DeploymentKey, "p99LatencyMs" | "apdexSatisfiedCount" | "apdexToleratingCount">

const versionColumns = <A extends { readonly [K in VersionKey]: unknown }>($: A): Pick<A, VersionKey> => ({
	serviceName: $.serviceName,
	environment: $.environment,
	commitSha: $.commitSha,
	firstSeen: $.firstSeen,
	lastSeen: $.lastSeen,
	spanCount: $.spanCount,
	errorCount: $.errorCount,
	p50LatencyMs: $.p50LatencyMs,
	p95LatencyMs: $.p95LatencyMs,
})

const deploymentColumns = <A extends { readonly [K in DeploymentKey]: unknown }>(
	$: A,
): Pick<A, DeploymentKey> => ({
	...versionColumns($),
	p99LatencyMs: $.p99LatencyMs,
	apdexSatisfiedCount: $.apdexSatisfiedCount,
	apdexToleratingCount: $.apdexToleratingCount,
})

function commitVersions(opts: ServiceDeploymentsOpts) {
	return serviceOverviewWindows(
		{ serviceName: opts.serviceName, environments: opts.environments },
		{ grain: "minute", includeHourly: !opts.minutePrecision },
	)
		.select(($) => ({
			serviceName: $.bServiceName,
			environment: $.bEnvironment,
			commitSha: $.bCommitSha,
			firstSeen: CH.min_($.bFirstSeen),
			lastSeen: CH.max_($.bBucket),
			spanCount: CH.sum($.bSpanCount),
			errorCount: CH.sum($.bErrorCount),
			p50LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 1) / 1000000",
				T.float64,
			),
			p95LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 2) / 1000000",
				T.float64,
			),
			p99LatencyMs: CH.rawExpr(
				"arrayElement(quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles), 3) / 1000000",
				T.float64,
			),
			apdexSatisfiedCount: CH.sum($.bApdexSatisfiedCount),
			apdexToleratingCount: CH.sum($.bApdexToleratingCount),
		}))
		.where(($) => [CH.notInList($.bCommitSha, PLACEHOLDER_COMMIT_SHAS)])
		.groupBy("serviceName", "environment", "commitSha")
}

// Rank both sources together before either cap so one service cannot crowd out the others.
const versionRank = CH.rawExpr(
	"row_number() OVER (PARTITION BY serviceName, environment ORDER BY lastSeen DESC, firstSeen DESC)",
	T.uint64,
)

export function serviceDeploymentsQuery(opts: ServiceDeploymentsOpts) {
	const ranked = fromQuery(commitVersions(opts), "versions").select(($) => ({
		...deploymentColumns($),
		versionRank,
	}))

	return fromQuery(ranked, "ranked")
		.select(($) => deploymentColumns($))
		.where(($) => [$.versionRank.lte(opts.perServiceLimit ?? DEPLOYMENTS_PER_SERVICE_CAP)])
		.orderBy(["serviceName", "asc"], ["firstSeen", "desc"])
		.limit(opts.limit ?? RELEASES_LIST_CAP)
		.format("JSON")
}

export const serviceVersionsRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	commitSha: Schema.String,
	serviceVersion: Schema.String,
	live: CHNumber,
	comparisonIssue: Schema.Literals(["", "mixed_identifiers", "trace_retention"]),
	firstSeen: DateTimeUtcFromWarehouse,
	lastSeen: DateTimeUtcFromWarehouse,
	spanCount: CHNumber,
	errorCount: CHNumber,
	p50LatencyMs: CHNumber,
	p95LatencyMs: CHNumber,
})

/** A revision wins per span. Unversioned spans never form a deployment, and Git-only
 * consumers keep using serviceDeploymentsQuery without scanning raw attributes. */
export function serviceVersionsQuery(opts: ServiceDeploymentsOpts) {
	const commits = fromQuery(commitVersions(opts), "commits").select(($) => ({
		...versionColumns($),
		serviceVersion: CH.lit(""),
		retentionLimited: CH.lit(0),
	}))
	// Probe the hourly rollup for entry spans without revisions. With a fixed service
	// (including since_deploy), only those hours need raw attributes. Across a fleet,
	// prune by service to keep the set small. Both paths include partial hours.
	const missingRevisions = from(Datasources.serviceOverviewHourly).where(($) => [
		$.OrgId.eq(orgIdParam),
		$.Hour.gte(utcHourFloor("startTime")),
		$.Hour.lte(utcHourFloor("endTime")),
		CH.when(opts.serviceName, (name: string) => $.ServiceName.eq(name)),
		opts.environments !== undefined && opts.environments.length > 0
			? CH.inList($.DeploymentEnv, opts.environments)
			: undefined,
		CH.inList($.CommitSha, PLACEHOLDER_COMMIT_SHAS),
	])
	const needsVersionLookup = ($: T.ColumnAccessor<typeof Datasources.traces.columns>) => {
		if (!opts.serviceName) {
			const services = missingRevisions.select(($) => ({ service: $.ServiceName })).groupBy("service")
			return inSubquery($.ServiceName, services)
		}
		// Floor the sort-key bucket (rather than Timestamp) so the primary index can skip hours.
		const bucket = CH.compileTypedFnCall(Datasources.TRACE_BUCKET_FN, T.dateTime.schema, $.Timestamp)
		const hours = missingRevisions.select(($) => ({ hour: $.Hour })).groupBy("hour")
		return inSubquery(CH.toStartOfHour(bucket), hours)
	}
	const versions = from(Datasources.traces)
		.select(($) => ({
			serviceName: $.ServiceName,
			environment: deploymentEnvExpr($.ResourceAttributes),
			commitSha: CH.lit(""),
			firstSeen: CH.min_(CH.toDateTime($.Timestamp)),
			// Match the revision rollup's minute buckets at both partial-hour edges.
			lastSeen: CH.max_(
				opts.minutePrecision
					? CH.toStartOfMinute($.Timestamp)
					: CH.if_(
							edgeCondition("Timestamp"),
							CH.toStartOfMinute($.Timestamp),
							CH.toStartOfHour($.Timestamp),
						),
			),
			spanCount: CH.count(),
			errorCount: CH.countIf($.StatusCode.eq("Error")),
			p50LatencyMs: CH.rawExpr("quantileTDigest(0.5)(Duration) / 1000000", T.float64),
			p95LatencyMs: CH.rawExpr("quantileTDigest(0.95)(Duration) / 1000000", T.float64),
			serviceVersion: $.ResourceAttributes.get("service.version"),
			// Only the first observation's policy determines whether it falls on the
			// oldest retained day. For simultaneous spans, prefer the longer history.
			retentionLimited: CH.rawExpr(
				"toDate(min(Timestamp)) <= today() - toIntervalDay(argMin(RetentionDays, (Timestamp, -toInt32(RetentionDays)))) + INTERVAL 1 DAY",
				T.uint8,
			),
		}))
		.where(($) => [
			...tracesBaseWhereConditions($, {
				serviceName: opts.serviceName,
				environments: opts.environments,
				rootOnly: true,
			}),
			// A source can retain raw traces longer than the hourly rollup's 365-day TTL.
			utcHourFloor("startTime")
				.lt(CH.rawExpr("toDateTime(today() - INTERVAL 364 DAY)", T.dateTime))
				.or(needsVersionLookup($)),
			CH.has(CH.mapKeys($.ResourceAttributes), CH.lit("service.version")),
			CH.inList($.ResourceAttributes.get("vcs.ref.head.revision"), PLACEHOLDER_COMMIT_SHAS),
			CH.notInList($.ResourceAttributes.get("service.version"), PLACEHOLDER_COMMIT_SHAS),
		])
		.groupBy("serviceName", "environment", "serviceVersion")

	// Resolve these over the full history, before either limit. The revision
	// rollup has no version labels, so a change of identifier alone cannot
	// distinguish a new release from a replica reporting fewer attributes.
	const partition = "OVER (PARTITION BY serviceName, environment)"
	const ranked = fromUnion(unionAll(commits, versions), "versions").select(($) => ({
		...versionColumns($),
		serviceVersion: $.serviceVersion,
		live: CH.rawExpr(`lastSeen = max(lastSeen) ${partition}`, T.uint8),
		comparisonIssue: CH.rawExpr(
			`multiIf(uniqExact(commitSha = '') ${partition} > 1, 'mixed_identifiers', retentionLimited, 'trace_retention', '')`,
			T.string,
		),
		versionRank,
	}))
	return fromQuery(ranked, "ranked")
		.select(($) => ({
			...versionColumns($),
			serviceVersion: $.serviceVersion,
			live: $.live,
			comparisonIssue: $.comparisonIssue,
		}))
		.where(($) => [$.versionRank.lte(opts.perServiceLimit ?? DEPLOYMENTS_PER_SERVICE_CAP)])
		.orderBy(["serviceName", "asc"], ["firstSeen", "desc"])
		.limit(opts.limit ?? RELEASES_LIST_CAP)
		.format("JSON")
}

// Deploy verification: each version's first minutes against the same number of
// minutes just before it on the same (service, environment). A time-matched
// window, so a deploy at 3am is not judged against the afternoon peak and a
// version that lived ten minutes is not judged against one that lived a week.

/** The window on each side of a deploy. */
export const DEPLOY_VERIFY_WINDOW_SECONDS = Num.multiply(30, 60)

export const releaseVerificationRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	commitSha: Schema.String,
	firstSeen: DateTimeUtcFromWarehouse,
	afterSpans: CHNumber,
	afterErrors: CHNumber,
	afterP95Ms: CHNumber,
	beforeSpans: CHNumber,
	beforeErrors: CHNumber,
	beforeP95Ms: CHNumber,
})

export type ReleaseVerificationOutput = typeof releaseVerificationRowSchema.Type

/** The services one commit reached in the window: what bounds a commit's verification read. */
export function commitServicesQuery(commitSha: string) {
	return serviceOverviewWindows({ commitShas: [commitSha] })
		.select(($) => ({ serviceName: $.bServiceName }))
		.groupBy("serviceName")
		.limit(RELEASES_LIST_CAP)
		.format("JSON")
}

export const commitServicesRowSchema = Schema.Struct({ serviceName: Schema.String })

export interface ReleaseVerificationOpts {
	readonly serviceName?: string | undefined
	readonly environments?: readonly string[] | undefined
	/** One commit across every service it reached. */
	readonly commitSha?: string | undefined
	/** Bounds the minutes read to these services (the ones a commit reached). */
	readonly serviceNames?: readonly string[] | undefined
	readonly limit?: number
}

/**
 * Reads `[startTime, endTime]` but keeps only versions first seen at or after `deploysFrom`:
 * the caller starts the read early, so a version already running is not taken for a deploy and a
 * deploy near `deploysFrom` still has its minutes before.
 */
export function releaseVerificationQuery(opts: ReleaseVerificationOpts = {}) {
	const filters = { serviceName: opts.serviceName, environments: opts.environments }
	const windowMinutes = Num.divideUnsafe(DEPLOY_VERIFY_WINDOW_SECONDS, 60)
	const inServices = <A extends { bServiceName: CH.Expr<string> }>($: A) =>
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(opts.serviceNames), (serviceNames) =>
				CH.inList($.bServiceName, serviceNames),
			),
		)

	const deploys = serviceOverviewWindows(filters)
		.select(($) => ({
			serviceName: $.bServiceName,
			environment: $.bEnvironment,
			commitSha: $.bCommitSha,
			firstSeen: CH.min_($.bFirstSeen),
		}))
		.where(($) => [
			CH.notInList($.bCommitSha, PLACEHOLDER_COMMIT_SHAS),
			CH.when(opts.commitSha, (sha: string) => $.bCommitSha.eq(sha)),
			inServices($),
		])
		.groupBy("serviceName", "environment", "commitSha")
		.having(($) => [CH.min_($.bFirstSeen).gte(param.dateTime("deploysFrom"))])
		.orderBy(["firstSeen", "desc"])
		.limit(opts.limit ?? RELEASES_LIST_CAP)

	// Each deploy fanned out to the minutes either side of it, so the join matches only those
	// minutes rather than every minute of the window.
	const deployMinutes = fromQuery(deploys, "deploys").select(($) => ({
		dServiceName: $.serviceName,
		dEnvironment: $.environment,
		dCommitSha: $.commitSha,
		dFirstSeen: $.firstSeen,
		dOffset: CH.rawExpr(`arrayJoin(range(-${windowMinutes}, ${windowMinutes}))`, T.int64),
		dBucket: CH.rawExpr("toStartOfMinute(firstSeen) + toIntervalMinute(dOffset)", T.dateTime),
	}))

	// Minute precision across the whole window: the hourly tier cannot place a deploy inside its hour.
	const minutes = serviceOverviewWindows(filters, { grain: "minute", includeHourly: false })
		.select(($) => ({
			mBucket: $.bBucket,
			mServiceName: $.bServiceName,
			mEnvironment: $.bEnvironment,
			mCommitSha: $.bCommitSha,
			mSpans: $.bSpanCount,
			mErrors: $.bErrorCount,
			mQuantiles: $.bDurationQuantiles,
		}))
		// Placeholder shas stay: a version that reported none is still the traffic before a deploy.
		// The after side only ever counts the deployed commit.
		.where(($) => [inServices($)])

	const after = "minutes.mCommitSha = deployMinutes.dCommitSha AND deployMinutes.dOffset >= 0"
	const before = "minutes.mCommitSha != deployMinutes.dCommitSha AND deployMinutes.dOffset < 0"
	const p95 = (cond: string) =>
		CH.rawExpr(
			`ifNotFinite(arrayElement(quantilesTDigestMergeIf(0.5, 0.95, 0.99)(minutes.mQuantiles, ${cond}), 2) / 1000000, 0)`,
			T.float64,
		)

	// A left join: past the minute rollup's retention a deploy still lists, with nothing to judge.
	return fromQuery(deployMinutes, "deployMinutes")
		.leftJoinQuery(minutes, "minutes", (deploy, minute) =>
			deploy.dServiceName
				.eq(minute.mServiceName)
				.and(deploy.dEnvironment.eq(minute.mEnvironment))
				.and(deploy.dBucket.eq(minute.mBucket)),
		)
		.select(($) => ({
			serviceName: $.dServiceName,
			environment: $.dEnvironment,
			commitSha: $.dCommitSha,
			firstSeen: CH.min_($.dFirstSeen),
			afterSpans: CH.rawExpr(`sumIf(minutes.mSpans, ${after})`, T.uint64),
			afterErrors: CH.rawExpr(`sumIf(minutes.mErrors, ${after})`, T.uint64),
			afterP95Ms: p95(after),
			beforeSpans: CH.rawExpr(`sumIf(minutes.mSpans, ${before})`, T.uint64),
			beforeErrors: CH.rawExpr(`sumIf(minutes.mErrors, ${before})`, T.uint64),
			beforeP95Ms: p95(before),
		}))
		.groupBy("serviceName", "environment", "commitSha")
		.orderBy(["firstSeen", "desc"])
		.limit(opts.limit ?? RELEASES_LIST_CAP)
		.format("JSON")
}
