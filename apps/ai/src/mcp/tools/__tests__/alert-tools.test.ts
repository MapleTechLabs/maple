/**
 * The alert tools through the registry: parameter vocabulary (aliases, enums, lists, JSON), the
 * typed output on `structuredContent`, the rendered text, and input errors naming the parameter.
 */
import { describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { DateTime, Context, Effect, Layer, Option, Order, Schema, Array as Arr, String as Str } from "effect"
import {
	AlertChecksListResponse,
	AlertDestinationsListResponse,
	AlertIncidentNotFoundError,
	AlertIncidentResolvedError,
	AlertIncidentsListResponse,
	AlertRuleDocument,
	AlertRuleNotFoundError,
	AlertRulePreviewRequest,
	AlertRulePreviewResponse,
	AlertRulesListResponse,
	AlertRuleUpsertRequest,
	type AnomalySignalType,
	AlertValidationError,
	EscalationChainDocument,
	EscalationChainsListResponse,
	ErrorIncidentDocument,
	ErrorNotificationPolicyDocument,
	OrgId,
	UserId,
} from "@maple/domain/http"
import { encodePublicId, INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import { AlertIncidentId } from "@maple/primitives"
import {
	CreateAlertRuleOutput,
	GetAlertRuleOutput,
	GetIncidentTimelineOutput,
	ListAlertChecksOutput,
	ListAlertDestinationsOutput,
	ListAlertIncidentsOutput,
	ResolveAlertIncidentOutput,
	ListAlertRulesOutput,
	PreviewAlertRuleOutput,
	UpdateAlertRuleOutput,
} from "@maple/domain/mcp-outputs"
import { AlertRulesService } from "@maple/backend/services/alerts/AlertRulesService"
import { AlertsService } from "@maple/backend/services/alerts/AlertsService"
import { AlertDestinationsService } from "@maple/backend/services/alerts/AlertDestinationsService"
import { AlertReadModelsService } from "@maple/backend/services/alerts/AlertReadModelsService"
import { AlertIncidentResolver } from "@maple/backend/services/alerts/AlertIncidentResolver"
import { AlertIncidentPagesService } from "@maple/backend/services/alerts/AlertIncidentPagesService"
import { EscalationChainsService } from "@maple/backend/services/alerts/EscalationChainsService"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
import { ErrorIssueReadModelsService } from "@maple/backend/services/errors/ErrorIssueReadModelsService"
import { ERROR_NOTIFICATION_POLICY_DEFAULTS } from "@maple/db/tables"
import { SlosService } from "@maple/backend/services/slos/SlosService"
import { UptimeMonitorsService } from "@maple/backend/services/uptime/UptimeMonitorsService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import { buildUpdatedRequest } from "../update-alert-rule"
import { clearedRecoveryWarnings, invalidRuleInput } from "../../lib/alert-rules"
import type { McpToolResult } from "../types"

const RULE_ID = "7f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
const DEST_ID = "0e1d2c3b-4a59-4687-9a0b-1c2d3e4f5a6b"
const INCIDENT_ID = "11111111-2222-4333-8444-555555555555"
const RESOLVED_INCIDENT_ID = "33333333-2222-4333-8444-555555555555"
const ERROR_INCIDENT_ID = "44444444-2222-4333-8444-555555555555"
const ERROR_ISSUE_ID = "55555555-2222-4333-8444-555555555555"
const DEFAULT_ANOMALY_ID = "cb1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
const NOW = "2026-09-24T10:00:00.000Z"

const rule = Schema.decodeSync(AlertRuleDocument)({
	id: RULE_ID,
	name: "Checkout errors",
	notes: null,
	notificationTemplate: { title: "{{ rule.name }}", body: null },
	enabled: true,
	severity: "critical",
	serviceNames: ["checkout"],
	excludeServiceNames: [],
	environments: ["production"],
	tags: [],
	groupBy: null,
	signalType: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	windowMinutes: 5,
	minimumSampleCount: 0,
	consecutiveBreachesRequired: 1,
	breachesOutOf: null,
	evaluationIntervalMinutes: null,
	thresholds: [
		{ severity: "critical", value: 0.05, upper: null, recoveryValue: null, destinationIds: [DEST_ID] },
	],
	consecutiveHealthyRequired: 1,
	renotifyIntervalMinutes: 60,
	apdexThresholdMs: null,
	queryBuilderDraft: null,
	rawQuerySql: null,
	rawQueryReducer: null,
	destinationIds: [DEST_ID],
	noDataBehavior: "skip",
	lastEvaluationError: "column Foo not found",
	lastEvaluationErrorKind: null,
	slowedIntervalMinutes: null,
	slowedAt: null,
	lastEvaluatedAt: NOW,
	lastScheduledAt: NOW,
	createdAt: NOW,
	updatedAt: NOW,
	createdBy: "user_tools",
	updatedBy: "user_tools",
})

const CHAIN_ID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b"
const ALL_ID = "8a1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
const RAW_ID = "9b1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
const OTHER_RAW_ID = "ab1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
/** An unscoped rule (every service) and two raw-SQL rules, one naming maple-api in its SQL. */
const extraRules = Arr.map(
	[
		{ ...rule, id: ALL_ID, name: "Latency", serviceNames: [], signalType: "p95_latency" },
		{
			...rule,
			id: RAW_ID,
			name: "Raw api",
			serviceNames: [],
			signalType: "raw_query",
			rawQuerySql: "SELECT count() AS value FROM traces WHERE ServiceName = 'maple-api'",
		},
		{
			...rule,
			id: OTHER_RAW_ID,
			name: "Raw web",
			serviceNames: [],
			signalType: "raw_query",
			rawQuerySql: "SELECT 1",
		},
	],
	(r) => Schema.decodeUnknownSync(AlertRuleDocument)(r),
)

const incident = (overrides: Record<string, unknown>) => ({
	id: INCIDENT_ID,
	ruleId: RULE_ID,
	ruleName: "Checkout errors",
	groupKey: "checkout",
	signalType: "error_rate",
	severity: "critical",
	status: "open",
	comparator: "gt",
	threshold: 0.05,
	thresholdUpper: null,
	peakSeverity: null,
	firstTriggeredAt: NOW,
	lastTriggeredAt: NOW,
	resolvedAt: null,
	lastObservedValue: 0.12,
	lastSampleCount: 100,
	dedupeKey: "k",
	lastDeliveredEventType: null,
	lastNotifiedAt: null,
	holdReason: null,
	heldSince: null,
	acknowledgedAt: null,
	acknowledgedByUserId: null,
	acknowledgedByName: null,
	acknowledgedVia: null,
	firstAcknowledgedAt: null,
	errorIssueId: null,
	silenceId: null,
	silencedAt: null,
	...overrides,
})

interface Seen {
	created?: AlertRuleUpsertRequest
	updated?: AlertRuleUpsertRequest
	previewed?: AlertRulePreviewRequest
	incidentOptions?: unknown
	/** The actor `resolve_alert_incident` resolved as. */
	resolvedBy?: unknown
	checkOptions?: unknown
	extraIncidents?: ReadonlyArray<Record<string, unknown>>
	updatedIds?: Array<string>
	/** Replaces the saved rules `listRules` returns. */
	rules?: ReadonlyArray<AlertRuleDocument>
	/** The timing a raw-SQL preview reports. */
	queryTiming?: Record<string, unknown>
	/** The calling key's scopes; unset is a full-access caller. */
	scopes?: ReadonlyArray<string>
	/** The caller's permissions; unset holds every one. */
	permissions?: Policy.Grants
	/** Filled with the scope family of each monitor or SLO listing a tool reads. */
	routingReads?: Array<string>
	/** A raw-SQL preview whose range was too heavy to chart: no series. */
	seriesFailure?: "query_too_slow" | "query_too_much_memory"
}

const errorIncident = Schema.decodeSync(ErrorIncidentDocument)({
	id: ERROR_INCIDENT_ID,
	issueId: ERROR_ISSUE_ID,
	status: "open",
	reason: "regression",
	firstTriggeredAt: NOW,
	lastTriggeredAt: NOW,
	resolvedAt: null,
	occurrenceCount: 3,
})

/** The org's built-in anomaly rule as production creates it: unscoped, unrouted, warning and critical tiers. */
const defaultAnomalyRule = Schema.decodeSync(AlertRuleDocument)({
	...rule,
	id: DEFAULT_ANOMALY_ID,
	name: "Anomalies",
	signalType: "anomaly",
	comparator: "gte",
	threshold: 2,
	serviceNames: [],
	environments: [],
	anomalySignals: [],
	destinationIds: [],
	thresholds: [
		{ severity: "warning", value: 1, upper: null, recoveryValue: null, destinationIds: [] },
		{ severity: "critical", value: 2, upper: null, recoveryValue: null, destinationIds: [] },
	],
})

const layer = (seen: Seen) =>
	Layer.mergeAll(
		Layer.mock(ErrorIssueReadModelsService)({
			findIncident: (_org, id) =>
				Effect.succeed(id === ERROR_INCIDENT_ID ? Option.some(errorIncident) : Option.none()),
		}),
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_tools"),
			userId: Schema.decodeSync(UserId)("user_tools"),
			roles: [],
			// The services are mocked; what a role may change is the registry's, tested on its own.
			permissions: seen.permissions ?? Policy.allPermissions,
			authMode: "self_hosted",
			...(seen.scopes === undefined ? undefined : { scopes: seen.scopes }),
		} as never),
		Layer.succeed(AlertRulesService, {
			listRules: () =>
				Effect.succeed(new AlertRulesListResponse({ rules: seen.rules ?? [rule, ...extraRules] })),
			createRule: (_org: unknown, _user: unknown, _roles: unknown, request: AlertRuleUpsertRequest) => {
				seen.created = request
				// Echo the fields the write warnings read, so a raw-SQL create reads back as one.
				return Effect.succeed(
					Schema.decodeSync(AlertRuleDocument)({
						...rule,
						signalType: request.signalType,
						...(request.signalType === "anomaly"
							? {
									comparator: "gte",
									threshold: 2,
									evaluationIntervalMinutes: 1,
									anomalySignals: request.anomalySignals ?? [],
								}
							: undefined),
						rawQuerySql: request.rawQuerySql ?? null,
						minimumSampleCount: request.minimumSampleCount ?? 0,
						// Echoed so a write's text can show the breach window and tags it saved.
						tags: request.tags ?? [],
						consecutiveBreachesRequired: request.consecutiveBreachesRequired ?? 1,
						breachesOutOf: request.breachesOutOf ?? null,
					}),
				)
			},
			deleteRule: (_org: unknown, _roles: unknown, id: string) =>
				id === RULE_ID
					? Effect.succeed({ id })
					: Effect.fail(
							new AlertRuleNotFoundError({
								message: "Alert rule not found",
								ruleId: id as never,
							}),
						),
		} as never),
		Layer.succeed(AlertsService, {
			previewRule: (_o: unknown, _r: unknown, request: AlertRulePreviewRequest) => {
				seen.previewed = request
				const point = (bucket: string) => ({
					bucket,
					value: null,
					sampleCount: 0,
					status: "skipped",
					skipReason: "no_data",
				})
				return Effect.succeed(
					Schema.decodeUnknownSync(AlertRulePreviewResponse)({
						bucketSeconds: 300,
						windowMinutes: 5,
						threshold: 0.05,
						thresholdUpper: null,
						thresholds: [
							{
								severity: "warning",
								value: 0.05,
								upper: null,
								recoveryValue: null,
								destinationIds: [],
							},
						],
						comparator: "gt",
						truncatedToStart: null,
						series:
							seen.seriesFailure === undefined
								? [
										{
											groupKey: "__total__",
											points: [
												point("2026-09-24T09:50:00.000Z"),
												point("2026-09-24T09:55:00.000Z"),
											],
										},
									]
								: [],
						wouldFire: [],
						...(seen.seriesFailure === undefined
							? undefined
							: { seriesFailure: seen.seriesFailure }),
						...(seen.queryTiming === undefined ? undefined : { queryTiming: seen.queryTiming }),
					}),
				)
			},
			updateRule: (
				_o: unknown,
				_u: unknown,
				_r: unknown,
				id: string,
				request: AlertRuleUpsertRequest,
			) => {
				seen.updated = request
				seen.updatedIds = [...(seen.updatedIds ?? []), id]
				return Effect.succeed(
					id === RULE_ID
						? Schema.decodeSync(AlertRuleDocument)({
								...rule,
								// Echoed so the tiers read back are the ones the update sent.
								thresholds: request.thresholds ?? rule.thresholds,
							})
						: Schema.decodeSync(AlertRuleDocument)({
								...rule,
								id,
								name: "Latency",
								destinationIds: Arr.flatMap(
									request.thresholds ?? [],
									(tier) => tier.destinationIds,
								),
							}),
				)
			},
		} as never),
		Layer.succeed(AlertIncidentResolver, {
			resolve: (_org, incidentId, actor) => {
				seen.resolvedBy = actor
				if (incidentId === RESOLVED_INCIDENT_ID)
					return Effect.fail(
						new AlertIncidentResolvedError({
							message: "This incident is already resolved.",
							incidentId,
						}),
					)
				if (incidentId !== INCIDENT_ID)
					return Effect.fail(
						new AlertIncidentNotFoundError({
							message: "Alert incident not found",
							incidentId,
						}),
					)
				const resolved = Schema.decodeUnknownSync(AlertIncidentsListResponse)({
					incidents: [incident({ status: "resolved", resolvedAt: NOW })],
				}).incidents
				return Effect.fromNullishOr(resolved[0]).pipe(Effect.orDie)
			},
		}),
		Layer.succeed(AlertDestinationsService, {
			listDestinations: () =>
				Effect.succeed(
					Schema.decodeSync(AlertDestinationsListResponse)({
						destinations: [
							{
								id: DEST_ID,
								name: "On-call",
								type: "pagerduty",
								enabled: true,
								summary: "PagerDuty service",
								channelLabel: null,
								memberUserIds: null,
								lastTestedAt: null,
								lastTestError: null,
								createdAt: NOW,
								updatedAt: NOW,
							},
						],
					}),
				),
		} as never),
		Layer.mock(AlertIncidentPagesService)({
			listPages: (_org, incidentIds) =>
				Effect.succeed(
					Arr.flatMap(incidentIds, (incidentId) =>
						incidentId === INCIDENT_ID
							? Arr.map(
									[
										["email", "sent", null],
										["slack", "failed", "The chat platform refused the direct message"],
										["email", "queued", "The email could not be sent"],
										[
											"email",
											"skipped",
											"Stopped retrying: the incident was acknowledged",
										],
									] as const,
									([channel, status, errorMessage], index) => ({
										id: `page-${index}`,
										incidentId,
										createdAt: Date.parse(NOW),
										page: {
											userId: Schema.decodeSync(UserId)("user_ben"),
											name: "Ben Brook",
											channel,
											status,
											errorMessage,
										},
									}),
								)
							: [],
					),
				),
		}),
		Layer.mock(EscalationChainsService)({
			list: () =>
				Effect.succeed(
					new EscalationChainsListResponse({
						chains: [
							Schema.decodeSync(EscalationChainDocument)({
								id: CHAIN_ID,
								name: "Checkout on-call",
								description: null,
								steps: [
									{
										targets: [{ type: "destination", destinationId: DEST_ID }],
										waitMinutes: 10,
									},
								],
								repeatCount: 0,
								ruleIds: [RULE_ID],
								createdAt: NOW,
								updatedAt: NOW,
							}),
						],
					}),
				),
		}),
		// What else may route to a destination: error notifications do here, no monitor or SLO does.
		Layer.mock(ErrorPolicyService)({
			defaultNotificationPolicy: (orgId, timestamp) => ({
				orgId,
				...ERROR_NOTIFICATION_POLICY_DEFAULTS,
				updatedAt: timestamp,
				updatedBy: "system",
			}),
			parseNotificationDestinationIds: () => [],
			parseNotificationEnvironmentRoutes: () => [],
			getNotificationPolicy: () =>
				Effect.succeed(
					Schema.decodeSync(ErrorNotificationPolicyDocument)({
						enabled: true,
						destinationIds: [DEST_ID],
						environmentRoutes: [],
						notifyOnFirstSeen: true,
						notifyOnRegression: true,
						notifyOnResolve: false,
						notifyOnTransitionInReview: false,
						notifyOnTransitionDone: false,
						notifyOnClaim: false,
						minOccurrenceCount: 1,
						severity: "warning",
						updatedAt: NOW,
						updatedBy: "user_tools",
					}),
				),
		}),
		Layer.mock(UptimeMonitorsService)({
			list: () => Effect.sync(() => seen.routingReads?.push("uptime_monitors")).pipe(Effect.as([])),
		}),
		Layer.mock(SlosService)({
			list: () => Effect.sync(() => seen.routingReads?.push("slos")).pipe(Effect.as([])),
		}),
		Layer.succeed(AlertReadModelsService, {
			getIncident: (_org: unknown, incidentId: string) => {
				seen.incidentOptions ??= { incidentId }
				const found = Schema.decodeUnknownSync(AlertIncidentsListResponse)({
					incidents: Arr.filter([incident({})], (i) => i.id === incidentId),
				}).incidents[0]
				return found === undefined
					? Effect.fail(
							new AlertIncidentNotFoundError({
								message: `No such alert incident: '${incidentId}'`,
								incidentId: Schema.decodeSync(AlertIncidentId)(incidentId),
							}),
						)
					: Effect.succeed(found)
			},
			listIncidents: (_org: unknown, options: { readonly status?: string }) => {
				seen.incidentOptions ??= options
				const all = [
					incident({}),
					incident({ id: "22222222-2222-4333-8444-555555555555", severity: "warning" }),
					...(seen.extraIncidents ?? []),
				]
				return Effect.succeed(
					Schema.decodeUnknownSync(AlertIncidentsListResponse)({
						incidents: Arr.filter(
							all,
							(i) => options.status === undefined || i.status === options.status,
						),
					}),
				)
			},
			listRuleChecks: (_org: unknown, _rule: unknown, options: unknown) => {
				seen.checkOptions = options
				return Effect.succeed(
					Schema.decodeSync(AlertChecksListResponse)({
						checks: [
							{
								timestamp: NOW,
								groupKey: "checkout",
								status: "error",
								signalType: "error_rate",
								comparator: "gt",
								threshold: 0.05,
								thresholdUpper: null,
								observedValue: null,
								sampleCount: 0,
								windowMinutes: 5,
								windowStart: NOW,
								windowEnd: NOW,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								incidentId: null,
								incidentTransition: "none",
								level: null,
								evaluationDurationMs: 12,
								errorMessage: "column Foo not found",
								errorCategory: "validation",
								skipReason: null,
							},
							{
								timestamp: NOW,
								groupKey: "checkout",
								status: "skipped",
								skipReason: "no_data",
								signalType: "error_rate",
								comparator: "gt",
								threshold: 0.05,
								thresholdUpper: null,
								observedValue: null,
								sampleCount: 0,
								windowMinutes: 5,
								windowStart: NOW,
								windowEnd: NOW,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								incidentId: null,
								incidentTransition: "none",
								level: null,
								evaluationDurationMs: 9,
								errorMessage: null,
								errorCategory: null,
							},
						],
					}),
				)
			},
		} as never),
	)

