import { type FlowRunContext } from "@maple/alerting-core/flows"
import type { AlertFlowGatherItem, AlertFlowGraph, AlertFlowNodeOf } from "@maple/domain/alert-flows"
import {
	AlertPersistenceError,
	InvestigationFreeformSubject,
	InvestigationSubjectSnapshot,
	IsoDateTimeString,
	type AlertIncidentId,
	type AlertRuleId,
	type OrgId,
} from "@maple/domain/http"
import { InvestigationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as CH from "@maple/query-engine/ch"
import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	AlertFlowDeferreds,
	AlertFlows,
	AlertFlowVersions,
	AlertIncidents,
	AlertRuleStates,
	Investigations,
	AlertRules,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Number as Num,
	Duration,
	DateTime,
	Effect,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import type { makeDbExecute } from "@maple/backend/platform/db-execute"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import { type AlertFlowWorkflowPayload, type DiagnosisReadResult } from "./alert-flow-workflow"
import { decodeInterruptSignalReason, INTERRUPT_SIGNAL_NAME } from "./pg-workflow-engine"
import type { AlertRuntimeApi } from "./AlertRuntime"
import type { AlertsServiceApi } from "./AlertsService"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import type { InvestigationStarterApi } from "@maple/backend/services/errors/InvestigationStarter"

/** While its incident is open a run looks again this often, for lifecycle events and resolves by hand. */
export const INCIDENT_POLL_MS = Duration.toMillis(Duration.minutes(5))
/** A waiting investigation is checked this often. */
export const INVESTIGATION_POLL_MS = 60_000
/** How far back the deploy gate looks for a release, so one already running is not new. */
const DEPLOY_HISTORY_MS = Duration.toMillis(Duration.days(1))

export const MINUTE = 60_000
export const decodeInvestigationIdSync = Schema.decodeUnknownSync(InvestigationId)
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
export const decodeContext = Schema.decodeUnknownOption(FlowRunContextSchema)

export interface RunFacts {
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

export const signalKey = (ruleId: string, groupKey: string) => `${ruleId}\u0000${groupKey}`

export const buildInvestigationPayload = (
	payload: Pick<AlertFlowWorkflowPayload, "groupKey" | "startedAt">,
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
		incidentStartedAt: decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(payload.startedAt))),
		incidentEndedAt: null,
		signalType: null,
		observedValue: context.trigger.value,
	})
	return { subject, snapshot }
}

/** A read the run goes on without still leaves a warning and a span attribute. */
export const noteReadFailure =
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

export type FlowDbExecute = ReturnType<typeof makeDbExecute<AlertPersistenceError>>

export const makeFlowRunInputs = (dbExecute: FlowDbExecute, warehouse: WarehouseQueryServiceApi) => {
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
						Arr.map(states, (s) => [signalKey(s.ruleId, s.groupKey), s.signalSince] as const),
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

	const deployedWithin = Effect.fn("AlertFlowRunner.deployedWithin")(function* (
		orgId: OrgId,
		serviceName: string | null,
		withinMinutes: number,
		nowMs: number,
	) {
		const rows = yield* warehouse.compiledQuery(
			systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
			CH.compile(
				CH.releasesListQuery(serviceName === null ? { limit: 20 } : { serviceName, limit: 20 }),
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
				startTime: formatWarehouseDateTime(Num.subtract(nowMs, DEPLOY_HISTORY_MS)),
				endTime: formatWarehouseDateTime(nowMs),
			}),
			{ profile: "list", context: "alertFlowGatherDeploys" },
		)
		return Arr.map(rows, (row) => `${row.serviceName} ${Str.slice(0, 8)(row.commitSha)}`)
	})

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

	const readDiagnosis = (
		orgId: OrgId,
		investigationId: InvestigationId,
		node: AlertFlowNodeOf<"investigate">,
	) =>
		dbExecute((db) =>
			db.run(
				PG.from(Investigations)
					.select("status", "reportJson", "confidence", "severity", "diagnosedAt", "updatedAt")
					.where(($) => [$.orgId.eq(orgId), $.id.eq(investigationId)])
					.limit(1),
			),
		).pipe(
			Effect.map((rows): DiagnosisReadResult => {
				const row = rows[0]
				if (row === undefined) return { status: "pending" }
				if (row.status === "failed") return { status: "failed" }
				if (row.status !== "diagnosed" && row.status !== "inconclusive") return { status: "pending" }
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
								: classifyDiagnosis(node.classify.choices, headline, suspectedCause),
						headline,
						suspectedCause,
					},
				}
			}),
		)

	return { loadFacts, deployedWithin, gatherItem, readDiagnosis }
}

export interface FlowAdvanceOptions {
	readonly dbExecute: FlowDbExecute
	readonly runtime: AlertRuntimeApi
	readonly alerts: Pick<AlertsServiceApi, "flowAct" | "flowResolve" | "flowResolveRun" | "flowSilenced">
	readonly starter: InvestigationStarterApi
	readonly inputs: ReturnType<typeof makeFlowRunInputs>
}
