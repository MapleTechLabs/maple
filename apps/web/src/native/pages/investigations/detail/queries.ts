// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page's reads: its live row, the signals card, the escalation, the handoff repo. */
import { ErrorIssueId } from "@maple/domain/http"
import { V2Investigation } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { rowsToInvestigation } from "@maple/web-data/collections/investigations"
import { getCustomChartTimeSeries } from "@maple/web-data/warehouse/custom-charts"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Duration, Effect, Option, Schema, Stream } from "effect"
import { OrgCollections } from "../../../../data/collections/org-collections"
import { liveQueryStream } from "../../../../data/live-query"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { InvestigationsTag } from "../../../queries/investigations"
import { warehouseRead } from "../../../queries/warehouse"
import { loadKnownServices } from "../conversation/known-services"

/** The scoped shape's state, rebuilt into the `V2Investigation` the page renders. */
export const Sync = Schema.Union([
	Schema.TaggedStruct("Missing", {}),
	Schema.TaggedStruct("Failed", {}),
	Schema.TaggedStruct("Ready", { investigation: V2Investigation }),
])
export type Sync = typeof Sync.Type

/** `COLLECTION_LOAD_TIMEOUT_MS`: how long the shape may stay loading before it counts as stalled. */
export const LOAD_TIMEOUT = Duration.seconds(30)

/** Nothing synced within the timeout means the connection stalled (the page offers Try again). */
export const withLoadWatchdog = <A, E, R>(
	live: Stream.Stream<A, E, R>,
	failed: A,
	timeout: Duration.Input = LOAD_TIMEOUT,
) => Stream.race(live, Stream.fromEffect(Effect.as(Effect.sleep(timeout), failed)))

const syncOf = (rows: ReadonlyArray<Parameters<typeof rowsToInvestigation>[0]>, id: string): Sync =>
	Option.match(
		Arr.findFirst(rows, (candidate) => candidate.id === id),
		{
			onNone: (): Sync => ({ _tag: "Missing" }),
			onSome: (row): Sync => {
				const investigation = rowsToInvestigation(row)
				return investigation === null ? { _tag: "Failed" } : { _tag: "Ready", investigation }
			},
		},
	)

/**
 * The `investigation_v2` shape scoped to this id, live. The collection is minted per (org, id,
 * attempt) and released once the stream lets go; Try again bumps `attempt` onto a fresh one.
 */
export class InvestigationSync extends Query.StreamService<InvestigationSync>()("maple/InvestigationSync", {
	args: { orgId: Schema.String, id: Schema.String, attempt: Schema.Number },
	success: Sync,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(OrgCollections),
			(collections) =>
				({ orgId, id }: { readonly orgId: string; readonly id: string }) =>
					withLoadWatchdog(
						Stream.unwrap(
							Effect.map(collections.forInvestigation(orgId, id), (collection) =>
								liveQueryStream(
									(q) => q.from({ i: collection }),
									(rows) => syncOf(rows, id),
								).pipe(Stream.ensuring(collections.releaseInvestigation(collection))),
							),
						),
						{ _tag: "Failed" } satisfies Sync,
					),
		),
	)
}

/** One bucket of log counts by severity. */
export const LogBucket = Schema.Struct({
	bucket: Schema.String,
	series: Schema.Record(Schema.String, Schema.Number),
})
export type LogBucket = typeof LogBucket.Type

const WindowArgs = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

/** The signals card's logs row: the service's log count by severity over the window. */
export class SignalLogs extends Query.Service<SignalLogs>()("maple/InvestigationSignalLogs", {
	args: { ...WindowArgs, service: Schema.String, bucketSeconds: Schema.Number },
	success: Schema.Array(LogBucket),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ service, startTime, endTime, bucketSeconds }) =>
		warehouseRead(
			Effect.map(
				getCustomChartTimeSeries({
					data: {
						source: "logs",
						metric: "count",
						groupBy: "severity",
						startTime,
						endTime,
						bucketSeconds,
						filters: { serviceName: service },
					},
				}),
				(response) =>
					Arr.map(response.data, (point) => ({
						bucket: point.bucket,
						series: { ...point.series },
					})),
			),
		),
	)
}

