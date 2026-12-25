import type { DeploymentEdge } from "@maple/domain/deployments"
import { Number as Num, Clock, DateTime, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { DeploymentsService } from "@maple/backend-observability/deployments/DeploymentsService"
import { DeploymentsDisabledError, type TenantContext } from "@maple/domain/http"
import { scopeAllows, DeploymentPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { ServiceDeploymentsOutput } from "@maple/mcp-outputs"
import { CH, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import type { McpToolRegistrar } from "./types"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import { withTenantExecutor } from "../lib/query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { MCP_DISCOVERY_MAX_HOURS } from "../lib/time"
import { formatDurationFromMs, formatNumber, formatPercent, formatPointsDelta } from "../lib/format"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "service_deployments"
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24), maxHours: MCP_DISCOVERY_MAX_HOURS })

/** Windows up to this long read minutely buckets throughout, so `lastSeen` is minute-exact. */
const MINUTE_PRECISION_MAX_MS = Num.multiply(Num.multiply(7, 24), 3_600_000)
/** The minutely tier keeps 90 days; a window starting earlier needs the hourly tier. */
const MINUTELY_RETENTION_MS = Num.multiply(Num.multiply(89, 24), 3_600_000)

type Version = (typeof ServiceDeploymentsOutput.Type)["versions"][number]

const shortSha = (sha: string) => (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? Str.slice(0, 12)(sha) : sha)

const versionLabel = (v: Version) => v.serviceVersion ?? shortSha(v.commitSha)

const groupKey = (v: { readonly service: string; readonly environment: string }) =>
	`${v.service}\u0000${v.environment}`

/** Newest version against the one before it, per service and environment. */
const comparisons = (versions: ReadonlyArray<Version>) => {
	const groups = new Map<string, Array<Version>>()
	for (const v of versions) {
		const key = groupKey(v)
		groups.set(key, [...(groups.get(key) ?? []), v])
	}
	return Arr.flatMap([...groups.values()], (group) => {
		const [current, previous] = [...group].sort((a, b) => Str.localeCompare(a.firstSeen)(b.firstSeen))
		return current !== undefined && previous !== undefined && current.comparisonIssue === undefined
			? [{ current, previous }]
			: []
	})
}

/** An optional enrichment. A telemetry grant alone never discloses a stack or its bindings.
 * Autonomous user runs do not carry the starter's deployment grant. */
export const mayReadDeployments = (tenant: TenantContext) =>
	tenant.namespaces === undefined &&
	!Policy.isScoped(tenant.permissions) &&
	Policy.can(tenant.permissions, "deployments:read") &&
	scopeAllows(tenant.scopes, { family: "deployments", access: "read" }) &&
	(tenant.turnOrigin?.kind !== "autonomous" || tenant.turnOrigin.startedBy?.kind === "producer")

const bindingDescription = (e: DeploymentEdge) =>
	`${e.from} → ${e.to} (${e.kind}${e.via ? " · " + e.via : ""})`