// The registry's requirement union names every tool's services; the alert tools reach only
// the alert services `layer` provides, so the rest are left absent (a defect if ever reached).
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const run = (name: string, params: unknown, seen: Seen = {}) =>
	Effect.runPromise(
		executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(
			Effect.provide(layer(seen)),
			Effect.result,
			withoutUnreachedServices,
		),
	)

const invalidParameter = (failure: { readonly _tag: string }) =>
	"parameter" in failure ? failure.parameter : undefined

const ok = async (name: string, params: unknown, seen: Seen = {}) => {
	const result = await run(name, params, seen)
	if (result._tag !== "Success") throw new Error(`${name} failed: ${JSON.stringify(result.failure)}`)
	return result.success
}

const text = (result: McpToolResult) => result.content[0]?.text ?? ""

describe("alert tools", () => {
	it("list_alert_rules accepts service_names as a CSV alias and echoes the filter", async () => {
		const result = await ok("list_alert_rules", {
			service_names: "checkout, billing",
			severity: "critical",
		})
		const output = Schema.decodeUnknownSync(ListAlertRulesOutput)(result.structuredContent)
		// The unscoped rule covers checkout too; raw-SQL rules not naming it do not.
		expect(Arr.map(output.rules, (r) => r.id)).toEqual([RULE_ID, ALL_ID])
		expect(output.services).toEqual(["checkout", "billing"])
		expect(text(result)).toContain("Services: checkout, billing")
		expect(text(result)).toContain(RULE_ID)
		expect(text(result)).toContain(`\`get_alert_rule rule_id="${RULE_ID}"\``)
		expect(text(result)).not.toContain("__maple_ui")
	})

	it("list_alert_rules rejects an unknown severity against the parameter", async () => {
		const result = await run("list_alert_rules", { severity: "sev1" })
		expect(result._tag === "Failure" ? result.failure.message : "").toContain(
			'`severity`: Expected "warning" | "critical"',
		)
	})

	it("list_alert_destinations renders destinations with their IDs", async () => {
		const result = await ok("list_alert_destinations", { type: "pagerduty" })
		const output = Schema.decodeUnknownSync(ListAlertDestinationsOutput)(result.structuredContent)
		expect(output.destinations[0]?.id).toBe(DEST_ID)
		expect(text(result)).toContain("On-call")
		// Everything that routes to it, so whether it can be deleted needs no further lookup.
		expect(output.destinations[0]?.usedBy).toEqual([
			'rule "Checkout errors"',
			'rule "Latency"',
			'rule "Raw api"',
			'rule "Raw web"',
			'escalation chain "Checkout on-call"',
			"error notifications",
		])
	})

	it("list_alert_destinations reads monitor and SLO routing only for a key that may read them", async () => {
		const baseline = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`)
		const narrow: Seen = { scopes: baseline, routingReads: [] }
		const withheld = await ok("list_alert_destinations", {}, narrow)
		expect(narrow.routingReads).toEqual([])
		expect(
			Schema.decodeUnknownSync(ListAlertDestinationsOutput)(withheld.structuredContent).usageNotChecked,
		).toEqual(["uptime monitors", "SLOs"])
		expect(text(withheld)).toContain('"Used by" leaves out uptime monitors and SLOs')

		const wide: Seen = { scopes: [...baseline, "uptime_monitors:read", "slos:read"], routingReads: [] }
		const complete = await ok("list_alert_destinations", {}, wide)
		expect(Arr.sort(wide.routingReads ?? [], Order.String)).toEqual(["slos", "uptime_monitors"])
		expect(text(complete)).not.toContain("leaves out")
	})

	it("get_alert_rule renders the full config, and a missing id is invalid input on rule_id", async () => {
		const result = await ok("get_alert_rule", { rule_id: RULE_ID })
		const output = Schema.decodeUnknownSync(GetAlertRuleOutput)(result.structuredContent)
		expect(output.rule.notificationTitle).toBe("{{ rule.name }}")
		expect(text(result)).toContain("Condition: > 0.05")
		expect(text(result)).toContain("Last evaluation error: column Foo not found")

		const missing = await run("get_alert_rule", { rule_id: "nope" })
		expect(missing._tag).toBe("Failure")
		if (missing._tag === "Failure") {
			expect(missing.failure._tag).toBe("@maple/mcp/errors/McpInvalidInputError")
			expect(invalidParameter(missing.failure)).toBe("rule_id")
		}
	})

	it("list_alert_incidents pushes status down, filters severity, and counts", async () => {
		const seen: Seen = {}
		const result = await ok(
			"list_alert_incidents",
			{ status: "open", severity: "critical", limit: "10" },
			seen,
		)
		expect(seen.incidentOptions).toMatchObject({ status: "open" })
		const output = Schema.decodeUnknownSync(ListAlertIncidentsOutput)(result.structuredContent)
		expect(output.incidents).toHaveLength(1)
		expect(output.openCount).toBe(1)
		expect(text(result)).toContain("Total: 1 (1 open, 0 resolved)")
		expect(text(result)).toContain('`get_incident_timeline group_key="checkout"`')
	})

	it("both incident tools point at list_uptime_monitors only when an uptime incident is listed", async () => {
		const uptime = incident({
			id: "33333333-3333-4333-8444-555555555555",
			signalType: "uptime",
			groupKey: "__total__",
		})
		const hint = "`list_uptime_monitors`"
		// A fresh Seen per call: the stub records into it.
		expect(text(await ok("list_alert_incidents", {}, { extraIncidents: [uptime] }))).toContain(hint)
		expect(text(await ok("get_incident_timeline", {}, { extraIncidents: [uptime] }))).toContain(hint)
		expect(text(await ok("list_alert_incidents", {}))).not.toContain(hint)
		expect(text(await ok("get_incident_timeline", {}))).not.toContain(hint)
	})

	it("both incident tools send burn-rate incidents to their SLO, not to list_alert_rules", async () => {
		const burn = incident({
			id: "44444444-3333-4333-8444-555555555555",
			signalType: "slo_burn_rate",
			ruleName: "SLO burn: Checkout availability",
			groupKey: "__total__",
			status: "resolved",
			resolvedAt: NOW,
		})
		// Keyed by the rule id, which survives a rename of the SLO where the stored name does not.
		const inspect = `\`inspect_slo slo="${burn.ruleId}"\``
		for (const tool of ["list_alert_incidents", "get_incident_timeline"]) {
			const onlySlo = text(await ok(tool, { status: "resolved" }, { extraIncidents: [burn] }))
			expect(onlySlo, tool).toContain(inspect)
			expect(onlySlo, tool).not.toContain("`list_alert_rules`")
			expect(text(await ok(tool, {})), tool).not.toContain("inspect_slo")
		}
	})

	it("get_incident_timeline filters by rule and rejects a malformed rule_id", async () => {
		const seen: Seen = {}
		const result = await ok("get_incident_timeline", { rule_id: RULE_ID, limit: 1 }, seen)
		expect(seen.incidentOptions).toMatchObject({ ruleId: RULE_ID, limit: 2 })
		expect(text(result)).toContain(`Incident ID: ${INCIDENT_ID}`)
		expect(text(result)).toContain(
			"Paged: Ben Brook by email, Ben Brook by Slack DM (failed: The chat platform refused the direct message), Ben Brook by email (retrying: The email could not be sent), Ben Brook by email (Stopped retrying: the incident was acknowledged)",
		)
		expect(text(result)).not.toContain("@")
		expect(text(result)).toContain("Showing 1 incidents.")

		const bad = await run("get_incident_timeline", { rule_id: "not-a-uuid" })
		expect(bad._tag === "Failure" && invalidParameter(bad.failure)).toBe("rule_id")
	})

	it("get_incident_timeline reads one incident by incident_id and ignores the list filters", async () => {
		const seen: Seen = {}
		const result = await ok(
			"get_incident_timeline",
			{ incident_id: INCIDENT_ID, severity: "warning", rule_id: RULE_ID },
			seen,
		)
		expect(seen.incidentOptions).toEqual({ incidentId: INCIDENT_ID })
		const output = Schema.decodeUnknownSync(GetIncidentTimelineOutput)(result.structuredContent)
		expect(Arr.map(output.incidents, (i) => i.id)).toEqual([INCIDENT_ID])
		expect(output.incidentId).toBe(INCIDENT_ID)
		expect(output.severity).toBeUndefined()
		expect(text(result)).toContain(`Incident: ${INCIDENT_ID}`)

		const missing = await run("get_incident_timeline", {
			incident_id: "99999999-9999-4999-8999-999999999999",
		})
		expect(missing._tag === "Failure" && invalidParameter(missing.failure)).toBe("incident_id")
		const malformed = await run("get_incident_timeline", { incident_id: "nope" })
		expect(malformed._tag === "Failure" && invalidParameter(malformed.failure)).toBe("incident_id")
	})

	it("list_alert_checks takes since/until as the window and a bad rule_id as invalid input", async () => {
		const seen: Seen = {}
		const result = await ok(
			"list_alert_checks",
			{ rule_id: RULE_ID, since: "2026-09-24 00:00:00", until: "2026-09-24 12:00:00", status: "error" },
			seen,
		)
		expect(seen.checkOptions).toMatchObject({
			since: "2026-09-24 00:00:00",
			until: "2026-09-24 12:00:00",
			status: "error",
			limit: 100,
		})
		const output = Schema.decodeUnknownSync(ListAlertChecksOutput)(result.structuredContent)
		expect(output.errored).toBe(1)
		expect(output.noData).toBe(1)
		expect(output.checks[1]?.skipReason).toBe("no_data")
		expect(text(result)).toContain("1 skipped [1 no data]")
		expect(text(result)).toContain("| no data |")
		expect(output.timeRange).toEqual({ start: "2026-09-24 00:00:00", end: "2026-09-24 12:00:00" })
		expect(text(result)).toContain("Time range: 2026-09-24 00:00:00 to 2026-09-24 12:00:00")
		expect(text(result)).toContain(`\`get_alert_rule rule_id="${RULE_ID}"\``)

		const bad = await run("list_alert_checks", { rule_id: "nope" })
		expect(bad._tag === "Failure" && bad.failure._tag).toBe("@maple/mcp/errors/McpInvalidInputError")
		expect(bad._tag === "Failure" && invalidParameter(bad.failure)).toBe("rule_id")
	})

	it("create_alert_rule builds the request from a template and list params", async () => {
		const seen: Seen = {}
		await ok(
			"create_alert_rule",
			{
				name: "Errors",
				template: "high_error_rate",
				destination_ids: DEST_ID,
				environments: ["production"],
				alert_on_no_data: true,
			},
			seen,
		)
		expect(seen.created).toMatchObject({
			signalType: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			severity: "warning",
			destinationIds: [DEST_ID],
			environments: ["production"],
			groupBy: ["service.name"],
			alertOnNoData: true,
		})

		// An explicit service scope displaces the template's grouping.
		await ok(
			"create_alert_rule",
			{
				name: "Errors",
				template: "high_error_rate",
				destination_ids: [DEST_ID],
				service_names: "checkout",
			},
			seen,
		)
		expect(seen.created?.serviceNames).toEqual(["checkout"])
		expect(seen.created?.groupBy).toBeUndefined()
	})

	it("create_alert_rule takes an anomaly rule without comparator or threshold", async () => {
		const seen: Seen = {}
		const result = await ok(
			"create_alert_rule",
			{
				name: "Checkout anomalies",
				signal_type: "anomaly",
				severity: "critical",
				destination_ids: [DEST_ID],
				services: ["checkout"],
				anomaly_signals: ["error_rate", "latency_p95"],
			},
			seen,
		)
		expect(seen.created).toMatchObject({
			signalType: "anomaly",
			severity: "critical",
			serviceNames: ["checkout"],
			anomalySignals: ["error_rate", "latency_p95"],
		})
		// No query window exists, so the model is told why instead of "returned no series".
		expect(text(result)).toContain("there is no query window to preview")
		expect(text(result)).not.toContain("returned no series")
		// Its comparison and window are pinned, so the text names the scope instead.
		expect(text(result)).toContain("Scope: checkout, production, error rate and p95 latency")
		expect(text(result)).toContain("Checked: every 1m")
		expect(text(result)).not.toContain(">=")
		expect(text(result)).not.toContain("Window")
	})

	it("get_alert_rule shows an anomaly rule's scope, not its pinned comparison or window", async () => {
		const anomalyRule = (anomalySignals: ReadonlyArray<AnomalySignalType>, scoped: boolean) =>
			Schema.decodeSync(AlertRuleDocument)({
				...rule,
				serviceNames: scoped ? ["checkout"] : [],
				environments: scoped ? ["production"] : [],
				signalType: "anomaly",
				comparator: "gte",
				threshold: 2,
				evaluationIntervalMinutes: 1,
				anomalySignals,
			})
		const scoped = text(
			await ok("get_alert_rule", { rule_id: RULE_ID }, { rules: [anomalyRule(["error_rate"], true)] }),
		)
		expect(scoped).toContain("Scope: checkout, production, error rate")
		expect(scoped).toContain("Checked: every 1m")
		expect(scoped).not.toContain(">=")
		expect(scoped).not.toContain("Window")
		const fallback = text(
			await ok("get_alert_rule", { rule_id: RULE_ID }, { rules: [anomalyRule([], false)] }),
		)
		expect(fallback).toContain("Scope: every anomaly")
	})

	it("update_alert_rule replaces an anomaly rule's signals only when asked", () => {
		const anomalyRule = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			signalType: "anomaly",
			comparator: "gte",
			anomalySignals: ["error_rate"],
		})
		const signalsAfter = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(buildUpdatedRequest(anomalyRule, params)).anomalySignals
		expect(signalsAfter({ name: "Renamed" })).toEqual(["error_rate"])
		expect(signalsAfter({ anomaly_signals: ["throughput"] })).toEqual(["throughput"])
		expect(signalsAfter({ anomaly_signals: [] })).toEqual([])
	})

	it("create_alert_rule decodes query_builder_draft JSON and names missing inputs", async () => {
		const seen: Seen = {}
		await ok(
			"create_alert_rule",
			{
				name: "Draft",
				destination_ids: "",
				signal_type: "builder_query",
				comparator: "gt",
				threshold: 1,
				query_builder_draft:
					'{"id":"a","name":"A","dataSource":"traces","aggregation":"error_rate","whereClause":"","groupBy":["none"]}',
			},
			seen,
		)
		expect(seen.created?.queryBuilderDraft).toMatchObject({
			dataSource: "traces",
			aggregation: "error_rate",
		})

		const missing = await run("create_alert_rule", {
			name: "X",
			destination_ids: [],
			signal_type: "apdex",
			comparator: "lt",
			threshold: 0.8,
		})
		expect(missing._tag === "Failure" && invalidParameter(missing.failure)).toBe("apdex_threshold_ms")

		const noDestinations = await run("create_alert_rule", { name: "X", template: "slow_p95" })
		// Required in the published schema, so its absence is a decode failure naming it.
		expect(noDestinations._tag === "Failure" && noDestinations.failure.message).toContain(
			"Missing required `destination_ids`",
		)
	})

	it("create_alert_rule warns when a raw_query minimum sample count would count rows", async () => {
		const base = {
			name: "Raw",
			destination_ids: [],
			signal_type: "raw_query",
			comparator: "gt",
			threshold: 0.05,
			minimum_sample_count: 50,
		}
		const sql = "SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"
		const warned = await ok("create_alert_rule", { ...base, raw_query_sql: sql })
		const output = Schema.decodeUnknownSync(CreateAlertRuleOutput)(warned.structuredContent)
		expect(output.warnings?.[0]).toContain("counts returned rows")
		expect(text(warned)).toContain("`samples` column")

		const quiet = await ok("create_alert_rule", {
			...base,
			raw_query_sql: Str.replace("AS value", "AS value, count() AS samples")(sql),
		})
		expect(
			Schema.decodeUnknownSync(CreateAlertRuleOutput)(quiet.structuredContent).warnings,
		).toBeUndefined()
	})

	it("preview_alert_rule replays a draft and flags a window range with no data", async () => {
		const seen: Seen = {}
		const result = await ok(
			"preview_alert_rule",
			{
				signal_type: "raw_query",
				comparator: "gt",
				threshold: 0.05,
				raw_query_sql:
					"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
				start_time: "2026-09-24 09:00:00",
				end_time: "2026-09-24 10:00:00",
			},
			seen,
		)
		expect(seen.previewed?.rule).toMatchObject({
			name: "Preview",
			destinationIds: [],
			signalType: "raw_query",
		})
		expect(seen.previewed?.startTime).toBe("2026-09-24T09:00:00Z")
		const output = Schema.decodeUnknownSync(PreviewAlertRuleOutput)(result.structuredContent)
		expect(output.groups[0]).toMatchObject({ windows: 2, noData: 2, breached: 0 })
		expect(output.points[0]?.skipReason).toBe("no_data")
		expect(output.warnings[0]).toContain("Every window had no data")
		expect(text(result)).toContain("| no data |")
	})

	it("preview_alert_rule overlays overrides on a saved rule", async () => {
		const seen: Seen = {}
		await ok("preview_alert_rule", { rule_id: RULE_ID, threshold: 0.2 }, seen)
		expect(seen.previewed?.rule).toMatchObject({
			name: "Checkout errors",
			thresholds: [{ value: 0.2 }],
			signalType: "error_rate",
		})

		const missing = await run("preview_alert_rule", { rule_id: "8f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f" })
		expect(missing._tag === "Failure" && invalidParameter(missing.failure)).toBe("rule_id")
	})

	it("update_alert_rule overlays only the given fields", async () => {
		const seen: Seen = {}
		await ok(
			"update_alert_rule",
			{ rule_id: RULE_ID, threshold: 0.1, group_by: "service.name,attr.http.route" },
			seen,
		)
		expect(seen.updated).toMatchObject({
			thresholds: [{ severity: "critical", value: 0.1 }],
			name: "Checkout errors",
			serviceNames: ["checkout"],
			groupBy: ["service.name", "attr.http.route"],
			// Carried over from the saved rule, which skips empty windows.
			alertOnNoData: false,
		})
	})

	it("update_alert_rule drops fields the new signal type or comparator does not use", async () => {
		const seen: Seen = {}
		await ok(
			"update_alert_rule",
			{ rule_id: RAW_ID, signal_type: "error_rate", services: "checkout" },
			seen,
		)
		expect(seen.updated).toMatchObject({
			signalType: "error_rate",
			rawQuerySql: null,
			rawQueryReducer: null,
		})

		const range = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			comparator: "between",
			thresholdUpper: 10,
			thresholds: [
				{ severity: "critical", value: 0.05, upper: 10, recoveryValue: null, destinationIds: [] },
			],
		})
		const upperAfter = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(buildUpdatedRequest(range, params)).thresholds[0].upper
		expect(upperAfter({ comparator: "gt" })).toBeNull()
		expect(upperAfter({ threshold: 2 })).toBe(10)
	})

	it("update_alert_rule drops a recovery value the new threshold invalidates", () => {
		const recovering = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			comparator: "gt",
			thresholds: [
				{
					severity: "critical",
					value: 100,
					upper: null,
					recoveryValue: 80,
					destinationIds: [DEST_ID],
				},
			],
		})
		const recoveryAfter = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(buildUpdatedRequest(recovering, params)).thresholds[0].recoveryValue
		expect(recoveryAfter({ threshold: 120 })).toBe(80)
		expect(recoveryAfter({ threshold: 70 })).toBeNull()
		expect(recoveryAfter({ comparator: "lt" })).toBeNull()
	})

	it("update_alert_rule keeps a picked interval until the window gets shorter than it", () => {
		const hourly = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			windowMinutes: 60,
			evaluationIntervalMinutes: 30,
		})
		const intervalAfter = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(buildUpdatedRequest(hourly, params)).evaluationIntervalMinutes
		expect(intervalAfter({ threshold: 2 })).toBe(30)
		expect(intervalAfter({ window_minutes: 30 })).toBe(30)
		expect(intervalAfter({ window_minutes: 15 })).toBeNull()
	})

	it("update_alert_rule keeps a two-tier rule's tiers and refuses to merge them", () => {
		const tiered = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			breachesOutOf: 5,
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recoveryValue: 0.01,
					destinationIds: ["00000000-0000-4000-8000-00000000d001"],
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recoveryValue: null,
					destinationIds: ["00000000-0000-4000-8000-00000000d002"],
				},
			],
		})
		const renamed = Effect.runSync(buildUpdatedRequest(tiered, { name: "Renamed" }))
		expect(renamed.thresholds).toEqual(tiered.thresholds)
		expect(renamed.breachesOutOf).toBe(5)

		const added = Effect.runSync(
			buildUpdatedRequest(tiered, {
				add_destination_ids: ["00000000-0000-4000-8000-00000000d003"],
				remove_destination_ids: ["00000000-0000-4000-8000-00000000d002"],
			}),
		)
		expect(Arr.map(added.thresholds, (tier) => tier.destinationIds)).toEqual([
			["00000000-0000-4000-8000-00000000d001", "00000000-0000-4000-8000-00000000d003"],
			[],
		])

		const collapsing = Effect.runSync(Effect.flip(buildUpdatedRequest(tiered, { threshold: 0.1 })))
		expect(collapsing.parameter).toBe("threshold")

		// A number cannot name its tier; "none" names none and clears both.
		const ambiguous = Effect.runSync(Effect.flip(buildUpdatedRequest(tiered, { recovery_value: 0.005 })))
		expect(ambiguous.parameter).toBe("recovery_value")
		const cleared = Effect.runSync(buildUpdatedRequest(tiered, { recovery_value: null }))
		expect(Arr.map(cleared.thresholds, (tier) => tier.recoveryValue)).toEqual([null, null])
		expect(Arr.map(cleared.thresholds, (tier) => tier.value)).toEqual([0.02, 0.05])
	})

	it("names each invalid-rule detail once, though the domain message already carries them", () => {
		const details = ["threshold must be a finite number", "at least one destination must be selected"]
		const message = invalidRuleInput(
			new AlertValidationError({ message: `Invalid alert rule: ${Arr.join(details, "; ")}`, details }),
		).message
		for (const detail of details) {
			expect(Str.split(detail)(message)).toHaveLength(2)
		}
	})

	it("keeps an invalid-rule message that names a failure its details only qualify", () => {
		const message = invalidRuleInput(
			new AlertValidationError({
				message: "Unsupported traces metric: p95",
				details: ["Traces filter http.status_code supports only =; ignoring !="],
			}),
		).message
		expect(message).toContain("Unsupported traces metric: p95")
		expect(message).toContain("ignoring !=")
	})

	it("delete_alert_rule requires confirm and maps not-found to rule_id", async () => {
		const unconfirmed = await run("delete_alert_rule", { rule_id: RULE_ID, confirm: false })
		expect(unconfirmed._tag === "Failure" && invalidParameter(unconfirmed.failure)).toBe("confirm")

		const deleted = await ok("delete_alert_rule", { rule_id: RULE_ID, confirm: "true" })
		expect(text(deleted)).toContain(`ID: ${RULE_ID}`)

		const missing = await run("delete_alert_rule", { rule_id: INCIDENT_ID, confirm: true })
		expect(missing._tag === "Failure" && invalidParameter(missing.failure)).toBe("rule_id")
	})
	it("list_alert_rules by service includes unscoped rules and raw_query rules naming it", async () => {
		const result = await ok("list_alert_rules", { service_names: "maple-api" })
		const output = Schema.decodeUnknownSync(ListAlertRulesOutput)(result.structuredContent)
		expect(Arr.map(output.rules, (r) => r.id)).toEqual([ALL_ID, RAW_ID])
		expect(text(result)).toContain("Services: all")
		expect(text(result)).toContain("| all |")
		expect(text(result)).toContain("(raw SQL)")
	})

	it("list_alert_rules names the valid signal types when given an unknown one", async () => {
		const result = await run("list_alert_rules", { signal_type: "query" })
		expect(result._tag === "Failure" && JSON.stringify(result.failure)).toContain("raw_query")
	})

	it("list_alert_incidents status=open counts incidents resolved in the last day", async () => {
		const seen: Seen = {
			extraIncidents: [
				incident({
					id: "33333333-2222-4333-8444-555555555555",
					status: "resolved",
					resolvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
				}),
				incident({
					id: "44444444-2222-4333-8444-555555555555",
					status: "resolved",
					resolvedAt: "2020-01-01T00:00:00.000Z",
				}),
			],
		}
		const result = await ok("list_alert_incidents", { status: "open", group_key: "nope" }, seen)
		const output = Schema.decodeUnknownSync(ListAlertIncidentsOutput)(result.structuredContent)
		expect(output.total).toBe(0)
		expect(output.recentlyResolvedCount).toBe(0)

		const recent = await ok("list_alert_incidents", { status: "open", severity: "critical" }, seen)
		const recentOut = Schema.decodeUnknownSync(ListAlertIncidentsOutput)(recent.structuredContent)
		expect(recentOut.recentlyResolvedCount).toBe(1)
		expect(text(recent)).toContain("1 resolved in the last 24h")
		expect(text(recent)).toContain('`list_alert_incidents status="resolved" severity="critical"`')
	})

	it("create_alert_rule reports the first evaluation and the latest window", async () => {
		const result = await ok("create_alert_rule", {
			name: "Errors",
			template: "high_error_rate",
			destination_ids: [DEST_ID],
		})
		const output = Schema.decodeUnknownSync(CreateAlertRuleOutput)(result.structuredContent)
		expect(output.evaluation?.nextEvaluationAt).toMatch(/:00\.000Z$/)
		expect(output.evaluation?.current[0]).toMatchObject({ groupKey: "__total__", status: "skipped" })
		expect(text(result)).toContain("First scheduled evaluation by")
		expect(text(result)).toContain("skipped (no_data)")
	})

	it("create_alert_rule shows no window values to a caller who cannot read telemetry", async () => {
		const seen: Seen = { permissions: ["alerts:manage"] }
		const result = await ok(
			"create_alert_rule",
			{ name: "Errors", template: "high_error_rate", destination_ids: [DEST_ID] },
			seen,
		)
		const output = Schema.decodeUnknownSync(CreateAlertRuleOutput)(result.structuredContent)
		expect(seen.previewed).toBeUndefined()
		expect(output.evaluation?.current).toEqual([])
		expect(output.evaluation?.previewSkipped).toContain("can't read telemetry")
	})

	it("get_alert_rule names its destinations", async () => {
		const result = await ok("get_alert_rule", { rule_id: RULE_ID })
		const output = Schema.decodeUnknownSync(GetAlertRuleOutput)(result.structuredContent)
		expect(output.rule.destinations).toEqual([
			{ id: DEST_ID, name: "On-call", type: "pagerduty", enabled: true },
		])
		expect(text(result)).toContain("| On-call | pagerduty | Yes |")
	})

	it("update_alert_rule adds a destination to every rule with rule_ids=[*]", async () => {
		const seen: Seen = {}
		const NEW_DEST = "1e1d2c3b-4a59-4687-9a0b-1c2d3e4f5a6b"
		const result = await ok(
			"update_alert_rule",
			{ rule_ids: ["*"], add_destination_ids: [NEW_DEST], remove_destination_ids: [DEST_ID] },
			seen,
		)
		expect(seen.updatedIds).toEqual([RULE_ID, ALL_ID, RAW_ID, OTHER_RAW_ID])
		expect(seen.updated?.thresholds?.[0]?.destinationIds).toEqual([NEW_DEST])
		const output = Schema.decodeUnknownSync(UpdateAlertRuleOutput)(result.structuredContent)
		expect(output.rules).toHaveLength(4)
		expect(text(result)).toContain("Updated 4 Alert Rules")

		const named = await run("update_alert_rule", { rule_ids: [RULE_ID, ALL_ID], name: "Same" })
		expect(named._tag === "Failure" && invalidParameter(named.failure)).toBe("name")
		const none = await run("update_alert_rule", { threshold: 1 })
		expect(none._tag === "Failure" && invalidParameter(none.failure)).toBe("rule_id")
	})
	/** A raw-SQL rule the scheduler slowed from every 5m to every 10m after repeated timeouts. */
	const slowedRule = Schema.decodeSync(AlertRuleDocument)({
		...rule,
		signalType: "raw_query",
		rawQuerySql: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
		windowMinutes: 30,
		evaluationIntervalMinutes: 5,
		slowedIntervalMinutes: 10,
		slowedAt: NOW,
		lastEvaluationError: "Timeout exceeded: elapsed 15.2 seconds",
		lastEvaluationErrorKind: "query_too_slow",
	})

	it("create_alert_rule passes a picked check interval, numeric string or not", async () => {
		const seen: Seen = {}
		const base = { name: "Errors", template: "high_error_rate", destination_ids: [], window_minutes: 30 }
		await ok("create_alert_rule", { ...base, evaluation_interval_minutes: "10" }, seen)
		expect(seen.created?.evaluationIntervalMinutes).toBe(10)

		await ok("create_alert_rule", { ...base, evaluation_interval_minutes: null }, seen)
		expect(seen.created?.evaluationIntervalMinutes).toBeUndefined()

		const unpickable = await run("create_alert_rule", { ...base, evaluation_interval_minutes: 7 })
		expect(unpickable._tag).toBe("Failure")
	})

	it("update_alert_rule keeps the check interval when omitted and derives it again on null", async () => {
		const seen: Seen = { rules: [slowedRule] }
		await ok("update_alert_rule", { rule_id: RULE_ID, threshold: 2 }, seen)
		expect(seen.updated?.evaluationIntervalMinutes).toBe(5)

		await ok("update_alert_rule", { rule_id: RULE_ID, evaluation_interval_minutes: null }, seen)
		expect(seen.updated?.evaluationIntervalMinutes).toBeNull()

		await ok("update_alert_rule", { rule_id: RULE_ID, evaluation_interval_minutes: 15 }, seen)
		await ok("update_alert_rule", { rule_id: RULE_ID, evaluation_interval_minutes: "auto" }, seen)
		expect(seen.updated?.evaluationIntervalMinutes).toBeNull()

		await ok("update_alert_rule", { rule_id: RULE_ID, evaluation_interval_minutes: 15 }, seen)
		expect(seen.updated?.evaluationIntervalMinutes).toBe(15)
	})

	it("get_alert_rule explains a rule the scheduler slowed down and why its checks failed", async () => {
		const result = await ok("get_alert_rule", { rule_id: RULE_ID }, { rules: [slowedRule] })
		const output = Schema.decodeUnknownSync(GetAlertRuleOutput)(result.structuredContent)
		expect(output.rule.slowedIntervalMinutes).toBe(10)
		expect(output.rule.lastEvaluationErrorKind).toBe("query_too_slow")
		expect(text(result)).toContain("Window: 30m, checked every 10m (slowed down from 5m)")
		expect(text(result)).toContain("hit its time or memory limit 3 checks in a row")
		expect(text(result)).toContain("Editing the rule resets that")
		expect(text(result)).toContain("Last error kind: query_too_slow")

		const plain = await ok("get_alert_rule", { rule_id: RULE_ID })
		expect(text(plain)).toContain("checked every 1m (derived from the window)")
		expect(text(plain)).not.toContain("3 checks in a row")
	})

	it("preview_alert_rule times one raw-SQL check against the interval's limit", async () => {
		const sql = "SELECT count() AS value\nFROM traces\nWHERE $__orgFilter AND $__timeFilter(Timestamp)"
		const seen: Seen = {
			rules: [new AlertRuleDocument({ ...slowedRule, rawQuerySql: sql })],
			queryTiming: {
				elapsedMs: 7800,
				failure: null,
				probeLimitMs: 25000,
				intervalMinutes: 1,
				limitMs: 5000,
				fitsIntervalMinutes: [5, 10, 15, 30, 60],
			},
		}
		const result = await ok("preview_alert_rule", { rule_id: RULE_ID }, seen)
		const output = Schema.decodeUnknownSync(PreviewAlertRuleOutput)(result.structuredContent)
		expect(output.queryTiming?.elapsedMs).toBe(7800)
		expect(output.performanceHints?.[0]).toMatchObject({ code: "no_service_filter", line: 2 })
		expect(text(result)).toContain(
			"One check took 7.8s; the limit at this interval (every 1m) is 5s. Fits checks every 5, 10, 15, 30, 60 min.",
		)
		expect(text(result)).toContain("Line 2: Filter traces on a service")
		expect(text(result)).toContain("evaluation_interval_minutes=5")
		// The suggested update carries the window the preview answered with, overridden or not.
		expect(text(result)).toContain("window_minutes=5 evaluation_interval_minutes=5")

		const unfinished = await ok(
			"preview_alert_rule",
			{ rule_id: RULE_ID },
			{
				...seen,
				queryTiming: {
					...seen.queryTiming,
					elapsedMs: null,
					failure: "query_too_slow",
					fitsIntervalMinutes: [],
				},
			},
		)
		expect(text(unfinished)).toContain("One check did not finish within 25s")
		expect(text(unfinished)).toContain("It fits no check interval")
		expect(text(unfinished)).not.toContain("evaluation_interval_minutes=")

		const heavy = await ok(
			"preview_alert_rule",
			{ rule_id: RULE_ID },
			{ ...seen, seriesFailure: "query_too_much_memory" },
		)
		expect(text(heavy)).toContain("ran out of memory charting this whole range")
		expect(text(heavy)).toContain("The range was too heavy to chart")
		expect(text(heavy)).not.toContain("returned no series")
		// The one-check timing still says which interval fits.
		expect(text(heavy)).toContain("One check took 7.8s")
	})

	it("preview_alert_rule refuses a raw-SQL replay to a key without alerts:write, as /v2 does", async () => {
		const readScopes = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`)
		const seen: Seen = { rules: [slowedRule], scopes: readScopes }
		const refused = await run("preview_alert_rule", { rule_id: RULE_ID }, seen)
		expect(refused._tag).toBe("Failure")
		if (refused._tag === "Failure") {
			expect(refused.failure).toMatchObject({
				_tag: "@maple/mcp/errors/McpAuthInvalidError",
				reason: "insufficient_scope",
			})
			expect(refused.failure.message).toContain("`alerts:write`")
		}
		expect(seen.previewed).toBeUndefined()

		// A query-builder rule stays an alerts:read preview.
		await ok("preview_alert_rule", { rule_id: RULE_ID }, { scopes: readScopes })
		await ok(
			"preview_alert_rule",
			{ rule_id: RULE_ID },
			{ ...seen, scopes: [...readScopes, "alerts:write"] },
		)
	})

	it("create_alert_rule sends an escalation chain on the rule's single tier", async () => {
		const seen: Seen = {}
		await ok(
			"create_alert_rule",
			{
				name: "Errors",
				template: "high_error_rate",
				severity: "critical",
				destination_ids: [DEST_ID],
				escalation_chain_id: encodePublicId("esc", CHAIN_ID),
			},
			seen,
		)
		expect(seen.created?.thresholds).toEqual([
			{
				severity: "critical",
				value: 0.05,
				upper: null,
				recoveryValue: null,
				destinationIds: [DEST_ID],
				escalationChainId: CHAIN_ID,
			},
		])

		const bad = await run("create_alert_rule", {
			name: "Errors",
			template: "high_error_rate",
			destination_ids: [DEST_ID],
			escalation_chain_id: encodePublicId("dest", CHAIN_ID),
		})
		expect(bad._tag === "Failure" ? invalidParameter(bad.failure) : undefined).toBe("escalation_chain_id")
	})

	it("update_alert_rule sets, keeps and detaches a tier's escalation chain", () => {
		const chainOf = (current: AlertRuleDocument, params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Arr.map(
				Effect.runSync(buildUpdatedRequest(current, params)).thresholds,
				(tier) => tier.escalationChainId,
			)
		expect(chainOf(rule, { escalation_chain_id: CHAIN_ID })).toEqual([CHAIN_ID])

		const chained = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			thresholds: [{ ...rule.thresholds[0], escalationChainId: CHAIN_ID }],
		})
		expect(chainOf(chained, { threshold: 0.2 })).toEqual([CHAIN_ID])
		expect(chainOf(chained, { escalation_chain_id: "none" })).toEqual([null])

		const tiered = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		expect(chainOf(tiered, { escalation_chain_id: CHAIN_ID })).toEqual([undefined, CHAIN_ID])

		// A named tier changes only that tier: detaching the warning chain keeps the critical one.
		const bothChained = Schema.decodeSync(AlertRuleDocument)({
			...tiered,
			thresholds: Arr.map(tiered.thresholds, (tier) => ({ ...tier, escalationChainId: CHAIN_ID })),
		})
		expect(
			chainOf(bothChained, { escalation_chain_id: "none", escalation_chain_tier: "warning" }),
		).toEqual([null, CHAIN_ID])
		expect(chainOf(tiered, { escalation_chain_id: CHAIN_ID, escalation_chain_tier: "warning" })).toEqual([
			CHAIN_ID,
			undefined,
		])
		const tierAlone = Effect.runSync(
			Effect.flip(buildUpdatedRequest(tiered, { escalation_chain_tier: "warning" })),
		)
		expect(tierAlone.parameter).toBe("escalation_chain_tier")
		const missingTier = Effect.runSync(
			Effect.flip(
				buildUpdatedRequest(rule, { escalation_chain_id: "none", escalation_chain_tier: "warning" }),
			),
		)
		expect(missingTier.parameter).toBe("escalation_chain_tier")

		const malformed = Effect.runSync(
			Effect.flip(buildUpdatedRequest(rule, { escalation_chain_id: "not-a-chain" })),
		)
		expect(malformed.parameter).toBe("escalation_chain_id")
	})

	it("resolve_alert_incident resolves by REST id as the caller and points at the timeline", async () => {
		const seen: Seen = {}
		const result = await ok(
			"resolve_alert_incident",
			{ incident_id: encodePublicId("inc", INCIDENT_ID) },
			seen,
		)
		const output = Schema.decodeUnknownSync(ResolveAlertIncidentOutput)(result.structuredContent)
		expect(output).toMatchObject({ id: INCIDENT_ID, status: "resolved", resolvedAt: NOW })
		expect(seen.resolvedBy).toMatchObject({ userId: "user_tools", source: "mcp" })
		expect(text(result)).toContain("## Incident Resolved")
		expect(text(result)).toContain(`\`get_incident_timeline rule_id="${RULE_ID}"\``)
	})

	it("resolve_alert_incident names an already resolved or unknown incident on incident_id", async () => {
		const resolved = await run("resolve_alert_incident", { incident_id: RESOLVED_INCIDENT_ID })
		expect(resolved._tag === "Failure" ? invalidParameter(resolved.failure) : "").toBe("incident_id")
		expect(resolved._tag === "Failure" ? resolved.failure.message : "").toContain("already resolved")
		const unknown = await run("resolve_alert_incident", { incident_id: RULE_ID })
		expect(unknown._tag === "Failure" ? invalidParameter(unknown.failure) : "").toBe("incident_id")
		expect(unknown._tag === "Failure" ? unknown.failure.message : "").toContain("list_alert_incidents")
	})

	it("get_alert_rule names the escalation chain a tier starts", async () => {
		const chained = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			thresholds: [{ ...rule.thresholds[0], escalationChainId: CHAIN_ID }],
		})
		const result = await ok("get_alert_rule", { rule_id: RULE_ID }, { rules: [chained] })
		const output = Schema.decodeUnknownSync(GetAlertRuleOutput)(result.structuredContent)
		expect(output.rule.escalationChains).toEqual([
			{ severity: "critical", chainId: CHAIN_ID, name: "Checkout on-call" },
		])
		expect(text(result)).toContain(`Escalation: critical: Checkout on-call (${CHAIN_ID})`)
	})
	it("list_alert_rules and get_alert_rule mark the default anomaly rule", async () => {
		const seen: Seen = { rules: [rule, defaultAnomalyRule] }
		const listed = await ok("list_alert_rules", {}, seen)
		const output = Schema.decodeUnknownSync(ListAlertRulesOutput)(listed.structuredContent)
		expect(Arr.map(output.rules, (r) => [r.id, r.isDefault])).toEqual([
			[RULE_ID, false],
			[DEFAULT_ANOMALY_ID, true],
		])
		expect(text(listed)).toContain("Anomalies (default)")

		const got = await ok("get_alert_rule", { rule_id: DEFAULT_ANOMALY_ID }, seen)
		expect(Schema.decodeUnknownSync(GetAlertRuleOutput)(got.structuredContent).rule.isDefault).toBe(true)
		expect(text(got)).toContain("Default rule")
	})

	it("update_alert_rule refuses to scope or disable the default anomaly rule and points at create_alert_rule", async () => {
		const seen: Seen = { rules: [rule, defaultAnomalyRule] }
		const scoped = await run(
			"update_alert_rule",
			{ rule_id: DEFAULT_ANOMALY_ID, services: ["checkout"] },
			seen,
		)
		expect(scoped._tag === "Failure" && invalidParameter(scoped.failure)).toBe("services")
		const next = scoped._tag === "Failure" && "next" in scoped.failure ? scoped.failure.next : undefined
		expect(next?.[0]).toMatchObject({
			tool: "create_alert_rule",
			args: { signal_type: "anomaly", services: ["checkout"] },
		})
		expect(seen.updated).toBeUndefined()

		const byEnvironment = await run(
			"update_alert_rule",
			{ rule_id: DEFAULT_ANOMALY_ID, environments: ["prod"] },
			seen,
		)
		expect(byEnvironment._tag === "Failure" && invalidParameter(byEnvironment.failure)).toBe(
			"environments",
		)

		const retyped = await run(
			"update_alert_rule",
			{ rule_id: DEFAULT_ANOMALY_ID, signal_type: "error_rate" },
			seen,
		)
		expect(retyped._tag === "Failure" && invalidParameter(retyped.failure)).toBe("signal_type")
		expect(retyped._tag === "Failure" && retyped.failure.message).toContain(
			"changed to another signal type",
		)

		const disabled = await run("update_alert_rule", { rule_id: DEFAULT_ANOMALY_ID, enabled: false }, seen)
		expect(disabled._tag === "Failure" && invalidParameter(disabled.failure)).toBe("enabled")
		// No scope to carry over, and an unscoped anomaly rule is refused, so no call is suggested.
		const disabledNext =
			disabled._tag === "Failure" && "next" in disabled.failure ? disabled.failure.next : undefined
		expect(disabledNext ?? []).toEqual([])
		expect(disabled._tag === "Failure" && disabled.failure.message).toContain(
			"at least one of services, environments or anomaly_signals",
		)
		expect(seen.updated).toBeUndefined()

		// A bulk change that would disable it saves nothing, not every rule before it.
		const bulk = await run("update_alert_rule", { rule_ids: ["*"], enabled: false }, seen)
		expect(bulk._tag).toBe("Failure")
		expect(seen.updatedIds).toBeUndefined()

		// Its two tiers refuse a single severity or destination list, as any multi-tier rule does.
		const severity = await run(
			"update_alert_rule",
			{ rule_id: DEFAULT_ANOMALY_ID, severity: "warning" },
			seen,
		)
		expect(severity._tag).toBe("Failure")
		expect(seen.updatedIds).toBeUndefined()

		// What the refusal suggests to silence it, and a rename, still save.
		const routed: Seen = {
			rules: [
				rule,
				Schema.decodeSync(AlertRuleDocument)({
					...defaultAnomalyRule,
					destinationIds: [DEST_ID],
					thresholds: Arr.map(defaultAnomalyRule.thresholds ?? [], (tier) => ({
						...tier,
						destinationIds: [DEST_ID],
					})),
				}),
			],
		}
		await ok(
			"update_alert_rule",
			{ rule_id: DEFAULT_ANOMALY_ID, remove_destination_ids: [DEST_ID] },
			routed,
		)
		expect(routed.updatedIds).toEqual([DEFAULT_ANOMALY_ID])
		// Both tiers stay, routed nowhere.
		expect(
			Arr.map(routed.updated?.thresholds ?? [], (tier) => [tier.severity, tier.destinationIds]),
		).toEqual([
			["warning", []],
			["critical", []],
		])
		await ok("update_alert_rule", { rule_id: DEFAULT_ANOMALY_ID, name: "Anomalies (all services)" }, seen)
	})

	it("preview_alert_rule takes a create_alert_rule call as is, naming and delivery fields included", async () => {
		const seen: Seen = {}
		const result = await ok(
			"preview_alert_rule",
			{
				name: "Checkout errors",
				severity: "critical",
				destination_ids: [DEST_ID],
				notification_title: "{{ rule.name }}",
				signal_type: "error_rate",
				comparator: "gt",
				threshold: 0.05,
				services: ["checkout"],
				start_time: "2026-09-24 09:00:00",
				end_time: "2026-09-24 10:00:00",
			},
			seen,
		)
		expect(seen.previewed?.rule).toMatchObject({ signalType: "error_rate", serviceNames: ["checkout"] })
		expect(text(result)).not.toContain("is not a parameter")
	})

	it("get_incident_timeline sends an error-issue incident id to the error tools", async () => {
		const result = await run("get_incident_timeline", { incident_id: ERROR_INCIDENT_ID })
		expect(result._tag === "Failure" && invalidParameter(result.failure)).toBe("incident_id")
		const failure = result._tag === "Failure" ? result.failure : undefined
		expect(failure?.message).toContain("error-issue incident")
		const next = failure !== undefined && "next" in failure ? failure.next : undefined
		expect(Arr.map(next ?? [], (call) => [call.tool, call.args.issue_id])).toEqual([
			["list_error_incidents", ERROR_ISSUE_ID],
			["error_detail", ERROR_ISSUE_ID],
		])
	})

	// A8: the range comparators, a recovery value, N of M and tags, as the domain request takes them.
	const createFailure = async (params: Record<string, unknown>) => {
		const result = await run("create_alert_rule", {
			name: "A8 probe",
			destination_ids: [DEST_ID],
			...params,
		})
		return result._tag === "Failure" ? invalidParameter(result.failure) : "saved"
	}

	it("create_alert_rule takes a between range and names threshold_upper when it does not fit", async () => {
		const seen: Seen = {}
		await ok(
			"create_alert_rule",
			{
				name: "Latency band",
				destination_ids: [DEST_ID],
				signal_type: "p95_latency",
				comparator: "between",
				threshold: 200,
				threshold_upper: "500",
				services: "band-svc",
			},
			seen,
		)
		expect(seen.created).toMatchObject({ comparator: "between", threshold: 200, thresholdUpper: 500 })
		expect(seen.created?.thresholds).toBeUndefined()

		const band = { signal_type: "p95_latency", services: "band-probe" }
		expect(await createFailure({ ...band, comparator: "not_between", threshold: 200 })).toBe(
			"threshold_upper",
		)
		expect(
			await createFailure({ ...band, comparator: "between", threshold: 500, threshold_upper: 200 }),
		).toBe("threshold_upper")
		expect(await createFailure({ ...band, comparator: "gt", threshold: 500, threshold_upper: 900 })).toBe(
			"threshold_upper",
		)
	})

	it("create_alert_rule sends a recovery value on the tier and checks its side", async () => {
		const seen: Seen = {}
		await ok(
			"create_alert_rule",
			{
				name: "Errors with recovery",
				template: "high_error_rate",
				destination_ids: [DEST_ID],
				recovery_value: 0.02,
				services: "recovery-svc",
			},
			seen,
		)
		expect(seen.created?.thresholds).toEqual([
			{ severity: "warning", value: 0.05, upper: null, recoveryValue: 0.02, destinationIds: [DEST_ID] },
		])

		// A drop alert recovers above its threshold.
		await ok(
			"create_alert_rule",
			{
				name: "Throughput with recovery",
				template: "throughput_drop",
				destination_ids: [DEST_ID],
				recovery_value: 150,
				services: "recovery-drop-svc",
			},
			seen,
		)
		expect(seen.created?.thresholds?.[0]?.recoveryValue).toBe(150)

		const probe = { services: "recovery-probe" }
		expect(await createFailure({ ...probe, template: "high_error_rate", recovery_value: 0.2 })).toBe(
			"recovery_value",
		)
		expect(await createFailure({ ...probe, template: "throughput_drop", recovery_value: 50 })).toBe(
			"recovery_value",
		)
		expect(
			await createFailure({
				...probe,
				signal_type: "error_rate",
				comparator: "eq",
				threshold: 0,
				recovery_value: 0,
			}),
		).toBe("recovery_value")
	})

	it("create_alert_rule takes N of M checks and tags, and echoes them", async () => {
		const seen: Seen = {}
		const result = await ok(
			"create_alert_rule",
			{
				name: "Flappy latency",
				template: "slow_p95",
				destination_ids: [DEST_ID],
				consecutive_breaches: 3,
				breaches_out_of: "5",
				tags: "team:payments, tier-1",
				services: "nofm-svc",
			},
			seen,
		)
		expect(seen.created).toMatchObject({
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
			tags: ["team:payments", "tier-1"],
		})
		const output = Schema.decodeUnknownSync(CreateAlertRuleOutput)(result.structuredContent)
		expect(output.rule).toMatchObject({ breachesOutOf: 5, tags: ["team:payments", "tier-1"] })
		expect(text(result)).toContain("Fires after: 3 of the last 5 checks")
		expect(text(result)).toContain("Tags: team:payments, tier-1")

		const probe = { template: "slow_p95", services: "nofm-probe" }
		expect(await createFailure({ ...probe, consecutive_breaches: 4, breaches_out_of: 3 })).toBe(
			"breaches_out_of",
		)
		// The default is two breaches, so a window of one cannot hold them.
		expect(await createFailure({ ...probe, breaches_out_of: 1 })).toBe("breaches_out_of")
		expect(await createFailure({ ...probe, breaches_out_of: 31 })).toBe("breaches_out_of")
		// The example a too-small window gets stays inside the cap.
		const tight = await run("create_alert_rule", {
			name: "A8 probe",
			destination_ids: [DEST_ID],
			...probe,
			consecutive_breaches: 30,
			breaches_out_of: 29,
		})
		expect(tight._tag === "Failure" && "example" in tight.failure ? tight.failure.example : "").toBe(
			"consecutive_breaches=30 breaches_out_of=30",
		)
		// More breaches than any window holds: the count is what has to change.
		expect(await createFailure({ ...probe, consecutive_breaches: 31, breaches_out_of: 31 })).toBe(
			"consecutive_breaches",
		)
	})

	it("update_alert_rule overlays a range, a recovery value, N of M and tags", () => {
		type UpdateParams = Parameters<typeof buildUpdatedRequest>[1]
		const after = (current: AlertRuleDocument, params: UpdateParams) =>
			Effect.runSync(buildUpdatedRequest(current, params))
		const refused = (current: AlertRuleDocument, params: UpdateParams) =>
			Effect.runSync(Effect.flip(buildUpdatedRequest(current, params))).parameter

		const banded = after(rule, { comparator: "between", threshold: 1, threshold_upper: 5 })
		expect(banded.comparator).toBe("between")
		expect(banded.thresholds[0]).toMatchObject({ value: 1, upper: 5 })
		expect(refused(rule, { comparator: "between" })).toBe("threshold_upper")
		expect(refused(rule, { threshold_upper: 5 })).toBe("threshold_upper")

		expect(after(rule, { recovery_value: 0.01 }).thresholds[0].recoveryValue).toBe(0.01)
		expect(refused(rule, { recovery_value: 0.5 })).toBe("recovery_value")
		expect(refused(rule, { comparator: "neq", recovery_value: 0.01 })).toBe("recovery_value")

		const kept = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			tags: ["team:payments"],
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
			thresholds: [
				{
					severity: "critical",
					value: 100,
					upper: null,
					recoveryValue: 80,
					destinationIds: [DEST_ID],
				},
			],
		})
		// Untouched fields keep their stored value; null (the tool's "none") clears.
		expect(after(kept, { name: "Renamed" })).toMatchObject({ breachesOutOf: 5, tags: ["team:payments"] })
		expect(after(kept, { recovery_value: null }).thresholds[0].recoveryValue).toBeNull()
		expect(after(kept, { breaches_out_of: null }).breachesOutOf).toBeNull()
		expect(after(kept, { tags: [] }).tags).toEqual([])
		expect(after(kept, { tags: ["tier-1"] }).tags).toEqual(["tier-1"])
		expect(after(kept, { consecutive_breaches: 2, breaches_out_of: 4 })).toMatchObject({
			consecutiveBreachesRequired: 2,
			breachesOutOf: 4,
		})
		// Raising N past the stored M names the parameter that has to move with it.
		expect(refused(kept, { consecutive_breaches: 6 })).toBe("breaches_out_of")
		expect(refused(kept, { breaches_out_of: 2 })).toBe("breaches_out_of")
		// Leaving the parameter out keeps the stored window, so an update is told how to clear it.
		const tooMany = Effect.runSync(Effect.flip(buildUpdatedRequest(kept, { consecutive_breaches: 31 })))
		expect(tooMany.parameter).toBe("consecutive_breaches")
		expect(tooMany.message).toContain('pass breaches_out_of="none"')
		expect(after(kept, { consecutive_breaches: 31, breaches_out_of: null }).breachesOutOf).toBeNull()

		const tiered = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recoveryValue: 0.01,
					destinationIds: [DEST_ID],
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		expect(refused(tiered, { recovery_value: 0.01 })).toBe("recovery_value")
		expect(refused(tiered, { threshold_upper: 1 })).toBe("threshold_upper")
	})

	it("update_alert_rule clears with none, and warns when an edit drops a recovery value", async () => {
		const recovering = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
			thresholds: [
				{
					severity: "critical",
					value: 100,
					upper: null,
					recoveryValue: 80,
					destinationIds: [DEST_ID],
				},
			],
		})
		const seen: Seen = { rules: [recovering] }
		const cleared = await ok(
			"update_alert_rule",
			{ rule_id: RULE_ID, recovery_value: "none", breaches_out_of: "none" },
			seen,
		)
		expect(seen.updated?.thresholds?.[0]?.recoveryValue).toBeNull()
		expect(seen.updated?.breachesOutOf).toBeNull()
		expect(text(cleared)).not.toContain("no longer fits")

		// 80 is past a threshold of 70, so it cannot stay; the caller is told it went.
		const dropped = await ok("update_alert_rule", { rule_id: RULE_ID, threshold: 70 }, seen)
		expect(seen.updated?.thresholds?.[0]?.recoveryValue).toBeNull()
		expect(text(dropped)).toContain("recovery value (80) no longer fits")

		// An edit that leaves the recovery value alone keeps it, and says nothing about it.
		const kept = await ok(
			"update_alert_rule",
			{ rule_id: RULE_ID, breaches_out_of: "4", tags: "a, b" },
			seen,
		)
		expect(seen.updated).toMatchObject({ breachesOutOf: 4, tags: ["a", "b"] })
		expect(seen.updated?.thresholds?.[0]?.recoveryValue).toBe(80)
		expect(text(kept)).not.toContain("no longer fits")
		expect(text(kept)).toContain("Recovers past: 80")
	})

	it("the rule tools refuse a pinned anomaly rule's range, recovery value and breach window", async () => {
		const anomaly = { signal_type: "anomaly", services: "anomaly-probe" }
		expect(await createFailure({ ...anomaly, recovery_value: 1 })).toBe("recovery_value")
		expect(await createFailure({ ...anomaly, threshold_upper: 9 })).toBe("threshold_upper")
		expect(await createFailure({ ...anomaly, breaches_out_of: 5 })).toBe("breaches_out_of")

		const scoped = Schema.decodeSync(AlertRuleDocument)({
			...defaultAnomalyRule,
			serviceNames: ["checkout"],
			thresholds: [
				{
					severity: "warning",
					value: 1,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		const refused = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(Effect.flip(buildUpdatedRequest(scoped, params))).parameter
		expect(refused({ recovery_value: 0.5 })).toBe("recovery_value")
		expect(refused({ breaches_out_of: 5 })).toBe("breaches_out_of")
		// Tags and a name are not part of the pinned condition.
		expect(Effect.runSync(buildUpdatedRequest(scoped, { tags: ["team:payments"] })).tags).toEqual([
			"team:payments",
		])
	})

	it("update_alert_rule names the rule a bulk change cannot apply to, and the tier limit by parameter", async () => {
		const windowed = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			id: ALL_ID,
			name: "Windowed",
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
		})
		const bulk = await run(
			"update_alert_rule",
			{ rule_ids: ["*"], breaches_out_of: 2 },
			{ rules: [rule, windowed] },
		)
		expect(bulk._tag === "Failure" ? invalidParameter(bulk.failure) : undefined).toBe("breaches_out_of")
		expect(bulk._tag === "Failure" ? bulk.failure.message : "").toContain(
			'"Windowed": breaches_out_of (2)',
		)

		const tiered = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		const refusal = (params: Parameters<typeof buildUpdatedRequest>[1]) =>
			Effect.runSync(Effect.flip(buildUpdatedRequest(tiered, params)))
		expect(refusal({ comparator: "between" }).parameter).toBe("comparator")
		expect(refusal({ comparator: "between" }).message).toContain("takes one")
		expect(refusal({ comparator: "neq" }).parameter).toBe("comparator")
		// An upper bound alone is refused for what it is, not for a range the rule does not have.
		const upper = refusal({ threshold_upper: 500 })
		expect(upper.parameter).toBe("threshold_upper")
		expect(upper.message).toContain("threshold_upper is the upper bound of a range")
		// A comparison that keeps both tiers is still an ordinary edit.
		expect(Effect.runSync(buildUpdatedRequest(tiered, { comparator: "gte" })).thresholds).toHaveLength(2)
	})

	it("preview_alert_rule says when an override leaves a stored recovery value out of the replay", async () => {
		const RECOVERING_ID = "ff1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
		const recovering = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			id: RECOVERING_ID,
			thresholds: [
				{
					severity: "critical",
					value: 100,
					upper: null,
					recoveryValue: 80,
					destinationIds: [DEST_ID],
				},
			],
		})
		const window = { start_time: "2026-09-24 09:00:00", end_time: "2026-09-24 10:00:00" }
		const seen: Seen = { rules: [recovering] }
		const lowered = await ok(
			"preview_alert_rule",
			{ rule_id: RECOVERING_ID, threshold: 70, ...window },
			seen,
		)
		expect(seen.previewed?.rule.thresholds?.[0]?.recoveryValue).toBeNull()
		expect(text(lowered)).toContain("recovery value (80) no longer fits")
		expect(text(lowered)).toContain("left out of this replay")

		const raised = await ok(
			"preview_alert_rule",
			{ rule_id: RECOVERING_ID, threshold: 120, ...window },
			seen,
		)
		expect(seen.previewed?.rule.thresholds?.[0]?.recoveryValue).toBe(80)
		expect(text(raised)).not.toContain("no longer fits")
		expect(text(lowered)).toContain("Pass recovery_value to set one.")

		// A two-tier rule cannot take recovery_value, so its warning does not ask for one.
		const tiers = [
			{ severity: "warning", recoveryValue: 0.01 },
			{ severity: "critical", recoveryValue: null },
		]
		expect(
			clearedRecoveryWarnings(
				tiers,
				[{ severity: "warning", recoveryValue: null }, ...Arr.drop(tiers, 1)],
				"was cleared",
				{ comparator: "lt", signalType: "error_rate" },
			),
		).toEqual([
			"The warning recovery value (0.01) no longer fits the new condition and was cleared. Set it per tier in the rule editor.",
		])
		// A rule turned into an anomaly rule keeps a directional comparator and still takes none.
		expect(
			clearedRecoveryWarnings(
				[{ recoveryValue: 0.08 }],
				[{ severity: "critical", recoveryValue: null }],
				"was cleared",
				{ comparator: "gte", signalType: "anomaly" },
			),
		).toEqual([
			"The critical recovery value (0.08) no longer fits the new condition and was cleared. An anomaly rule takes no recovery value: the detector decides when it resolves.",
		])

		// A range has no healthy side, so a switch to one does not ask for a recovery value either.
		const ranged = await ok(
			"preview_alert_rule",
			{ rule_id: RECOVERING_ID, comparator: "between", threshold: 50, threshold_upper: 90, ...window },
			seen,
		)
		expect(seen.previewed?.rule.thresholds?.[0]?.recoveryValue).toBeNull()
		expect(text(ranged)).toContain("comparator=between takes no recovery value.")
		expect(text(ranged)).not.toContain("Pass recovery_value")

		// A replay can drop the stored recovery value, as an update can, and says nothing of it.
		const dropped = await ok(
			"preview_alert_rule",
			{ rule_id: RECOVERING_ID, recovery_value: "none", ...window },
			seen,
		)
		expect(seen.previewed?.rule.thresholds?.[0]?.recoveryValue).toBeNull()
		expect(text(dropped)).not.toContain("no longer fits")
	})

	it("list_alert_rules filters by tag, shows the range and a Tags column, and carries N of M", async () => {
		const tagged = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			id: ALL_ID,
			name: "Tagged band",
			tags: ["team:payments"],
			comparator: "between",
			thresholdUpper: 10,
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
			thresholds: [
				{
					severity: "critical",
					value: 0.05,
					upper: 10,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		const result = await ok("list_alert_rules", { tags: "Team:Payments" }, { rules: [rule, tagged] })
		const output = Schema.decodeUnknownSync(ListAlertRulesOutput)(result.structuredContent)
		expect(Arr.map(output.rules, (r) => r.id)).toEqual([ALL_ID])
		expect(output.rules[0]).toMatchObject({
			tags: ["team:payments"],
			thresholdUpper: 10,
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
		})
		expect(output.tags).toEqual(["team:payments"])
		expect(text(result)).toContain("between 0.05 and 10")
		// A tag typed with spaces around it matches as the saved, trimmed one does.
		const spaced = await ok("list_alert_rules", { tags: [" Team:Payments "] }, { rules: [rule, tagged] })
		expect(
			Arr.map(
				Schema.decodeUnknownSync(ListAlertRulesOutput)(spaced.structuredContent).rules,
				(r) => r.id,
			),
		).toEqual([ALL_ID])
		// The scope line echoes the filter too, so the column is checked on the rule's own row.
		const row = Arr.findFirst(Str.split("\n")(text(result)), Str.includes("Tagged band"))
		expect(Option.getOrElse(row, () => "")).toContain("team:payments")

		// No listed rule is tagged, so the column and the per-row fields stay out.
		const plain = await ok("list_alert_rules", { signal_type: "p95_latency", enabled_only: true })
		expect(text(plain)).not.toContain("Tags")
		const plainOutput = Schema.decodeUnknownSync(ListAlertRulesOutput)(plain.structuredContent)
		expect(plainOutput.rules[0]).not.toHaveProperty("tags")
		expect(plainOutput.rules[0]).not.toHaveProperty("breachesOutOf")
	})

	it("get_alert_rule shows each tier's recovery value, N of M and tags", async () => {
		const TIERED_ID = "dd1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
		const tiered = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			id: TIERED_ID,
			tags: ["team:payments", "tier-1"],
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
			thresholds: [
				{
					severity: "warning",
					value: 0.02,
					upper: null,
					recoveryValue: 0.01,
					destinationIds: [DEST_ID],
				},
				{
					severity: "critical",
					value: 0.05,
					upper: null,
					recoveryValue: null,
					destinationIds: [DEST_ID],
				},
			],
		})
		const result = await ok("get_alert_rule", { rule_id: TIERED_ID }, { rules: [tiered] })
		const output = Schema.decodeUnknownSync(GetAlertRuleOutput)(result.structuredContent)
		expect(output.rule.thresholds).toEqual([
			{ severity: "warning", value: 0.02, recoveryValue: 0.01 },
			{ severity: "critical", value: 0.05, recoveryValue: null },
		])
		expect(output.rule).toMatchObject({ breachesOutOf: 5, tags: ["team:payments", "tier-1"] })
		expect(text(result)).toContain("Breaches Required: 3 of the last 5 checks")
		expect(text(result)).not.toContain("Consecutive Breaches Required")
		expect(text(result)).toContain("Tags: team:payments, tier-1")
		expect(text(result)).toContain("Thresholds")
		// One recovery value cannot speak for both tiers, on a read or on a write's confirmation.
		expect(output.rule.recoveryValue).toBeUndefined()
		const paused = await ok(
			"update_alert_rule",
			{ rule_id: TIERED_ID, enabled: false },
			{ rules: [tiered] },
		)
		expect(text(paused)).toContain("Alert Rule Updated")
		expect(text(paused)).not.toContain("Recovers past")

		const SINGLE_ID = "ee1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"
		const single = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			id: SINGLE_ID,
			thresholds: [
				{
					severity: "critical",
					value: 100,
					upper: null,
					recoveryValue: 80,
					destinationIds: [DEST_ID],
				},
			],
		})
		const one = await ok("get_alert_rule", { rule_id: SINGLE_ID }, { rules: [single] })
		expect(text(one)).toContain("Recovers past: 80")
		expect(text(one)).toContain("Consecutive Breaches Required: 1")
	})

	it("preview_alert_rule replays a range with N of M, and takes tags without evaluating them", async () => {
		const seen: Seen = {}
		const result = await ok(
			"preview_alert_rule",
			{
				signal_type: "p95_latency",
				comparator: "between",
				threshold: 200,
				threshold_upper: 500,
				consecutive_breaches: 3,
				breaches_out_of: 5,
				tags: ["team:payments"],
				services: ["preview-band"],
				start_time: "2026-09-24 09:00:00",
				end_time: "2026-09-24 10:00:00",
			},
			seen,
		)
		expect(seen.previewed?.rule).toMatchObject({
			comparator: "between",
			thresholdUpper: 500,
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
		})
		expect(seen.previewed?.rule.tags).toBeUndefined()
		expect(text(result)).not.toContain("is not a parameter")

		// A saved rule's window can be cleared for the replay, as the refusal's advice says.
		const windowed = Schema.decodeSync(AlertRuleDocument)({
			...rule,
			consecutiveBreachesRequired: 3,
			breachesOutOf: 5,
		})
		const cleared: Seen = { rules: [windowed] }
		const tooMany = { rule_id: RULE_ID, consecutive_breaches: 31 }
		const kept = await run("preview_alert_rule", tooMany, { rules: [windowed] })
		expect(kept._tag === "Failure" ? kept.failure.message : "").toContain('pass breaches_out_of="none"')
		await ok("preview_alert_rule", { ...tooMany, breaches_out_of: "none" }, cleared)
		expect(cleared.previewed?.rule).toMatchObject({
			consecutiveBreachesRequired: 31,
			breachesOutOf: null,
		})
	})
})