/** One `getServiceOverview` row; the card picks its service's busiest at render. */
export const OverviewRow = Schema.Struct({
	serviceName: Schema.String,
	spanCount: Schema.Number,
	p95LatencyMs: Schema.Number,
	errorRate: Schema.Number,
})

/** The signals card's traces row: the window's overview rows, every service, under the namespace pin. */
export class SignalTraces extends Query.Service<SignalTraces>()("maple/InvestigationSignalTraces", {
	args: { ...WindowArgs, namespace: Schema.NullOr(Schema.String) },
	success: Schema.Array(OverviewRow),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, namespace }) =>
		warehouseRead(
			Effect.map(
				getServiceOverview({
					data: { startTime, endTime, namespaces: namespace === null ? undefined : [namespace] },
				}),
				(response) =>
					Arr.map(response.data, ({ serviceName, spanCount, p95LatencyMs, errorRate }) => ({
						serviceName,
						spanCount,
						p95LatencyMs,
						errorRate,
					})),
			),
		),
	)
}

/** The escalation row's read; Try again invalidates it. */
export const InvestigationEscalationTag = Query.Tag("investigationEscalation")

/** `listIssueEscalations`, reduced to the attempt for this run. */
export const Escalation = Schema.Struct({
	status: Schema.Literals(["queued", "sent", "skipped", "failed"]),
	destinations: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })),
})
export type Escalation = typeof Escalation.Type

/** Whether this run's diagnosis reached anyone; `null` when it never escalated. */
export class InvestigationEscalation extends Query.Service<InvestigationEscalation>()(
	"maple/InvestigationEscalation",
	{
		args: { orgId: Schema.String, issueId: ErrorIssueId, investigationId: Schema.String },
		success: Schema.NullOr(Escalation),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InvestigationsTag, InvestigationEscalationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, investigationId }) =>
					client.errors.listIssueEscalations({ params: { issueId } }).pipe(
						Effect.mapBoth({
							onFailure: toLoadFailure,
							onSuccess: (response) =>
								Option.getOrNull(
									Option.map(
										Arr.findFirst(
											response.attempts,
											(candidate) => candidate.investigationId === investigationId,
										),
										(attempt) => ({
											status: attempt.status,
											destinations: Arr.map(attempt.deliveries, (delivery) => ({
												name: delivery.destinationName ?? delivery.destinationId,
												status: delivery.status,
											})),
										}),
									),
								),
						}),
					),
		),
	)
}

/** The repository Claude Code opens in: only when the org connected exactly one, so it is never a guess. */
export class HandoffRepo extends Query.Service<HandoffRepo>()("maple/InvestigationHandoffRepo", {
	args: { orgId: Schema.String },
	success: Schema.NullOr(Schema.String),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) => () =>
				Effect.gen(function* () {
					const status = yield* api.integrations.githubStatus()
					const active = Arr.filter(status.repositories, (repo) => repo.status === "active")
					yield* Effect.annotateCurrentSpan("maple.handoff.active_repo_count", active.length)
					const only = active.length === 1 ? Arr.head(active) : Option.none()
					return Option.getOrNull(Option.map(only, (repo) => repo.fullName))
				}).pipe(
					Effect.withSpan("investigation.handoff.repo"),
					Effect.orElseSucceed(() => null),
				),
		),
	)
}

/** The org's service names, so table cells that name one link to it; read once a thread shows. */
export class KnownServices extends Query.Service<KnownServices>()("maple/InvestigationKnownServices", {
	args: { orgId: Schema.String },
	success: Schema.Array(Schema.String),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(({ orgId }) => loadKnownServices(orgId))
}