const RECORDED_LIMIT = 5
const recordedRuns = Effect.fn("McpTool.recordedRuns")(
	function* (
		tenant: TenantContext,
		service: string | undefined,
		environment: string | undefined,
		from: number,
		to: number,
	) {
		if (!mayReadDeployments(tenant)) {
			yield* Effect.annotateCurrentSpan("recorded.skipped", "denied")
			return {}
		}
		const deployments = yield* DeploymentsService
		const list = yield* deployments.list(tenant.orgId, {
			offset: 0,
			limit: Num.increment(RECORDED_LIMIT),
			service,
			finishedFrom: from,
			finishedTo: to,
			environment,
		})
		if (list.length === 0) return {}
		// Retention can prune an attempt between listing it and reading its graph.
		const [recorded, failures] = yield* Effect.partition(
			Arr.take(list, RECORDED_LIMIT),
			(d) =>
				Effect.gen(function* () {
					const { diff, previous, row } = yield* deployments.get(tenant.orgId, d.id)
					const changes =
						!diff || previous._tag === "None"
							? []
							: [
									...Arr.map(
										Arr.filter(diff.edgesAdded, (e) => e.kind !== "depends_on"),
										(e) => "bound " + bindingDescription(e),
									),
									...Arr.map(
										Arr.filter(diff.edgesRemoved, (e) => e.kind !== "depends_on"),
										(e) => "unbound " + bindingDescription(e),
									),
									...Arr.map(diff.added, (r) => "added " + r.fqn),
									...Arr.map(diff.removed, (r) => "removed " + r.fqn),
									...Arr.map(
										diff.changed,
										(r) => `${r.fqn} changed ${Arr.join(r.keys, ", ")}`,
									),
								]
					return {
						id: yield* Schema.encodeEffect(DeploymentPublicId)(d.id),
						stack: d.stack,
						stage: d.stage,
						region: row.snapshot?.region ?? null,
						environment: d.environment,
						release: d.release,
						services: Arr.take(
							Arr.filter(d.services, (name) => !service || service === name),
							20,
						),
						overrides: Arr.take(
							Arr.flatMap(row.snapshot?.resources ?? [], (r) =>
								r.service && r.release && (!service || service === r.service)
									? [`${r.service} ${r.release}`]
									: [],
							),
							20,
						),
						outcome: d.outcome,
						startedAt:
							d.startedAt === null
								? null
								: DateTime.formatIso(DateTime.makeUnsafe(d.startedAt)),
						finishedAt: DateTime.formatIso(DateTime.makeUnsafe(d.finishedAt)),
						unsettled: Arr.map(
							Arr.take(diff?.unsettled ?? [], 10),
							(r) => `${r.fqn} ${r.status}`,
						),
						changes: Arr.take(changes, 8),
					}
				}),
			{ concurrency: 2 },
		)
		// A rollout flag change applies to the whole organization, even if some reads succeeded.
		const disabled = Arr.findFirst(failures, Schema.is(DeploymentsDisabledError))
		if (Option.isSome(disabled)) return yield* disabled.value
		if (failures.length > 0) {
			yield* Effect.annotateCurrentSpan("recorded.readFailures", failures.length)
			yield* Effect.logWarning("Could not read all recorded deployment details").pipe(
				Effect.annotateLogs({
					tool: TOOL,
					failures: failures.length,
					errorTypes: Arr.map(failures, (e) => e._tag),
				}),
			)
		}
		return {
			recorded,
			recordedTruncated: list.length > RECORDED_LIMIT,
			...(failures.length > 0 ? { recordedReadFailures: failures.length } : undefined),
		}
	},
	Effect.catch((error) =>
		Effect.gen(function* () {
			if (Schema.is(DeploymentsDisabledError)(error)) {
				yield* Effect.annotateCurrentSpan("recorded.skipped", "disabled")
				return {}
			}
			// Avoid logging storage messages or encoded resource values.
			yield* Effect.annotateCurrentSpan({ "recorded.skipped": "failed", "recorded.error": error._tag })
			yield* Effect.logWarning("Could not read recorded deployments").pipe(
				Effect.annotateLogs({ tool: TOOL, errorType: error._tag }),
			)
			return { recordedUnavailable: true }
		}),
	),
)

