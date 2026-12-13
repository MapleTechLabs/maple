/**
 * Advances alert flow runs (docs/multi-step-alerts-plan.md). Each tick claims due runs under a
 * lease, walks their tokens through the graph with the pure decisions in
 * `@maple/alerting-core/flows`, and writes the run back fenced by its claim's `attempt`. Actions go
 * through `AlertsService.flowAct`, which is idempotent per run, so a lost lease never pages twice.
 */
import {
	type FlowRunContext,
	type FlowTokenState,
	type SignalState,
	decideBranch,
	decideCorrelate,
	decideInvestigate,
	decideWait,
	dueTokens,
	firstHoldingGate,
	nextWakeAt,
	nodeById,
	predecessors,
	sleepToken,
	startLifecycleToken,
	takePort,
} from "@maple/alerting-core/flows"
import type {
	AlertFlowGatherItem,
	AlertFlowGraph,
	AlertFlowNode,
	AlertFlowNodeOf,
	AlertFlowStepOutcome,
} from "@maple/domain/alert-flows"
import {
	AlertPersistenceError,
	InvestigationFreeformSubject,
	InvestigationSubjectSnapshot,
	IsoDateTimeString,
	type AlertFlowRunStatus,
	type AlertIncidentId,
	type AlertRuleId,
	type AlertSeverity,
	type OrgId,
} from "@maple/domain/http"
import { AlertFlowRunId, InvestigationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as CH from "@maple/query-engine/ch"
import { formatWarehouseDateTime } from "@maple/query-engine"
import type { MapleDb } from "@maple/db/client"
import {
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	AlertFlows,
	AlertFlowVersions,
	AlertIncidents,
	AlertRuleStates,
	AlertRules,
	Investigations,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Context,
	DateTime,
	Effect,
	Layer,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { makePersistenceError } from "./alert-persistence"
import { AlertRuntime } from "./AlertRuntime"
import { AlertsService } from "./AlertsService"
import { startFlowRun } from "./alert-flow-routing"
import {
	AlertFlowPorts,
	AlertFlowWorkflow,
	executeAlertFlowWorkflow,
	type AlertFlowPortsApi,
	type AlertFlowWorkflowPayload,
	type DiagnosisReadResult,
} from "./alert-flow-workflow"
import {
	decodeInterruptSignalReason,
	INTERRUPT_SIGNAL_NAME,
	lockFlowGroupSlot,
	PG_WORKFLOW_LEASE_MS,
	PG_WORKFLOW_LEASE_RENEW_MS,
	runClaimedWorkflow,
	WorkflowActivityCommitter,
} from "./pg-workflow-engine"

export const FLOW_RUNS_PER_TICK = 100
/** A claim older than this is abandoned and another tick may take the run (renewed every 20s on v2). */
export const FLOW_RUN_LEASE_MS = PG_WORKFLOW_LEASE_MS
/**
 * A wake due this close after the tick is decided now, at its wake time: ticks are a minute apart,
 * so a one minute wait set by the last tick would otherwise slip to the tick after next.
 */
export const FLOW_WAKE_SLACK_MS = 15_000
/** Bounds one v1 run's work per tick; a longer path continues next tick. */
const MAX_NODES_PER_ADVANCE = 50
/** While its incident is open a run looks again this often, for lifecycle events and resolves by hand. */
const INCIDENT_POLL_MS = Num.multiply(5, 60_000)
/** A waiting investigation is checked this often. */
const INVESTIGATION_POLL_MS = 60_000
/** How far back the deploy gate looks for a release, so one already running is not new. */
const DEPLOY_HISTORY_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/** Advances in a row that may fail before the run is given up as failed. */
const MAX_FAILURES = 10

const MINUTE = 60_000
const decodeInvestigationIdSync = Schema.decodeUnknownSync(InvestigationId)
const decodeRunIdSync = Schema.decodeUnknownSync(AlertFlowRunId)
const decodeSeverity = (raw: string | null): AlertSeverity => (raw === "warning" ? "warning" : "critical")
const decodeIsoSync = Schema.decodeUnknownSync(IsoDateTimeString)

const FlowRunContextSchema = Schema.Struct({
	trigger: Schema.Struct({
		signalNodeId: Schema.String,
		value: Schema.NullOr(Schema.Number),
		severity: Schema.String,
		groupKey: Schema.String,
		labels: Schema.Record(Schema.String, Schema.String),
	}),
	signals: Schema.Record(Schema.String, Schema.Struct({ value: Schema.NullOr(Schema.Number) })),
	gather: Schema.Record(Schema.String, Schema.Struct({ count: Schema.Number })),
	diagnosis: Schema.NullOr(
		Schema.Struct({
			status: Schema.Literals(["diagnosed", "inconclusive", "timeout"]),
			confidence: Schema.NullOr(Schema.Literals(["high", "medium", "low"])),
			severity: Schema.NullOr(Schema.String),
			classification: Schema.NullOr(Schema.String),
			headline: Schema.NullOr(Schema.String),
			suspectedCause: Schema.NullOr(Schema.String),
		}),
	),
})
const decodeContext = Schema.decodeUnknownOption(FlowRunContextSchema)

export interface AlertFlowTickResult {
	readonly claimed: number
	readonly acted: number
	readonly ended: number
	readonly failed: number
}

export interface AlertFlowRunnerApi {
	readonly runTick: Effect.Effect<AlertFlowTickResult, AlertPersistenceError>
}

interface StepWrite {
	readonly nodeId: string
	readonly port: string | null
	readonly outcome: AlertFlowStepOutcome
	readonly detail: string | null
	readonly output: Record<string, unknown> | null
	readonly startedAt: number
	readonly endedAt: number | null
}

interface RunFacts {
	readonly graph: AlertFlowGraph
	readonly flowName: string
	/** signal_since by `${ruleId}\u0000${groupKey}`. */
	readonly signals: ReadonlyMap<string, number | null>
	/** Each group's last value and episode severity, for correlated inputs and a new episode's run. */
	readonly values: ReadonlyMap<string, { readonly value: number | null; readonly severity: string | null }>
	readonly ruleNames: ReadonlyMap<string, string>
	readonly incident: {
		readonly id: AlertIncidentId
		readonly status: string
		readonly acknowledgedAt: number | null
		readonly firstTriggeredAt: number
	} | null
	readonly stopReason: string | null
}

/**
 * The label a diagnosis chose: the longest choice its headline starts with (as the prompt asks, so
 * `network_timeout` beats `network`), else the first choice its headline or cause names.
 */
export const classifyDiagnosis = (
	choices: ReadonlyArray<string>,
	headline: string | null,
	suspectedCause: string | null,
): string | null => {
	const norm = (text: string) => Str.replaceAll("_", " ")(Str.toLowerCase(text))
	const leading = (text: string | null): Option.Option<string> =>
		text === null
			? Option.none()
			: Arr.head(
					Arr.sort(
						Arr.filter(choices, (choice) =>
							Str.startsWith(norm(choice))(Str.trimStart(norm(text))),
						),
						Order.flip(Order.mapInput(Order.Number, (choice: string) => choice.length)),
					),
				)
	const named = (text: string | null): Option.Option<string> =>
		text === null
			? Option.none()
			: Arr.findFirst(choices, (choice) => Str.includes(norm(choice))(norm(text)))
	// The headline first; the suspected cause when the headline names no choice.
	return Option.getOrNull(
		Option.orElse(
			Option.orElse(leading(headline), () => named(headline)),
			() => named(suspectedCause),
		),
	)
}

const signalKey = (ruleId: string, groupKey: string) => `${ruleId}\u0000${groupKey}`

export class AlertFlowRunner extends Context.Service<AlertFlowRunner, AlertFlowRunnerApi>()(
	"@maple/backend/services/alerts/AlertFlowRunner",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const alerts = yield* AlertsService
			const starter = yield* InvestigationStarter
			const warehouse = yield* WarehouseQueryService
			const dbExecute = makeDbExecute(database, "AlertFlowRunner", makePersistenceError)

			const selectDue = (nowMs: number) =>
				dbExecute((db) =>
					db.run(
						PG.from(AlertFlowRuns)
							.select("id", "attempt", "nextWakeAt")
							.where(($) => [
								$.status.in_("running", "incident_open"),
								$.nextWakeAt.lte(Num.sum(nowMs, FLOW_WAKE_SLACK_MS)),
								$.claimedAt
									.isNull()
									.or($.claimedAt.lt(Num.subtract(nowMs, FLOW_RUN_LEASE_MS))),
							])
							.orderBy(["nextWakeAt", "asc"], ["id", "asc"])
							.limit(FLOW_RUNS_PER_TICK),
					),
				)

			/** Claims one run right before it is advanced, so its lease starts when its work does. */
			const claim = (due: { readonly id: AlertFlowRunRow["id"]; readonly attempt: number }) =>
				Effect.gen(function* () {
					const nowMs = yield* runtime.now
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.update(AlertFlowRuns)
								.set({ claimedAt: nowMs, attempt: Num.increment(due.attempt) })
								.where(($) => [
									$.id.eq(due.id),
									$.attempt.eq(due.attempt),
									$.status.in_("running", "incident_open"),
									$.claimedAt
										.isNull()
										.or($.claimedAt.lt(Num.subtract(nowMs, FLOW_RUN_LEASE_MS))),
								])
								.returning(),
						),
					)
					const run = Arr.head(rows)
					// Decide at the wake it was picked up for, never earlier than now.
					const wakeAt = Option.match(run, {
						onNone: () => null,
						onSome: (claimed) => claimed.nextWakeAt,
					})
					const decideAt =
						wakeAt === null
							? nowMs
							: Num.ReducerMax.combine(
									nowMs,
									Num.ReducerMin.combine(wakeAt, Num.sum(nowMs, FLOW_WAKE_SLACK_MS)),
								)
					return { run, nowMs: decideAt }
				})

			const loadFacts = (run: AlertFlowRunRow) =>
				dbExecute((db) =>
					Effect.gen(function* () {
						const [versions, flows] = yield* Effect.all([
							db.run(
								PG.from(AlertFlowVersions)
									.select("graphJson")
									.where(($) => [
										$.orgId.eq(run.orgId),
										$.flowId.eq(run.flowId),
										$.version.eq(run.version),
									])
									.limit(1),
							),
							db.run(
								PG.from(AlertFlows)
									.select("name", "enabled")
									.where(($) => [$.orgId.eq(run.orgId), $.id.eq(run.flowId)])
									.limit(1),
							),
						])
						const graph = versions[0]?.graphJson
						const flow = flows[0]
						if (graph === undefined || flow === undefined) return null
						const flowName = flow.name
						const ruleIds = Arr.dedupe(
							Arr.flatMap(graph.nodes, (node): ReadonlyArray<AlertRuleId> =>
								node.kind === "signal" ? [node.rule_id] : [],
							),
						)
						const [states, rules, incidents, interrupts] = yield* Effect.all([
							Arr.isReadonlyArrayNonEmpty(ruleIds)
								? db.run(
										PG.from(AlertRuleStates)
											.select(
												"ruleId",
												"groupKey",
												"signalSince",
												"signalSeverity",
												"lastValue",
											)
											.where(($) => [$.orgId.eq(run.orgId), $.ruleId.in_(...ruleIds)]),
									)
								: Effect.succeed([]),
							Arr.isReadonlyArrayNonEmpty(ruleIds)
								? db.run(
										PG.from(AlertRules)
											.select("id", "name", "enabled")
											.where(($) => [$.orgId.eq(run.orgId), $.id.in_(...ruleIds)]),
									)
								: Effect.succeed([]),
							db.run(
								PG.from(AlertIncidents)
									.select("id", "status", "acknowledgedAt", "firstTriggeredAt")
									.where(($) => [$.orgId.eq(run.orgId), $.flowRunId.eq(run.id)])
									.limit(1),
							),
							db.run(
								PG.from(AlertFlowDeferreds)
									.select("name", "exitJson")
									.where(($) => [
										$.orgId.eq(run.orgId),
										$.runId.eq(run.id),
										$.name.eq(INTERRUPT_SIGNAL_NAME),
										$.completedAt.isNotNull(),
									])
									.limit(1),
							),
						])
						return {
							graph,
							flowName,
							values: new Map(
								Arr.map(
									states,
									(s) =>
										[
											signalKey(s.ruleId, s.groupKey),
											{ value: s.lastValue, severity: s.signalSeverity },
										] as const,
								),
							),
							signals: new Map(
								Arr.map(
									states,
									(s) => [signalKey(s.ruleId, s.groupKey), s.signalSince] as const,
								),
							),
							ruleNames: new Map(Arr.map(rules, (r) => [r.id, r.name] as const)),
							incident: incidents[0] ?? null,
							// A pending durable cancellation, a flow turned off, or a trigger rule deleted or disabled, stops the run.
							stopReason:
								interrupts.length > 0
									? decodeInterruptSignalReason(
											interrupts[0]?.exitJson,
											"the alert flow run was cancelled",
										)
									: !flow.enabled
										? "the flow was disabled"
										: !Arr.some(rules, (r) => r.id === run.triggerRuleId && r.enabled)
											? "its rule was disabled or deleted"
											: null,
						} satisfies RunFacts
					}),
				)

			/**
			 * The breach the signal counts for the run's group, or the earliest of any group when it has
			 * none: when it began, and the state key of the group it came from.
			 */
			const breachOf = (
				facts: RunFacts,
				ruleId: AlertRuleId,
				groupKey: string,
				sameGroup: boolean,
			): { readonly since: number; readonly key: string } | null => {
				const key = signalKey(ruleId, groupKey)
				const exact = facts.signals.get(key)
				if (exact !== undefined && exact !== null) return { since: exact, key }
				if (sameGroup) return null
				const starts = Arr.flatMap([...facts.signals.entries()], ([other, since]) =>
					Str.startsWith(`${ruleId}\u0000`)(other) && since !== null ? [{ since, key: other }] : [],
				)
				return Arr.reduce(starts, null, (earliest: { since: number; key: string } | null, start) =>
					earliest === null || start.since < earliest.since ? start : earliest,
				)
			}

			const deployedWithin = Effect.fn("AlertFlowRunner.deployedWithin")(function* (
				orgId: OrgId,
				serviceName: string | null,
				withinMinutes: number,
				nowMs: number,
			) {
				const rows = yield* warehouse.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(
						CH.releasesListQuery(
							serviceName === null ? { limit: 20 } : { serviceName, limit: 20 },
						),
						{
							orgId,
							// A day of history before the window: a release already running then is no deploy.
							startTime: formatWarehouseDateTime(
								Num.subtract(
									Num.subtract(nowMs, Num.multiply(withinMinutes, MINUTE)),
									DEPLOY_HISTORY_MS,
								),
							),
							endTime: formatWarehouseDateTime(nowMs),
						},
					),
					{ profile: "list", context: "alertFlowDeployGate" },
				)
				const since = Num.subtract(nowMs, Num.multiply(withinMinutes, MINUTE))
				return Arr.some(rows, (row) => Number(row.firstSeen.epochMilliseconds) >= since)
			})

			const gatherTopErrors = Effect.fn("AlertFlowRunner.gatherTopErrors")(function* (
				orgId: OrgId,
				limit: number,
				nowMs: number,
			) {
				const rows = yield* warehouse.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(CH.errorsByTypeQuery({ limit }), {
						orgId,
						startTime: formatWarehouseDateTime(Num.subtract(nowMs, Num.multiply(30, MINUTE))),
						endTime: formatWarehouseDateTime(nowMs),
					}),
					{ profile: "list", context: "alertFlowGatherErrors" },
				)
				return Arr.map(rows, (row) => `${row.errorLabel} (${row.count})`)
			})

			const gatherDeploys = Effect.fn("AlertFlowRunner.gatherDeploys")(function* (
				orgId: OrgId,
				limit: number,
				nowMs: number,
			) {
				const rows = yield* warehouse.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(CH.releasesListQuery({ limit }), {
						orgId,
						startTime: formatWarehouseDateTime(
							Num.subtract(nowMs, Num.multiply(Num.multiply(24, 60), MINUTE)),
						),
						endTime: formatWarehouseDateTime(nowMs),
					}),
					{ profile: "list", context: "alertFlowGatherDeploys" },
				)
				return Arr.map(rows, (row) => `${row.serviceName} ${Str.slice(0, 8)(row.commitSha)}`)
			})

			/** A read the run goes on without still leaves a warning and a span attribute. */
			const noteReadFailure =
				(read: string) =>
				<A, E, R>(effect: Effect.Effect<A, E, R>) =>
					effect.pipe(
						Effect.tapError((error) =>
							Effect.andThen(
								Effect.annotateCurrentSpan("maple.alert_flow.read_failed", read),
								Effect.logWarning("alert flow read failed; the run goes on without it").pipe(
									Effect.annotateLogs({ read, error: String(error) }),
								),
							),
						),
					)

			/** One gather item; a failed query reads as nothing gathered, so the run goes on. */
			const gatherItem = (
				orgId: OrgId,
				item: AlertFlowGatherItem,
				nowMs: number,
			): Effect.Effect<{ readonly type: string; readonly lines: ReadonlyArray<string> }> => {
				const none = (): ReadonlyArray<string> => []
				const lines =
					item.type === "top_failing_routes"
						? gatherTopErrors(orgId, item.limit, nowMs).pipe(
								noteReadFailure("top_failing_routes"),
								Effect.orElseSucceed(none),
							)
						: item.type === "recent_deploys"
							? gatherDeploys(orgId, item.limit, nowMs).pipe(
									noteReadFailure("recent_deploys"),
									Effect.orElseSucceed(none),
								)
							: Effect.succeed(none())
				return lines.pipe(Effect.map((found) => ({ type: item.type, lines: found })))
			}

			/** Starts the investigation under the org's daily budget; null when the budget refuses it. */
			const startInvestigation = Effect.fn("AlertFlowRunner.startInvestigation")(function* (
				run: AlertFlowRunRow,
				facts: RunFacts,
				node: AlertFlowNodeOf<"investigate">,
				context: FlowRunContext,
				nowMs: number,
			) {
				const triggerName = facts.ruleNames.get(run.triggerRuleId) ?? "an alert rule"
				const gathered = Arr.join(
					Arr.map(Rec.toEntries(context.gather), ([id, g]) => `${id}: ${g.count} items`),
					"; ",
				)
				const classify =
					node.classify === undefined
						? ""
						: `\n\nAnswer this question: ${node.classify.question} Choose exactly one of: ${Arr.join(node.classify.choices, ", ")}. Start your headline with the choice you pick.`
				const subject = new InvestigationFreeformSubject({
					type: "freeform",
					title: `${facts.flowName}: ${triggerName} breached for ${run.groupKey}`,
					prompt: `The alert flow "${facts.flowName}" reached an investigate step. ${triggerName} is breaching for group ${run.groupKey} (value ${context.trigger.value ?? "unknown"}, severity ${context.trigger.severity}).${gathered === "" ? "" : ` Gathered: ${gathered}.`}${node.instructions === undefined ? "" : `\n\n${node.instructions}`}${classify}`,
					contextRefs: [],
				})
				const snapshot = new InvestigationSubjectSnapshot({
					title: subject.title,
					scope: run.groupKey,
					status: "open",
					severity: context.trigger.severity === "critical" ? "high" : "medium",
					facts: [{ label: "Flow", value: facts.flowName }],
					references: [],
					incidentStartedAt: decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(run.startedAt))),
					incidentEndedAt: null,
					signalType: null,
					observedValue: context.trigger.value,
				})
				const investigationId = decodeInvestigationIdSync(runtime.makeUuid())
				const admission = yield* starter.admit({
					orgId: run.orgId,
					nowMs,
					severity: snapshot.severity,
					annotations: { "maple.alert_flow.run_id": run.id },
					// Only while this tick still holds the run: a lapsed claim must not spend the budget twice.
					spend: (db) =>
						Effect.gen(function* () {
							const held = yield* db.run(
								PG.from(AlertFlowRuns)
									.select("id")
									.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)])
									.forUpdate(),
							)
							if (held.length === 0) return false
							yield* db.run(
								PG.insertInto(Investigations).values({
									id: investigationId,
									orgId: run.orgId,
									status: "investigating",
									seededBy: "system",
									subjectJson: subject,
									snapshotJson: snapshot,
									incidentKind: null,
									incidentId: null,
									issueId: null,
									startedAt: nowMs,
									autonomousTurns: 1,
									createdAt: nowMs,
									updatedAt: nowMs,
								}),
							)
							// On the run at once: a tick whose later write fails polls this one, not a second.
							yield* db.run(
								PG.update(AlertFlowRuns)
									.set({ investigationId })
									.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
							)
							return true
						}),
				})
				if (!admission.admitted || !admission.value) return null
				yield* starter.startTurn({
					orgId: run.orgId,
					investigationId,
					subject,
					snapshot,
					// Raised by an alert flow on its own, like an incident's triage: nobody wrote its prompt.
					startedBy: { kind: "producer", producer: "incident_triage" },
					nowMs,
				})
				return investigationId
			})

			const readDiagnosis = (run: AlertFlowRunRow, node: AlertFlowNodeOf<"investigate">) =>
				run.investigationId === null
					? Effect.succeed(null)
					: dbExecute((db) =>
							db.run(
								PG.from(Investigations)
									.select(
										"status",
										"reportJson",
										"confidence",
										"severity",
										"diagnosedAt",
										"updatedAt",
									)
									.where(($) => [
										$.orgId.eq(run.orgId),
										$.id.eq(run.investigationId ?? investigationNone),
									])
									.limit(1),
							),
						).pipe(
							Effect.map((rows) => {
								const row = rows[0]
								if (
									row === undefined ||
									(row.status !== "diagnosed" && row.status !== "inconclusive")
								)
									return null
								const report = row.reportJson
								const headline = report?.headline ?? report?.summary ?? null
								const suspectedCause = report?.suspectedCause ?? null
								const diagnosis = {
									status: row.status,
									confidence: row.confidence,
									severity: row.severity,
									classification:
										node.classify === undefined
											? null
											: classifyDiagnosis(
													node.classify.choices,
													headline,
													suspectedCause,
												),
									headline,
									suspectedCause,
								} satisfies FlowRunContext["diagnosis"]
								// When it landed: a diagnosis past the node's limit takes `timeout`.
								return { diagnosis, landedAtMs: row.diagnosedAt ?? row.updatedAt }
							}),
						)

			const advance = Effect.fn("AlertFlowRunner.advance")(function* (
				run: AlertFlowRunRow,
				nowMs: number,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: run.orgId,
					"maple.alert_flow.id": run.flowId,
					"maple.alert_flow.run_id": run.id,
					"maple.alert_flow.version": run.version,
					"maple.alert_flow.mode": run.mode,
				})
				const loaded = yield* loadFacts(run)
				if (loaded === null || loaded.stopReason !== null) {
					// Nothing will advance it again: close what it opened and end it.
					const note = `Resolved: ${loaded?.stopReason ?? "the flow was deleted"}`
					yield* alerts.flowResolveRun(run.orgId, run.id, note)
					yield* finish(run, { status: "cancelled", nextWakeAt: null, endedAt: nowMs }, [])
					return { acted: false, ended: true }
				}
				const facts: RunFacts = loaded
				let context: FlowRunContext = Option.getOrElse(decodeContext(run.contextJson), () => ({
					trigger: {
						signalNodeId: run.triggerNodeId,
						value: null,
						severity: "critical",
						groupKey: run.groupKey,
						labels: {},
					},
					signals: {},
					gather: {},
					diagnosis: null,
				}))
				let tokens: FlowTokenState = run.tokensJson
				let incidentId = run.incidentId
				let investigationId = run.investigationId
				let acted = run.acted
				const steps: Array<StepWrite> = []
				// The episode that started this run, not a newer one: a breach that recovered and came back
				// during a wait must not pass the old run's recheck (it gets its own run).
				const triggerEpisode = facts.signals.get(signalKey(run.triggerRuleId, run.groupKey)) ?? null
				const triggerBreaching = triggerEpisode !== null && triggerEpisode === run.startedAt

				// Lifecycle: resolve with the trigger, and start the incident-event paths that are due.
				let incident = facts.incident
				if (incident !== null && incident.status === "open" && !triggerBreaching) {
					yield* alerts.flowResolve(
						run.orgId,
						incident.id,
						`Resolved: ${facts.ruleNames.get(run.triggerRuleId) ?? "the signal"} is back within its threshold`,
					)
					incident = { ...incident, status: "resolved" }
				}
				const lifecycleNodes = Arr.flatMap(facts.graph.nodes, (node) =>
					node.kind === "incident_event" ? [node] : [],
				)
				let pendingUnackAt: number | null = null
				if (incident !== null) {
					const repeatCounts = yield* Effect.forEach(lifecycleNodes, (node) => {
						const repeated = node.event.type === "repeated" ? node.event : null
						return repeated !== null
							? dbExecute((db) =>
									db.run(
										PG.from(AlertIncidents)
											.select("id")
											.where(($) => [
												$.orgId.eq(run.orgId),
												$.flowId.eq(run.flowId),
												$.firstTriggeredAt.gte(
													Num.subtract(
														nowMs,
														Num.multiply(repeated.within_minutes, MINUTE),
													),
												),
											])
											.limit(repeated.count),
									),
								).pipe(Effect.map((rows) => rows.length))
							: Effect.succeed(0)
					})
					Arr.forEach(lifecycleNodes, (node, index) => {
						const event = node.event
						if (incident === null) return
						if (event.type === "resolved" && incident.status === "resolved")
							tokens = startLifecycleToken(tokens, node.id, nowMs)
						if (event.type === "repeated" && (repeatCounts[index] ?? 0) >= event.count)
							tokens = startLifecycleToken(tokens, node.id, nowMs)
						if (
							event.type === "unacknowledged" &&
							incident.status === "open" &&
							incident.acknowledgedAt === null
						) {
							const dueAt = Num.sum(
								incident.firstTriggeredAt,
								Num.multiply(event.after_minutes, MINUTE),
							)
							if (nowMs >= dueAt) tokens = startLifecycleToken(tokens, node.id, nowMs)
							else
								pendingUnackAt =
									pendingUnackAt === null
										? dueAt
										: Num.ReducerMin.combine(pendingUnackAt, dueAt)
						}
					})
				}

				const record = (step: StepWrite) => {
					steps.push(step)
				}
				const act = (
					node: AlertFlowNode,
					action: Parameters<typeof alerts.flowAct>[1],
					severity: "warning" | "critical",
				) =>
					Effect.gen(function* () {
						if (run.mode === "shadow") {
							// A shadow run that reached an action completed, as a live one would have.
							acted = true
							return { outcome: "would_send" as const, detail: "shadow mode: nothing sent" }
						}
						const result = yield* alerts.flowAct(
							{
								orgId: run.orgId,
								flowId: run.flowId,
								flowName: facts.flowName,
								runId: run.id,
								nodeId: node.id,
								attempt: run.attempt,
								triggerRuleId: run.triggerRuleId,
								groupKey: run.groupKey,
								severity,
								value: context.trigger.value,
								detail: context.diagnosis?.headline ?? null,
								nowMs,
							},
							action,
						)
						incidentId = result.incidentId
						acted = true
						if (result.queued === null)
							return {
								outcome: "sent" as const,
								detail: `${node.kind}: sent on an earlier attempt`,
							}
						if (result.statusPage === "missing")
							return {
								outcome: "failed" as const,
								detail: "status_page: the page or component no longer exists",
							}
						// Every destination it names is turned off: the step reached nobody, so say so.
						if (action.kind === "notify" && result.queued === 0)
							return {
								outcome: "failed" as const,
								detail: "notify: no enabled destination to send to",
							}
						if (result.statusPage === "unchanged")
							return {
								outcome: "passed" as const,
								detail: "status_page: the component is already on the incident",
							}
						return { outcome: "sent" as const, detail: `${node.kind}: ${result.queued} queued` }
					})

				let drained = false
				const stepOnce = Effect.gen(function* () {
					const token = Arr.head(dueTokens(tokens, nowMs))
					if (Option.isNone(token)) {
						drained = true
						return
					}
					const { nodeId, enteredAtMs } = token.value
					const node = nodeById(facts.graph, nodeId)
					if (node === undefined) {
						tokens = takePort(facts.graph, tokens, nodeId, "", nowMs)
						return
					}
					const decided = yield* executeNode(node, enteredAtMs)
					if (decided.kind === "wait") {
						tokens = sleepToken(tokens, nodeId, decided.untilMs)
						record({
							nodeId,
							port: null,
							outcome: "waiting",
							detail: decided.detail,
							output: null,
							startedAt: enteredAtMs,
							endedAt: null,
						})
						return
					}
					tokens = takePort(facts.graph, tokens, nodeId, decided.port, nowMs)
					record({
						nodeId,
						port: decided.port === "" ? null : decided.port,
						outcome: decided.outcome,
						detail: decided.detail,
						output: decided.output,
						startedAt: enteredAtMs,
						endedAt: nowMs,
					})
				})
				yield* Effect.forEach(
					Arr.range(1, MAX_NODES_PER_ADVANCE),
					() => (drained ? Effect.void : stepOnce),
					{
						discard: true,
					},
				)

				function executeNode(node: AlertFlowNode, enteredAtMs: number) {
					return Effect.gen(function* (): Effect.fn.Return<
						| { readonly kind: "wait"; readonly untilMs: number; readonly detail: string | null }
						| {
								readonly kind: "take"
								readonly port: string
								readonly outcome: AlertFlowStepOutcome
								readonly detail: string | null
								readonly output: Record<string, unknown> | null
						  },
						AlertPersistenceError
					> {
						const take = (
							port: string,
							outcome: AlertFlowStepOutcome,
							detail: string | null,
							output: Record<string, unknown> | null = null,
						) => ({ kind: "take", port, outcome, detail, output }) as const
						switch (node.kind) {
							case "signal":
								return take(
									"out",
									"passed",
									`${facts.ruleNames.get(node.rule_id) ?? "rule"} breached (${context.trigger.value ?? "no value"})`,
								)
							case "incident_event":
								return take("out", "passed", null)
							case "end":
								return take(
									"",
									node.outcome === "suppressed" ? "suppressed" : "passed",
									`stopped: ${node.outcome}`,
								)
							case "correlate": {
								const sameGroup = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
								const inputs = Arr.flatMap(
									predecessors(facts.graph, node.id),
									(id): ReadonlyArray<SignalState> => {
										const input = nodeById(facts.graph, id)
										return input?.kind === "signal"
											? [
													{
														nodeId: id,
														breachedSinceMs:
															breachOf(
																facts,
																input.rule_id,
																run.groupKey,
																sameGroup,
															)?.since ?? null,
													},
												]
											: []
									},
								)
								const decision = decideCorrelate(node, inputs, run.startedAt, nowMs)
								if (decision.kind === "take" && decision.port === "met") {
									// Branches read each correlated signal's value (`signal.<node>.value`).
									const values = Arr.flatMap(predecessors(facts.graph, node.id), (id) => {
										const input = nodeById(facts.graph, id)
										if (input?.kind !== "signal") return []
										// The value of the group whose breach met the correlation, not the run's own; null
										// when none breaches, unless the run already holds one (its trigger's).
										const breach = breachOf(facts, input.rule_id, run.groupKey, sameGroup)
										if (breach === null)
											return context.signals[id] === undefined
												? [[id, { value: null }] as const]
												: []
										return [
											[
												id,
												{ value: facts.values.get(breach.key)?.value ?? null },
											] as const,
										]
									})
									context = {
										...context,
										signals: { ...context.signals, ...Rec.fromEntries(values) },
									}
								}
								if (decision.kind === "wait")
									return {
										kind: "wait",
										untilMs: Num.ReducerMin.combine(
											decision.untilMs,
											Num.sum(nowMs, MINUTE),
										),
										detail: "waiting for the other signals",
									}
								return take(
									decision.port,
									decision.port === "met" ? "passed" : "suppressed",
									decision.port === "met"
										? "all signals breaching"
										: "the other signals stayed healthy",
								)
							}
							case "gate": {
								const deploys = yield* Effect.forEach(node.conditions, (condition) =>
									condition.type === "deploy"
										? deployedWithin(
												run.orgId,
												condition.service_name,
												condition.within_minutes,
												nowMs,
											).pipe(
												Effect.map(
													(hit) =>
														[
															`${condition.service_name ?? ""}|${condition.within_minutes}`,
															hit,
														] as const,
												),
												noteReadFailure("deploy_gate"),
												Effect.orElseSucceed(
													() =>
														[
															`${condition.service_name ?? ""}|${condition.within_minutes}`,
															false,
														] as const,
												),
											)
										: Effect.succeed(null),
								)
								const deployed = new Map(
									Arr.flatMap(deploys, (entry) => (entry === null ? [] : [entry])),
								)
								// Maintenance windows are written as silences ahead of time (the `maintenance_windows`
								// lane), so one silence read answers both conditions.
								const needsSilence = Arr.some(
									node.conditions,
									(c) => c.type === "silence" || c.type === "maintenance",
								)
								const silence = needsSilence
									? yield* alerts.flowSilenced(
											run.orgId,
											run.triggerRuleId,
											run.groupKey,
											nowMs,
										)
									: { silenced: false, maintenance: false }
								const holding = firstHoldingGate(
									node,
									{
										deployInWindow: (service, within) =>
											deployed.get(`${service ?? ""}|${within}`) ?? false,
										maintenanceOpen: silence.maintenance,
										silenced: silence.silenced,
									},
									context,
									nowMs,
								)
								return holding === null
									? take("pass", "passed", "no condition holds")
									: take("suppressed", "suppressed", `held back: ${holding.type}`)
							}
							case "wait": {
								const decision = decideWait(node, enteredAtMs, nowMs, triggerBreaching)
								if (decision.kind === "wait")
									return {
										kind: "wait",
										untilMs: decision.untilMs,
										detail: `waiting ${node.minutes}m`,
									}
								return take(
									decision.port,
									decision.port === "recovered" ? "suppressed" : "passed",
									decision.port === "recovered"
										? "recovered while waiting"
										: "still breaching",
								)
							}
							case "gather": {
								const items = yield* Effect.forEach(node.items, (item) =>
									gatherItem(run.orgId, item, nowMs),
								)
								const count = Arr.reduce(items, 0, (sum, item) =>
									Num.sum(sum, item.lines.length),
								)
								context = { ...context, gather: { ...context.gather, [node.id]: { count } } }
								return take(
									"out",
									"passed",
									`${count} items`,
									Rec.fromEntries(
										Arr.map(items, (item) => [item.type, item.lines] as const),
									),
								)
							}
							case "investigate": {
								if (investigationId === null) {
									const started = yield* startInvestigation(
										run,
										facts,
										node,
										context,
										nowMs,
									).pipe(
										Effect.catchCause((cause) =>
											Cause.hasInterruptsOnly(cause)
												? Effect.interrupt
												: Effect.logWarning(
														"Alert flow investigation did not start",
													).pipe(
														Effect.annotateLogs({
															runId: run.id,
															error: summarizeCause(cause),
														}),
														Effect.as(null),
													),
										),
									)
									if (started === null) {
										context = {
											...context,
											diagnosis: {
												status: "timeout",
												confidence: null,
												severity: null,
												classification: null,
												headline: null,
												suspectedCause: null,
											},
										}
										return take(
											"timeout",
											"passed",
											"no investigation: the daily budget or the agent was unavailable",
										)
									}
									investigationId = started
									return {
										kind: "wait",
										untilMs: Num.sum(nowMs, INVESTIGATION_POLL_MS),
										detail: "investigating",
									}
								}
								const landed = yield* readDiagnosis({ ...run, investigationId }, node)
								const decision = decideInvestigate(
									node,
									enteredAtMs,
									nowMs,
									landed?.landedAtMs ?? null,
								)
								const diagnosis =
									decision.kind === "take" && decision.port === "diagnosis"
										? (landed?.diagnosis ?? null)
										: null
								if (decision.kind === "wait")
									return {
										kind: "wait",
										untilMs: Num.ReducerMin.combine(
											decision.untilMs,
											Num.sum(nowMs, INVESTIGATION_POLL_MS),
										),
										detail: "investigating",
									}
								context = {
									...context,
									diagnosis: diagnosis ?? {
										status: "timeout",
										confidence: null,
										severity: null,
										classification: null,
										headline: null,
										suspectedCause: null,
									},
								}
								return take(
									decision.port,
									"passed",
									diagnosis?.headline ?? "no diagnosis in time",
								)
							}
							case "branch": {
								const port = decideBranch(node, context)
								return take(port, "passed", `took ${port}`)
							}
							case "notify": {
								const result = yield* act(
									node,
									{ kind: "notify", destinationIds: node.destination_ids },
									node.severity,
								)
								return take("out", result.outcome, result.detail)
							}
							case "page": {
								const result = yield* act(
									node,
									{ kind: "page", chainId: node.escalation_chain_id },
									node.severity,
								)
								return take("out", result.outcome, result.detail)
							}
							case "status_page": {
								const result = yield* act(
									node,
									{
										kind: "status_page",
										pageId: node.status_page_id,
										componentId: node.component_id,
										status: node.status,
									},
									"critical",
								)
								return take("out", result.outcome, result.detail)
							}
						}
					})
				}

				const incidentOpen = incident !== null ? incident.status === "open" : incidentId !== null
				const wake = nextWakeAt(tokens)
				const status: AlertFlowRunStatus = Arr.isReadonlyArrayNonEmpty(tokens.tokens)
					? "running"
					: incidentOpen
						? "incident_open"
						: acted
							? "completed"
							: "suppressed"
				const ended = status === "completed" || status === "suppressed"
				// While its incident is open a run also wakes for an unacknowledged path and its poll.
				const incidentWake = incidentOpen
					? Num.ReducerMin.combine(
							pendingUnackAt ?? Number.POSITIVE_INFINITY,
							Num.sum(nowMs, INCIDENT_POLL_MS),
						)
					: Number.POSITIVE_INFINITY
				const nextWake =
					status === "running"
						? Num.ReducerMin.combine(wake ?? Number.POSITIVE_INFINITY, incidentWake)
						: status === "incident_open"
							? incidentWake
							: null
				const written = yield* finish(
					run,
					{
						status,
						nextWakeAt: nextWake,
						endedAt: ended ? nowMs : null,
						tokensJson: tokens,
						contextJson: { ...context },
						incidentId,
						investigationId,
						acted,
					},
					steps,
					ended ? context.trigger.labels : undefined,
				)
				yield* Effect.annotateCurrentSpan({
					"maple.alert_flow.status": status,
					"maple.alert_flow.steps": steps.length,
				})
				return { acted: written && acted && !run.acted, ended: written && ended }
			})

			const buildInvestigationPayload = (
				payload: AlertFlowWorkflowPayload,
				flowName: string,
				ruleName: string,
				node: AlertFlowNodeOf<"investigate">,
				context: FlowRunContext,
			) => {
				const gathered = Arr.join(
					Arr.map(Rec.toEntries(context.gather), ([id, g]) => `${id}: ${g.count} items`),
					"; ",
				)
				const classify =
					node.classify === undefined
						? ""
						: `\n\nAnswer this question: ${node.classify.question} Choose exactly one of: ${Arr.join(node.classify.choices, ", ")}. Start your headline with the choice you pick.`
				const subject = new InvestigationFreeformSubject({
					type: "freeform",
					title: `${flowName}: ${ruleName} breached for ${payload.groupKey}`,
					prompt: `The alert flow "${flowName}" reached an investigate step. ${ruleName} is breaching for group ${payload.groupKey} (value ${context.trigger.value ?? "unknown"}, severity ${context.trigger.severity}).${gathered === "" ? "" : ` Gathered: ${gathered}.`}${node.instructions === undefined ? "" : `\n\n${node.instructions}`}${classify}`,
					contextRefs: [],
				})
				const snapshot = new InvestigationSubjectSnapshot({
					title: subject.title,
					scope: payload.groupKey,
					status: "open",
					severity: context.trigger.severity === "critical" ? "high" : "medium",
					facts: [{ label: "Flow", value: flowName }],
					references: [],
					incidentStartedAt: decodeIsoSync(
						DateTime.formatIso(DateTime.makeUnsafe(payload.startedAt)),
					),
					incidentEndedAt: null,
					signalType: null,
					observedValue: context.trigger.value,
				})
				return { subject, snapshot }
			}

			/**
			 * Converts transient DB/RPC failures in `AlertFlowPorts` to defects so `PgWorkflowEngine`
			 * never memoizes them as permanent activity errors and `AlertFlowRunner` retries on the
			 * next tick.
			 */
			const dieOnPortFailure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, never, R> =>
				// oxlint-disable-next-line maple/no-effect-or-die -- AlertFlowPorts methods require E = never; transient DB/RPC failures must surface as defects so PgWorkflowEngine does not memoize them and AlertFlowRunner retries
				Effect.orDie(effect)

			const advanceV2 = Effect.fn("AlertFlowRunner.advanceV2")(function* (
				run: AlertFlowRunRow,
				nowMs: number,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: run.orgId,
					"maple.alert_flow.id": run.flowId,
					"maple.alert_flow.run_id": run.id,
					"maple.alert_flow.version": run.version,
					"maple.alert_flow.mode": run.mode,
					"maple.alert_flow.engine_version": run.engineVersion,
				})
				// Keep the replay seed immutable: only the trigger metadata from `run.contextJson` is
				// carried into `initialContext`, while `signals`, `gather`, and `diagnosis` start empty
				// so journaled deltas apply strictly along the DAG paths that produced them.
				const storedContext = decodeContext(run.contextJson)
				const triggerSeed = Option.isSome(storedContext)
					? storedContext.value.trigger
					: {
							signalNodeId: run.triggerNodeId,
							value: null,
							severity: "critical",
							groupKey: run.groupKey,
							labels: {},
						}
				const seedContext: FlowRunContext = {
					trigger: triggerSeed,
					signals: { [run.triggerNodeId]: { value: triggerSeed.value } },
					gather: {},
					diagnosis: null,
				}
				const payload: AlertFlowWorkflowPayload = {
					orgId: run.orgId,
					runId: run.id,
					flowId: run.flowId,
					version: run.version,
					mode: run.mode,
					groupKey: run.groupKey,
					triggerRuleId: run.triggerRuleId,
					triggerNodeId: run.triggerNodeId,
					startedAt: run.startedAt,
					initialContext: seedContext,
				}

				const ports: AlertFlowPortsApi = {
					loadFlowFacts: () =>
						dieOnPortFailure(
							loadFacts(run).pipe(
								Effect.map((loaded) =>
									loaded === null
										? null
										: {
												graph: loaded.graph,
												flowName: loaded.flowName,
												ruleNames: loaded.ruleNames,
												stopReason: loaded.stopReason,
											},
								),
							),
						),
					readSignals: (_p, ruleIds) =>
						dieOnPortFailure(
							(Arr.isReadonlyArrayNonEmpty(ruleIds)
								? dbExecute((db) =>
										db.run(
											PG.from(AlertRuleStates)
												.select(
													"ruleId",
													"groupKey",
													"signalSince",
													"signalSeverity",
													"lastValue",
												)
												.where(($) => [
													$.orgId.eq(run.orgId),
													$.ruleId.in_(...ruleIds),
												]),
										),
									)
								: Effect.succeed([])
							).pipe(
								Effect.map((states) => ({
									signals: new Map(
										Arr.map(
											states,
											(s) => [signalKey(s.ruleId, s.groupKey), s.signalSince] as const,
										),
									),
									values: new Map(
										Arr.map(
											states,
											(s) =>
												[
													signalKey(s.ruleId, s.groupKey),
													{ value: s.lastValue, severity: s.signalSeverity },
												] as const,
										),
									),
								})),
							),
						),
					isTriggerBreaching: () =>
						dieOnPortFailure(
							dbExecute((db) =>
								db.run(
									PG.from(AlertRuleStates)
										.select("signalSince")
										.where(($) => [
											$.orgId.eq(run.orgId),
											$.ruleId.eq(run.triggerRuleId),
											$.groupKey.eq(run.groupKey),
										])
										.limit(1),
								),
							).pipe(
								Effect.map((rows) => {
									const since = rows[0]?.signalSince ?? null
									return since !== null && since === run.startedAt
								}),
							),
						),
					checkDeployInWindow: (orgId, serviceName, withinMinutes, atMs) =>
						dieOnPortFailure(
							deployedWithin(orgId, serviceName, withinMinutes, atMs).pipe(
								noteReadFailure("deploy_gate"),
							),
						),
					checkSilenced: (orgId, ruleId, groupKey, atMs) =>
						dieOnPortFailure(alerts.flowSilenced(orgId, ruleId, groupKey, atMs)),
					gatherItem: (orgId, item, atMs) => gatherItem(orgId, item, atMs),
					admitInvestigation: (p, flowName, ruleName, node, context, atMs) =>
						dieOnPortFailure(
							Effect.gen(function* () {
								const committer = yield* Effect.serviceOption(WorkflowActivityCommitter)
								const { subject, snapshot } = buildInvestigationPayload(
									p,
									flowName,
									ruleName,
									node,
									context,
								)
								const investigationId = decodeInvestigationIdSync(runtime.makeUuid())
								const admission = yield* starter.admit({
									orgId: p.orgId,
									nowMs: atMs,
									severity: snapshot.severity,
									annotations: { "maple.alert_flow.run_id": p.runId },
									spend: (db) =>
										Effect.gen(function* () {
											const held = yield* db.run(
												PG.from(AlertFlowRuns)
													.select("id")
													.where(($) => [
														$.id.eq(run.id),
														$.attempt.eq(run.attempt),
													])
													.forUpdate(),
											)
											if (held.length === 0) return false
											yield* db.run(
												PG.insertInto(Investigations).values({
													id: investigationId,
													orgId: p.orgId,
													status: "investigating",
													seededBy: "system",
													subjectJson: subject,
													snapshotJson: snapshot,
													incidentKind: null,
													incidentId: null,
													issueId: null,
													startedAt: atMs,
													autonomousTurns: 1,
													createdAt: atMs,
													updatedAt: atMs,
												}),
											)
											yield* db.run(
												PG.update(AlertFlowRuns)
													.set({ investigationId })
													.where(($) => [
														$.id.eq(run.id),
														$.attempt.eq(run.attempt),
													]),
											)
											yield* db.run(
												PG.insertInto(AlertFlowRunSteps)
													.values({
														orgId: p.orgId,
														runId: p.runId,
														nodeId: node.id,
														port: null,
														outcome: "waiting",
														detail: "investigating",
														outputJson: null,
														startedAt: atMs,
														endedAt: null,
													})
													.onConflictDoNothing(),
											)
											if (Option.isSome(committer)) {
												yield* committer.value.commitSuccessInTx(
													db,
													{ investigationId, startedAtMs: atMs },
													atMs,
												)
											}
											return true
										}),
								})
								if (admission.admitted && admission.value) {
									if (Option.isSome(committer)) {
										committer.value.confirmCommitted()
									}
									return { investigationId, startedAtMs: atMs }
								}
								return null
							}),
						),
					kickoffInvestigation: (p, flowName, ruleName, node, context, investigationId, atMs) =>
						dieOnPortFailure(
							Effect.gen(function* () {
								// Check persisted investigation status first so a replay after a finished or failed
								// turn returns the prior kickoff outcome without starting another autonomous turn.
								const existing = yield* dbExecute((db) =>
									db.run(
										PG.from(Investigations)
											.select("status")
											.where(($) => [$.orgId.eq(p.orgId), $.id.eq(investigationId)])
											.limit(1),
									),
								)
								const status = existing[0]?.status
								if (status === "diagnosed" || status === "inconclusive") {
									return "started" as const
								}
								if (status === "failed") {
									return "unavailable" as const
								}
								const { subject, snapshot } = buildInvestigationPayload(
									p,
									flowName,
									ruleName,
									node,
									context,
								)
								const res = yield* starter.startTurn({
									orgId: p.orgId,
									investigationId,
									subject,
									snapshot,
									startedBy: { kind: "producer", producer: "incident_triage" },
									nowMs: atMs,
									messageId: `alert-flow-kickoff:${investigationId}`,
									retryable: true,
								})
								if (!res.started && res.reason === "error") {
									// Transient `beginTurn` RPC failure: propagate so `dieOnPortFailure`
									// avoids journaling `"unavailable"` and the next tick retries cleanly
									// with the same deduplicated `messageId`.
									return yield* new AlertPersistenceError({
										message: "Alert flow investigation kickoff RPC failed transiently",
									})
								}
								// `res.started` is true for both a fresh start and an idempotent replay of the
								// same `messageId` (`duplicate: true`); `reason === "busy"` means a different
								// turn (e.g. a user chat message) holds the slot so this kickoff was not accepted.
								return res.started ? ("started" as const) : ("unavailable" as const)
							}),
						),
					readDiagnosis: (orgId, investigationId, node) =>
						dieOnPortFailure(
							dbExecute((db) =>
								db.run(
									PG.from(Investigations)
										.select(
											"status",
											"reportJson",
											"confidence",
											"severity",
											"diagnosedAt",
											"updatedAt",
										)
										.where(($) => [$.orgId.eq(orgId), $.id.eq(investigationId)])
										.limit(1),
								),
							).pipe(
								Effect.map((rows): DiagnosisReadResult => {
									const row = rows[0]
									if (row === undefined) return { status: "pending" }
									if (row.status === "failed") return { status: "failed" }
									if (row.status !== "diagnosed" && row.status !== "inconclusive")
										return { status: "pending" }
									const report = row.reportJson
									const headline = report?.headline ?? report?.summary ?? null
									const suspectedCause = report?.suspectedCause ?? null
									return {
										status: "done",
										landedAtMs: row.diagnosedAt ?? row.updatedAt,
										diagnosis: {
											status: row.status,
											confidence: row.confidence,
											severity: row.severity,
											classification:
												node.classify === undefined
													? null
													: classifyDiagnosis(
															node.classify.choices,
															headline,
															suspectedCause,
														),
											headline,
											suspectedCause,
										},
									}
								}),
							),
						),
					act: (p, flowName, node, action, severity, context, atMs, idempotencyKey) => {
						if (p.mode === "shadow") {
							return Effect.succeed({
								outcome: "would_send" as const,
								detail: "shadow mode: nothing sent",
								incidentId: null,
								output: null,
							})
						}
						return dieOnPortFailure(
							alerts
								.flowAct(
									{
										orgId: p.orgId,
										flowId: p.flowId,
										flowName,
										runId: p.runId,
										nodeId: node.id,
										...(idempotencyKey === undefined ? undefined : { idempotencyKey }),
										attempt: run.attempt,
										triggerRuleId: p.triggerRuleId,
										groupKey: p.groupKey,
										severity,
										value: context.trigger.value,
										detail: context.diagnosis?.headline ?? null,
										nowMs: atMs,
									},
									action,
								)
								.pipe(
									Effect.map((result) => {
										if (result.queued === null)
											return {
												outcome: "sent" as const,
												detail: `${node.kind}: sent on an earlier attempt`,
												incidentId: result.incidentId,
												output: null,
											}
										if (result.statusPage === "missing")
											return {
												outcome: "failed" as const,
												detail: "status_page: the page or component no longer exists",
												incidentId: result.incidentId,
												output: { statusPage: result.statusPage },
											}
										if (action.kind === "notify" && result.queued === 0)
											return {
												outcome: "failed" as const,
												detail: "notify: no enabled destination to send to",
												incidentId: result.incidentId,
												output: { queued: 0 },
											}
										if (result.statusPage === "unchanged")
											return {
												outcome: "passed" as const,
												detail: "status_page: the component is already on the incident",
												incidentId: result.incidentId,
												output: { statusPage: result.statusPage },
											}
										return {
											outcome: "sent" as const,
											detail: `${node.kind}: ${result.queued} queued`,
											incidentId: result.incidentId,
											output:
												action.kind === "notify"
													? { queued: result.queued }
													: result.statusPage !== null
														? { statusPage: result.statusPage }
														: null,
										}
									}),
								),
						)
					},
					readIncident: (orgId, runId) =>
						dieOnPortFailure(
							dbExecute((db) =>
								db.run(
									PG.from(AlertIncidents)
										.select("id", "status", "acknowledgedAt", "firstTriggeredAt")
										.where(($) => [$.orgId.eq(orgId), $.flowRunId.eq(runId)])
										.limit(1),
								),
							).pipe(Effect.map((rows) => rows[0] ?? null)),
						),
					countRepeatedIncidents: (orgId, flowId, withinMinutes, limit, atMs) =>
						dieOnPortFailure(
							dbExecute((db) =>
								db.run(
									PG.from(AlertIncidents)
										.select("id")
										.where(($) => [
											$.orgId.eq(orgId),
											$.flowId.eq(flowId),
											$.firstTriggeredAt.gte(
												Num.subtract(atMs, Num.multiply(withinMinutes, MINUTE)),
											),
										])
										.limit(limit),
								),
							).pipe(Effect.map((rows) => rows.length)),
						),
					resolveRunIncident: (orgId, runId, note) =>
						dieOnPortFailure(alerts.flowResolveRun(orgId, runId, note)),
					noteWaitingStep: (orgId, runId, step) =>
						dbExecute((db) =>
							db.run(
								PG.insertInto(AlertFlowRunSteps)
									.values({
										orgId,
										runId,
										nodeId: step.nodeId,
										port: step.port,
										outcome: step.outcome,
										detail: step.detail,
										outputJson: step.output,
										startedAt: step.startedAt,
										endedAt: step.endedAt,
									})
									.onConflictDoNothing(),
							),
						).pipe(Effect.asVoid, Effect.ignore),
				}

				const outcome = yield* runClaimedWorkflow({
					database,
					now: runtime.now,
					run,
					decideAt: nowMs,
					workflow: AlertFlowWorkflow,
					payload,
					execute: executeAlertFlowWorkflow,
					onSuspend: (db, _row, earliestClockMs, decideAt) =>
						Effect.gen(function* () {
							const [incidents, pendingDeferreds] = yield* Effect.all([
								db.run(
									PG.from(AlertIncidents)
										.select("status")
										.where(($) => [$.orgId.eq(run.orgId), $.flowRunId.eq(run.id)])
										.limit(1),
								),
								db.run(
									PG.from(AlertFlowDeferreds)
										.select("name", "deliverAt")
										.where(($) => [$.runId.eq(run.id), $.completedAt.isNull()]),
								),
							])
							const incidentOpen = incidents[0]?.status === "open"
							const hasPendingInvestigate = Arr.some(
								pendingDeferreds,
								(d) =>
									Str.startsWith("DurableClock/investigate:")(d.name) ||
									(Str.startsWith("DurableClock/lifecycle:")(d.name) &&
										Str.includes(":investigate:")(d.name)),
							)
							const hasPendingCorrelate = Arr.some(pendingDeferreds, (d) =>
								Str.startsWith("DurableClock/correlate:")(d.name),
							)
							const hasPendingSignalWork = Arr.some(
								pendingDeferreds,
								(d) =>
									d.deliverAt !== null &&
									!Str.startsWith("DurableClock/unacked:")(d.name) &&
									!Str.startsWith("DurableClock/lifecycle:")(d.name),
							)
							const status =
								incidentOpen && !hasPendingSignalWork
									? ("incident_open" as const)
									: ("running" as const)
							const pollCeiling = Num.ReducerMin.combineAll([
								hasPendingInvestigate
									? Num.sum(decideAt, INVESTIGATION_POLL_MS)
									: Number.POSITIVE_INFINITY,
								hasPendingCorrelate ? Num.sum(decideAt, MINUTE) : Number.POSITIVE_INFINITY,
								incidentOpen ? Num.sum(decideAt, INCIDENT_POLL_MS) : Number.POSITIVE_INFINITY,
							])
							const computed = Num.ReducerMin.combine(
								earliestClockMs ?? Number.POSITIVE_INFINITY,
								pollCeiling,
							)
							return {
								status,
								nextWakeAt: Number.isFinite(computed) ? computed : Num.sum(decideAt, MINUTE),
							}
						}),
					onComplete: (db, completedRun) =>
						handoffSuccessorEpisode(db, completedRun, seedContext.trigger.labels),
					statusForSuccess: (v) => (v.acted ? "completed" : "suppressed"),
					leaseRenewMs: PG_WORKFLOW_LEASE_RENEW_MS,
				}).pipe(Effect.provideService(AlertFlowPorts, ports))

				if (outcome.outcome === "abandoned") {
					yield* Effect.logWarning("Alert flow run claim lost before its write").pipe(
						Effect.annotateLogs({ runId: run.id, attempt: run.attempt }),
					)
					return { acted: false, ended: false }
				}

				if (outcome.outcome === "completed") {
					const ended = outcome.written
					yield* Effect.annotateCurrentSpan({
						"maple.alert_flow.status": outcome.value.acted ? "completed" : "suppressed",
					})
					return { acted: outcome.written && outcome.value.acted && !run.acted, ended }
				}

				if (outcome.outcome === "cancelled") {
					yield* Effect.annotateCurrentSpan({ "maple.alert_flow.status": "cancelled" })
					return { acted: false, ended: outcome.written }
				}

				// Suspended: read `acted` straight from the fenced `onSuspend` update (no extra unfenced read).
				yield* Effect.annotateCurrentSpan({ "maple.alert_flow.status": outcome.status })
				return { acted: outcome.written && outcome.acted && !run.acted, ended: false }
			})

			/**
			 * Starts a successor run inside the caller's terminal transaction (already holding
			 * `lockFlowGroupSlot`) when a newer breach episode is open on the same `(flow, group)`.
			 */
			const handoffSuccessorEpisode = (
				db: MapleDb,
				completedRun: AlertFlowRunRow,
				labels: Readonly<Record<string, string>>,
			) =>
				Effect.gen(function* () {
					const states = yield* db.run(
						PG.from(AlertRuleStates)
							.select("signalSince", "signalSeverity", "lastValue")
							.where(($) => [
								$.orgId.eq(completedRun.orgId),
								$.ruleId.eq(completedRun.triggerRuleId),
								$.groupKey.eq(completedRun.groupKey),
							])
							.limit(1),
					)
					const state = states[0]
					const episodeStart = state?.signalSince ?? null
					if (episodeStart === null || episodeStart === completedRun.startedAt) return
					const flows = yield* db.run(
						PG.from(AlertFlows)
							.select("id", "version", "mode", "graphJson", "enabled")
							.where(($) => [$.orgId.eq(completedRun.orgId), $.id.eq(completedRun.flowId)])
							.limit(1),
					)
					const flow = flows[0]
					if (flow === undefined || !flow.enabled) return
					yield* startFlowRun(
						db,
						{
							id: flow.id,
							version: flow.version,
							mode: flow.mode,
							graph: flow.graphJson,
						},
						{
							orgId: completedRun.orgId,
							ruleId: completedRun.triggerRuleId,
							groupKey: completedRun.groupKey,
							severity: decodeSeverity(state?.signalSeverity ?? null),
							value: state?.lastValue ?? null,
							labels,
							nowMs: episodeStart,
						},
						() => decodeRunIdSync(runtime.makeUuid()),
					)
				})

			/** Writes the run back if this tick still holds its claim; the steps go with it. */
			const finish = (
				run: AlertFlowRunRow,
				update: Partial<
					Pick<
						AlertFlowRunRow,
						| "status"
						| "nextWakeAt"
						| "endedAt"
						| "tokensJson"
						| "contextJson"
						| "incidentId"
						| "investigationId"
						| "acted"
					>
				>,
				steps: ReadonlyArray<StepWrite>,
				handoffLabels?: Readonly<Record<string, string>>,
			) =>
				Effect.gen(function* () {
					const nowMs = yield* runtime.now
					const isTerminal =
						update.status === "completed" ||
						update.status === "suppressed" ||
						update.status === "cancelled" ||
						update.status === "failed"
					const written = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								if (isTerminal) {
									yield* lockFlowGroupSlot(db, run.flowId, run.groupKey)
								}
								const rows = yield* db.run(
									PG.update(AlertFlowRuns)
										.set({ ...update, claimedAt: null, failures: 0, updatedAt: nowMs })
										.where(($) => [
											$.id.eq(run.id),
											$.attempt.eq(run.attempt),
											// A run cancelled meanwhile stays cancelled.
											$.status.in_("running", "incident_open"),
										])
										.returning("id"),
								)
								if (rows.length === 0) return false
								yield* Effect.forEach(
									steps,
									(step) =>
										db.run(
											PG.insertInto(AlertFlowRunSteps)
												.values({
													orgId: run.orgId,
													runId: run.id,
													nodeId: step.nodeId,
													port: step.port,
													outcome: step.outcome,
													detail: step.detail,
													outputJson: step.output,
													startedAt: step.startedAt,
													endedAt: step.endedAt,
												})
												.onConflictDoUpdate({
													target: ["runId", "nodeId"],
													set: {
														port: step.port,
														outcome: step.outcome,
														detail: step.detail,
														outputJson: step.output,
														endedAt: step.endedAt,
													},
												}),
										),
									{ discard: true },
								)
								if (handoffLabels !== undefined) {
									yield* handoffSuccessorEpisode(db, run, handoffLabels)
								}
								return true
							}),
						),
					)
					if (!written)
						yield* Effect.logWarning("Alert flow run claim lost before its write").pipe(
							Effect.annotateLogs({ runId: run.id, attempt: run.attempt }),
						)
					return written
				})

			const runTick = Effect.gen(function* () {
				const tickStart = yield* runtime.now
				const due = yield* selectDue(tickStart)
				const results = yield* Effect.forEach(
					due,
					(next) =>
						Effect.gen(function* () {
							const { run: claimed, nowMs } = yield* claim(next)
							if (Option.isNone(claimed))
								return { claimed: false, acted: false, ended: false, failed: false }
							const run = claimed.value
							// Anything that fails past the claim is this run's failure alone: the batch goes on.
							const step = Effect.gen(function* () {
								if (run.failures >= MAX_FAILURES) {
									// A run given up on still closes what it opened (looked up by flowRunId, never orphaned).
									yield* alerts.flowResolveRun(
										run.orgId,
										run.id,
										"Resolved: the alert flow run failed to advance and was stopped",
									)
									yield* finish(
										run,
										{ status: "failed", nextWakeAt: null, endedAt: nowMs },
										[],
									)
									return { claimed: true, acted: false, ended: true, failed: true }
								}
								const result =
									run.engineVersion >= 2
										? yield* advanceV2(run, nowMs)
										: yield* advance(run, nowMs)
								return { ...result, claimed: true, failed: false }
							})
							return yield* step.pipe(
								Effect.catchCauseIf(
									(cause) => !Cause.hasInterruptsOnly(cause),
									(cause) =>
										Effect.gen(function* () {
											yield* Effect.logError("Alert flow run failed to advance").pipe(
												Effect.annotateLogs({
													runId: run.id,
													error: summarizeCause(cause),
												}),
											)
											// Counted and released, so the next tick retries it without waiting out the lease.
											yield* dbExecute((db) =>
												db.run(
													PG.update(AlertFlowRuns)
														.set({
															failures: Num.increment(run.failures),
															claimedAt: null,
														})
														.where(($) => [
															$.id.eq(run.id),
															$.attempt.eq(run.attempt),
														]),
												),
											).pipe(Effect.ignore)
											return {
												claimed: true,
												acted: false,
												ended: false,
												failed: true,
											}
										}),
								),
								Effect.onInterrupt(() =>
									// Release the claim without counting a failure so an interrupted
									// run is picked up on the next tick instead of waiting out its lease.
									dbExecute((db) =>
										db.run(
											PG.update(AlertFlowRuns)
												.set({ claimedAt: null })
												.where(($) => [$.id.eq(run.id), $.attempt.eq(run.attempt)]),
										),
									).pipe(Effect.ignore),
								),
							)
						}).pipe(
							// One span per run: four advance at once under the tick.
							Effect.withSpan("AlertFlowRunner.runOne", {
								attributes: { "maple.alert_flow.run_id": next.id },
							}),
						),
					{ concurrency: 4 },
				)
				const result: AlertFlowTickResult = {
					claimed: Arr.filter(results, (r) => r.claimed).length,
					acted: Arr.filter(results, (r) => r.acted).length,
					ended: Arr.filter(results, (r) => r.ended).length,
					failed: Arr.filter(results, (r) => r.failed).length,
				}
				yield* Effect.annotateCurrentSpan({
					"maple.alert_flow.claimed": result.claimed,
					"maple.alert_flow.acted": result.acted,
					"maple.alert_flow.failed": result.failed,
				})
				return result
			}).pipe(Effect.withSpan("AlertFlowRunner.runTick"))

			return { runTick } satisfies AlertFlowRunnerApi
		}),
	},
) {
	/** Needs `AlertsService` from the caller, so it shares the tick's instance. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(InvestigationStarter.layer, WarehouseQueryService.layer)),
	)
}

const investigationNone = decodeInvestigationIdSync("00000000-0000-7000-8000-000000000000")
