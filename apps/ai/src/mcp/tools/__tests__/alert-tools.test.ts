/**
 * The alert tools through the registry: parameter vocabulary (aliases, enums, lists, JSON), the
 * typed output on `structuredContent`, the rendered text, and input errors naming the parameter.
 */
import { olderPageEnd } from "../list-alert-checks"
import { describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import {
	ConfigProvider,
	DateTime,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Redacted,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import {
	AlertChecksListResponse,
	AlertDestinationDocument,
	AlertDestinationTestResponse,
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
import { INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import { AlertIncidentId } from "@maple/primitives"
import {
	CreateAlertRuleOutput,
	GetAlertRuleOutput,
	ListAlertChecksOutput,
	ListAlertDestinationsOutput,
	ListAlertIncidentsOutput,
	ListAlertRulesOutput,
	PreviewAlertRuleOutput,
	UpdateAlertRuleOutput,
} from "@maple/mcp-outputs"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { Env } from "@maple/backend-platform/Env"
import { LinearOAuthClientSecret } from "@maple/infra/secrets"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertIncidentResolver } from "@maple/backend-alerting/AlertIncidentResolver"
import { AlertIncidentPagesService } from "@maple/backend-alerting/AlertIncidentPagesService"
import { EscalationChainsService } from "@maple/backend-alerting/EscalationChainsService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ERROR_NOTIFICATION_POLICY_DEFAULTS } from "@maple/db/tables"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import { buildUpdatedRequest } from "../update-alert-rule"
import { invalidRuleInput } from "../../lib/alert-rules"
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
	/** Custom destinations returned by `listDestinations`, plus ids passed to `testDestination`. */
	destinations?: ReadonlyArray<AlertDestinationDocument>
	testedDestinationIds?: Array<string>
	/** Optional deployment config overrides for testing Linear / chat outbound guards. */
	env?: {
		readonly LINEAR_OAUTH_CLIENT_ID?: Option.Option<string>
		readonly CHAT_CONNECTOR_OUTBOUND_CONFIG?: ReadonlyMap<string, string>
	}
	linearSecret?: Option.Option<Redacted.Redacted>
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
			...Option.match(Option.fromUndefinedOr(seen.scopes), {
				onNone: () => undefined,
				onSome: (scopes) => ({ scopes }),
			}),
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
						...Option.match(Option.fromUndefinedOr(seen.seriesFailure), {
							onNone: () => undefined,
							onSome: (seriesFailure) => ({ seriesFailure }),
						}),
						...Option.match(Option.fromUndefinedOr(seen.queryTiming), {
							onNone: () => undefined,
							onSome: (queryTiming) => ({ queryTiming }),
						}),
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
					seen.destinations !== undefined
						? new AlertDestinationsListResponse({ destinations: [...seen.destinations] })
						: Schema.decodeSync(AlertDestinationsListResponse)({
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
			testDestination: (
				_org: unknown,
				_user: unknown,
				_permissions: unknown,
				destinationId: string,
			) => {
				seen.testedDestinationIds?.push(destinationId)
				return Effect.succeed(
					new AlertDestinationTestResponse({ success: true, message: "Test notification sent" }),
				)
			},
		} as never),
		...(seen.env === undefined
			? []
			: [
					Layer.succeed(Env, {
						CHAT_CONNECTOR_OUTBOUND_CONFIG:
							seen.env.CHAT_CONNECTOR_OUTBOUND_CONFIG ?? new Map<string, string>(),
					} as never),
					ConfigProvider.layer(
						ConfigProvider.fromUnknown(
							Option.match(seen.env.LINEAR_OAUTH_CLIENT_ID ?? Option.none(), {
								onNone: () => ({}),
								onSome: (id) => ({ LINEAR_OAUTH_CLIENT_ID: id }),
							}),
						),
					),
				]),
		...(seen.linearSecret === undefined
			? []
			: [Layer.succeed(LinearOAuthClientSecret, seen.linearSecret)]),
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
			parseNotificationScopePatterns: () => [],
			getNotificationPolicy: () =>
				Effect.succeed(
					Schema.decodeSync(ErrorNotificationPolicyDocument)({
						enabled: true,
						destinationIds: [DEST_ID],
						environmentRoutes: [],
						environments: [],
						excludeEnvironments: [],
						serviceNames: [],
						excludeServiceNames: [],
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
	it("list_alert_destinations reads monitor and SLO routing only for a key that may read them", async () => {
		{
			const baseline = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`)
			const narrow: Seen = { scopes: baseline, routingReads: [] }
			const withheld = await ok("list_alert_destinations", {}, narrow)
			expect(narrow.routingReads).toEqual([])
			expect(
				Schema.decodeUnknownSync(ListAlertDestinationsOutput)(withheld.structuredContent)
					.usageNotChecked,
			).toEqual(["uptime monitors", "SLOs"])
			expect(text(withheld)).toContain('"Used by" leaves out uptime monitors and SLOs')

			const wide: Seen = {
				scopes: [...baseline, "uptime_monitors:read", "slos:read"],
				routingReads: [],
			}
			const complete = await ok("list_alert_destinations", {}, wide)
			expect(Arr.sort(wide.routingReads ?? [], Order.String)).toEqual(["slos", "uptime_monitors"])
			expect(text(complete)).not.toContain("leaves out")
		}
		{
			// get_alert_rule renders the full config, and a missing id is invalid input on rule_id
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
		}
		{
			// both incident tools send burn-rate incidents to their SLO, not to list_alert_rules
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
		}
		{
			// get_incident_timeline filters by rule and rejects a malformed rule_id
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
		}
		{
			// list_alert_checks takes since/until as the window and a bad rule_id as invalid input
			const seen: Seen = {}
			const result = await ok(
				"list_alert_checks",
				{
					rule_id: RULE_ID,
					since: "2026-09-24 00:00:00",
					until: "2026-09-24 12:00:00",
					status: "error",
				},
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

			// the older page keeps the rest of a second it was cut in, and still moves on
			expect(olderPageEnd("2026-09-24T10:05:00.200Z", "2026-09-24T10:00:59.700Z")).toBe(
				"2026-09-24 10:01:00",
			)
			expect(olderPageEnd("2026-09-24 10:00:59.900", "2026-09-24 10:00:59.700")).toBe(
				"2026-09-24 10:00:59",
			)

			const bad = await run("list_alert_checks", { rule_id: "nope" })
			expect(bad._tag === "Failure" && bad.failure._tag).toBe("@maple/mcp/errors/McpInvalidInputError")
			expect(bad._tag === "Failure" && invalidParameter(bad.failure)).toBe("rule_id")
		}
	})

	it("get_alert_rule shows an anomaly rule's scope, not its pinned comparison or window", async () => {
		{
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
				await ok(
					"get_alert_rule",
					{ rule_id: RULE_ID },
					{ rules: [anomalyRule(["error_rate"], true)] },
				),
			)
			expect(scoped).toContain("Scope: checkout, production, error rate")
			expect(scoped).toContain("Checked: every 1m")
			expect(scoped).not.toContain(">=")
			expect(scoped).not.toContain("Window")
			const fallback = text(
				await ok("get_alert_rule", { rule_id: RULE_ID }, { rules: [anomalyRule([], false)] }),
			)
			expect(fallback).toContain("Scope: every anomaly")
		}
		{
			// create_alert_rule decodes query_builder_draft JSON and names missing inputs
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
		}
		{
			// update_alert_rule drops a recovery value the new threshold invalidates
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
			expect.soft(recoveryAfter({ threshold: 120 })).toBe(80)
			expect.soft(recoveryAfter({ threshold: 70 })).toBeNull()
			expect.soft(recoveryAfter({ comparator: "lt" })).toBeNull()
		}
		{
			// names each invalid-rule detail once, though the domain message already carries them
			const details = ["threshold must be a finite number", "at least one destination must be selected"]
			const message = invalidRuleInput(
				new AlertValidationError({
					message: `Invalid alert rule: ${Arr.join(details, "; ")}`,
					details,
				}),
			).message
			for (const detail of details) {
				expect.soft(Str.split(detail)(message)).toHaveLength(2)
			}
		}
		{
			// keeps an invalid-rule message that names a failure its details only qualify
			const message = invalidRuleInput(
				new AlertValidationError({
					message: "Unsupported traces metric: p95",
					details: ["Traces filter http.status_code supports only =; ignoring !="],
				}),
			).message
			expect.soft(message).toContain("Unsupported traces metric: p95")
			expect.soft(message).toContain("ignoring !=")
		}
	})

	it("list_alert_rules by service includes unscoped rules and raw_query rules naming it", async () => {
		{
			const result = await ok("list_alert_rules", { service_names: "maple-api" })
			const output = Schema.decodeUnknownSync(ListAlertRulesOutput)(result.structuredContent)
			expect(Arr.map(output.rules, (r) => r.id)).toEqual([ALL_ID, RAW_ID])
			expect(text(result)).toContain("Services: all")
			expect(text(result)).toContain("| all |")
			expect(text(result)).toContain("(raw SQL)")
		}
		{
			// list_alert_incidents status=open counts incidents resolved in the last day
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
			expect(text(recent)).toContain(`get_incident_timeline incident_id="${INCIDENT_ID}"`)
			// Every row names its incident, not only the three in Next.
			const resolved = await ok("list_alert_incidents", { status: "resolved" }, seen)
			expect(text(resolved)).toContain("| 44444444-2222-4333-8444-555555555555 |")

			// As many resolved rows as one read takes: older ones may have been left out.
			const full: Seen = {
				extraIncidents: Arr.makeBy(100, (index) =>
					incident({
						id: `33333333-2222-4333-8444-${String(index).padStart(12, "0")}`,
						status: "resolved",
						resolvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
					}),
				),
			}
			expect(text(await ok("list_alert_incidents", { status: "open" }, full))).toContain(
				"At least 100 resolved in the last 24h",
			)
		}
		{
			// create_alert_rule shows no window values to a caller who cannot read telemetry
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
		}
		{
			// update_alert_rule adds a destination to every rule with rule_ids=[*]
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
		}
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

	it("update_alert_rule sets, keeps and detaches a tier's escalation chain", async () => {
		{
			const chainOf = (current: AlertRuleDocument, params: Parameters<typeof buildUpdatedRequest>[1]) =>
				Arr.map(
					Effect.runSync(buildUpdatedRequest(current, params)).thresholds,
					(tier) => tier.escalationChainId,
				)
			expect.soft(chainOf(rule, { escalation_chain_id: CHAIN_ID })).toEqual([CHAIN_ID])

			const chained = Schema.decodeSync(AlertRuleDocument)({
				...rule,
				thresholds: [{ ...rule.thresholds[0], escalationChainId: CHAIN_ID }],
			})
			expect.soft(chainOf(chained, { threshold: 0.2 })).toEqual([CHAIN_ID])
			expect.soft(chainOf(chained, { escalation_chain_id: "none" })).toEqual([null])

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
			expect.soft(chainOf(tiered, { escalation_chain_id: CHAIN_ID })).toEqual([undefined, CHAIN_ID])

			// A named tier changes only that tier: detaching the warning chain keeps the critical one.
			const bothChained = Schema.decodeSync(AlertRuleDocument)({
				...tiered,
				thresholds: Arr.map(tiered.thresholds, (tier) => ({ ...tier, escalationChainId: CHAIN_ID })),
			})
			expect
				.soft(chainOf(bothChained, { escalation_chain_id: "none", escalation_chain_tier: "warning" }))
				.toEqual([null, CHAIN_ID])
			expect
				.soft(chainOf(tiered, { escalation_chain_id: CHAIN_ID, escalation_chain_tier: "warning" }))
				.toEqual([CHAIN_ID, undefined])
			const tierAlone = Effect.runSync(
				Effect.flip(buildUpdatedRequest(tiered, { escalation_chain_tier: "warning" })),
			)
			expect.soft(tierAlone.parameter).toBe("escalation_chain_tier")
			const missingTier = Effect.runSync(
				Effect.flip(
					buildUpdatedRequest(rule, {
						escalation_chain_id: "none",
						escalation_chain_tier: "warning",
					}),
				),
			)
			expect.soft(missingTier.parameter).toBe("escalation_chain_tier")

			const malformed = Effect.runSync(
				Effect.flip(buildUpdatedRequest(rule, { escalation_chain_id: "not-a-chain" })),
			)
			expect.soft(malformed.parameter).toBe("escalation_chain_id")
		}
		{
			// get_alert_rule names the escalation chain a tier starts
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
		}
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

	it("list_alert_rules filters by tag, shows the range and a Tags column, and carries N of M", async () => {
		{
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
			const spaced = await ok(
				"list_alert_rules",
				{ tags: [" Team:Payments "] },
				{ rules: [rule, tagged] },
			)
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
		}
		{
			// get_alert_rule shows each tier's recovery value, N of M and tags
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
		}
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

	it("manage_alert_destination action=test refuses Linear/Discord/Hazel when deployment secrets are absent without calling testDestination", async () => {
		const LINEAR_ID = "1a2b3c4d-5e6f-4789-8012-3456789abcde"
		const DISCORD_ID = "2a2b3c4d-5e6f-4789-8012-3456789abcde"
		const HAZEL_ID = "3a2b3c4d-5e6f-4789-8012-3456789abcde"
		const SLACK_ID = "4a2b3c4d-5e6f-4789-8012-3456789abcde"
		const destinations = Arr.map(
			[
				{
					id: LINEAR_ID,
					name: "Linear Eng",
					type: "linear",
					enabled: true,
					summary: "Linear team ENG",
					channelLabel: "ENG",
					memberUserIds: null,
					linearTeamId: "team-1",
					lastTestedAt: null,
					lastTestError: null,
					createdAt: NOW,
					updatedAt: NOW,
				},
				{
					id: DISCORD_ID,
					name: "Discord Alerts",
					type: "chat",
					enabled: true,
					summary: "Discord #alerts",
					channelLabel: "#alerts",
					memberUserIds: null,
					chatConnector: "discord",
					chatWorkspaceId: "11111111-1111-4111-8111-111111111111",
					lastTestedAt: null,
					lastTestError: null,
					createdAt: NOW,
					updatedAt: NOW,
				},
				{
					id: HAZEL_ID,
					name: "Hazel Alerts",
					type: "chat",
					enabled: true,
					summary: "Hazel #alerts",
					channelLabel: "#alerts",
					memberUserIds: null,
					chatConnector: "hazel",
					chatWorkspaceId: "22222222-2222-4222-8222-222222222222",
					lastTestedAt: null,
					lastTestError: null,
					createdAt: NOW,
					updatedAt: NOW,
				},
				{
					id: SLACK_ID,
					name: "Slack Alerts",
					type: "chat",
					enabled: true,
					summary: "Slack #alerts",
					channelLabel: "#alerts",
					memberUserIds: null,
					chatConnector: "slack",
					chatWorkspaceId: "33333333-3333-4333-8333-333333333333",
					lastTestedAt: null,
					lastTestError: null,
					createdAt: NOW,
					updatedAt: NOW,
				},
			],
			(row) => Schema.decodeUnknownSync(AlertDestinationDocument)(row),
		)

		// Unbound deployment (like maple-ai): Linear, Discord, and Hazel fail with McpUnavailableError
		// before `testDestination` runs (so `last_test_error` is never corrupted), while Slack runs.
		const unboundSeen: Seen = {
			destinations,
			testedDestinationIds: [],
			env: {
				LINEAR_OAUTH_CLIENT_ID: Option.none(),
				CHAT_CONNECTOR_OUTBOUND_CONFIG: new Map(),
			},
			linearSecret: Option.none(),
		}
		for (const [id, capability] of [
			[LINEAR_ID, "linear_delivery"],
			[DISCORD_ID, "chat_delivery"],
			[HAZEL_ID, "chat_delivery"],
		] as const) {
			const res = await run(
				"manage_alert_destination",
				{ action: "test", destination: id },
				unboundSeen,
			)
			expect(res._tag).toBe("Failure")
			if (res._tag === "Failure") {
				expect(res.failure._tag).toBe("@maple/mcp/errors/McpUnavailableError")
				if (res.failure._tag === "@maple/mcp/errors/McpUnavailableError") {
					expect(res.failure.capability).toBe(capability)
				}
			}
		}
		expect(unboundSeen.testedDestinationIds).toEqual([])

		// Slack uses per-workspace OAuth tokens (no deployment outbound config required), so it still runs.
		await ok("manage_alert_destination", { action: "test", destination: SLACK_ID }, unboundSeen)
		expect(unboundSeen.testedDestinationIds).toEqual([SLACK_ID])

		// When Linear & Discord deployment secrets ARE bound, both proceed to `testDestination`.
		const boundSeen: Seen = {
			destinations,
			testedDestinationIds: [],
			env: {
				LINEAR_OAUTH_CLIENT_ID: Option.some("lin-client-id"),
				CHAT_CONNECTOR_OUTBOUND_CONFIG: new Map([["MAPLE_DISCORD_BOT_TOKEN", "bot-tok"]]),
			},
			linearSecret: Option.some(Redacted.make("lin-secret")),
		}
		await ok("manage_alert_destination", { action: "test", destination: LINEAR_ID }, boundSeen)
		await ok("manage_alert_destination", { action: "test", destination: DISCORD_ID }, boundSeen)
		expect(boundSeen.testedDestinationIds).toEqual([LINEAR_ID, DISCORD_ID])
	})
})