export function registerServiceDeploymentsTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Service Deployments",
		description:
			"Which versions each service ran in the window, using `vcs.ref.head.revision` or, when missing, `service.version` from retained entry spans. Shows first and last seen, traffic, error rate and p50/p95 per version, and which are still live. Compares versions when their identifiers and retained history establish a rollout. Mixed identifiers may describe one release. Keeps the 20 most recently serving versions per service and environment. Where authorized, also returns up to five recent recorded deployments, including failures, unfinished resources and binding changes. A failed stack can still ship individual services.",
		parameters: Schema.Struct({
			...WINDOW.fields,
			service: P.service(),
			environment: P.environment(),
			limit: P.limit({ default: 100, max: CH.RELEASES_LIST_CAP, noun: "service versions" }),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Checking deployed versions", "Comparing releases"],
		handler: Effect.fn("McpTool.serviceDeployments")(function* (params) {
			const { st, et } = yield* WINDOW.resolve(params, TOOL)
			const tenant = yield* CurrentMcpTenant
			const startMs = parseWarehouseDateTime(st)
			const nowMs = yield* Clock.currentTimeMillis
			const minutePrecision =
				Num.subtract(parseWarehouseDateTime(et), startMs) <= MINUTE_PRECISION_MAX_MS &&
				startMs >= Num.subtract(nowMs, MINUTELY_RETENTION_MS)
			const lastSeenPrecision: "minute" | "hour" = minutePrecision ? "minute" : "hour"
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.service": params.service ?? "all",
				"maple.ai.minute_precision": minutePrecision,
			})

			const rows = yield* withTenantExecutor(
				Effect.gen(function* () {
					const executor = yield* WarehouseExecutor
					const compiled = CH.compile(
						CH.serviceVersionsQuery({
							...Option.match(Option.fromUndefinedOr(params.service), {
								onNone: () => undefined,
								onSome: (service) => ({ serviceName: service }),
							}),
							...Option.match(Option.fromUndefinedOr(params.environment), {
								onNone: () => undefined,
								onSome: (environment) => ({ environments: [environment] }),
							}),
							minutePrecision,
							limit: params.limit,
						}),
						{ orgId: executor.orgId, startTime: st, endTime: et },
						{ rowSchema: CH.serviceVersionsRowSchema },
					)
					return yield* executor.compiledQuery(compiled, {
						profile: "aggregation",
						context: "serviceDeployments",
					})
				}),
			).pipe(Effect.catchTags(warehouseToMcpHandlers(TOOL)))
			yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)

			const history = yield* recordedRuns(
				tenant,
				params.service,
				params.environment,
				startMs,
				parseWarehouseDateTime(et),
			)
			const perGroup = new Map<string, number>()
			for (const row of rows) {
				const key = groupKey({ service: row.serviceName, environment: row.environment })
				perGroup.set(key, Num.increment(perGroup.get(key) ?? 0))
			}
			const versions = Arr.map(rows, (row) => ({
				service: row.serviceName,
				environment: row.environment,
				commitSha: row.commitSha,
				...(row.serviceVersion ? { serviceVersion: row.serviceVersion } : undefined),
				firstSeen: DateTime.formatIso(row.firstSeen),
				lastSeen: DateTime.formatIso(row.lastSeen),
				spanCount: row.spanCount,
				errorCount: row.errorCount,
				errorRate: row.spanCount > 0 ? Num.divideUnsafe(row.errorCount, row.spanCount) : 0,
				p50Ms: row.p50LatencyMs,
				p95Ms: row.p95LatencyMs,
				live: row.live === 1,
				...(row.comparisonIssue ? { comparisonIssue: row.comparisonIssue } : undefined),
			}))

			return {
				timeRange: { start: st, end: et },
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environment), {
					onNone: () => undefined,
					onSome: (environment) => ({ environment }),
				}),
				lastSeenPrecision,
				truncated:
					rows.length >= params.limit ||
					Arr.some([...perGroup.values()], (n) => n >= CH.DEPLOYMENTS_PER_SERVICE_CAP),
				versions,
				...history,
			}
		}),
		render: (output) => {
			const { versions, recorded = [], recordedReadFailures = 0 } = output
			const attempts = output.recordedUnavailable
				? [
						doc.text(
							versions.length === 0
								? "Recorded deployments are temporarily unavailable. No versioned traffic in this window."
								: "Recorded deployments are temporarily unavailable. Traffic results are still shown.",
						),
					]
				: recorded.length > 0
					? [
							doc.heading(
								output.recordedTruncated && recordedReadFailures === 0
									? "Recorded deployments · showing the latest " +
											recorded.length +
											" matches"
									: "Recorded deployments · recent attempts",
							),
							doc.table(
								[
									"Stack / stage",
									"Environment",
									"Region",
									"Finished",
									"Release",
									"Services",
									"Build overrides",
									"Outcome",
									"Unfinished",
									"Changes",
								],
								Arr.map(recorded, (d) => [
									`${d.stack}/${d.stage}`,
									d.environment ?? "—",
									d.region ?? "—",
									d.finishedAt,
									d.release ? shortSha(d.release) : "—",
									Arr.join(d.services, ", "),
									Arr.join(d.overrides, ", "),
									d.outcome,
									Arr.join(d.unsettled, ", "),
									Arr.join(d.changes, ", "),
								]),
							),
						]
					: []
			if (recordedReadFailures > 0) {
				const checked = Num.sum(recorded.length, recordedReadFailures)
				const message =
					checked === 1
						? "Could not load details for the recorded deployment."
						: `Could not load details for ${recordedReadFailures} of ${checked} recorded deployments.`
				attempts.push(
					doc.text(
						output.recordedTruncated
							? message + ` Only the latest ${checked} matches were checked.`
							: message,
					),
				)
			}
			if (Arr.some(versions, (v) => v.comparisonIssue === "mixed_identifiers"))
				attempts.push(
					doc.text(
						"A revision and a version-only label for the same service and environment may describe one release. Use around_time with a known deploy time.",
					),
				)
			if (Arr.some(versions, (v) => v.comparisonIssue === "trace_retention"))
				attempts.push(
					doc.text(
						"First seen at the trace retention boundary may reflect expired data. Use around_time with a known deploy time.",
					),
				)
			const pairs = comparisons(versions)
			const first = pairs[0]
			return {
				title: "Service Deployments",
				scope: [
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Service", output.service],
					["Environment", output.environment],
					["Last seen precision", output.lastSeenPrecision],
				],
				...(versions.length === 0 && attempts.length === 0
					? {
							empty: {
								message: "No versioned traffic in this window.",
								hints: [
									"Check the `vcs.ref.head.revision` or `service.version` resource attribute. The latter requires retained traces.",
									"Widen start_time/end_time, or check the service name with list_services.",
								],
							},
						}
					: undefined),
				blocks:
					versions.length === 0
						? attempts
						: [
								...attempts,
								...(pairs.length === 0
									? []
									: [
											doc.heading("Newest vs previous version"),
											doc.table(
												[
													"Service",
													"Env",
													"New",
													"Previous",
													"Error rate",
													"Change",
													"P95",
													"Previous P95",
												],
												Arr.map(pairs, ({ current, previous }) => [
													current.service,
													current.environment,
													versionLabel(current),
													versionLabel(previous),
													formatPercent(current.errorRate),
													formatPointsDelta(current.errorRate, previous.errorRate),
													formatDurationFromMs(current.p95Ms),
													formatDurationFromMs(previous.p95Ms),
												]),
											),
										]),
								doc.heading("All versions"),
								doc.table(
									[
										"Service",
										"Env",
										"Version",
										"First seen",
										"Last seen",
										"Spans",
										"Error rate",
										"P95",
										"Live",
									],
									Arr.map(versions, (v) => [
										v.service,
										v.environment,
										versionLabel(v),
										v.firstSeen,
										v.lastSeen,
										formatNumber(v.spanCount),
										formatPercent(v.errorRate),
										formatDurationFromMs(v.p95Ms),
										v.live ? "yes" : "",
									]),
								),
							],
				...(output.truncated
					? { truncation: { shown: versions.length, noun: "service versions" } }
					: undefined),
				next:
					first === undefined
						? Arr.map(versions.slice(0, 1), (v) =>
								doc.next(
									"diagnose_service",
									{ service: v.service, environment: v.environment || undefined },
									"check its health",
								),
							)
						: [
								doc.next(
									"compare_periods",
									{
										around_time: first.current.firstSeen,
										service: first.current.service,
										environment: first.current.environment || undefined,
									},
									`before/after the ${versionLabel(first.current)} rollout`,
								),
								doc.next(
									"find_errors",
									{
										service: first.current.service,
										environment: first.current.environment || undefined,
										start_time: first.current.firstSeen,
									},
									"errors since the new version started",
								),
							],
			}
		},
	})
}
