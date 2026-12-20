/**
 * SEP-3415 (`io.modelcontextprotocol/events`) request handler for Maple's stateless MCP transport.
 *
 * Implements `events/list` and `events/poll` over Postgres (`McpEventsService`), and returns
 * spec-defined `-32026` (`UNSUPPORTED`) errors for webhook/push delivery modes until those are added.
 */
import {
	McpEventsService,
	type AlertResolvedEventItem,
	type AlertTriggeredEventItem,
	type DeploymentRecordedEventItem,
	type ErrorIssueEventItem,
	type McpEventPollPosition,
	type McpEventsStorageError,
} from "@maple/backend/services/mcp/McpEventsService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import type { TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { AlertRuleId } from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
} from "effect"
import { flagsInTime } from "../server"
import {
	AlertEventArgumentsSchema,
	DeploymentEventArgumentsSchema,
	ErrorIssueEventArgumentsSchema,
	ListEventsParamsSchema,
	MAPLE_MCP_EVENT_TYPES,
	MCP_EVENT_NAMES,
	MCP_EVENTS_ERROR_CODES,
	NamedEventParamsSchema,
	PollEventsParamsSchema,
	UnsubscribeEventsParamsSchema,
	decodeEventCursor,
	encodeEventCursor,
	type McpEventName,
	type McpEventOccurrence,
} from "./protocol"

const DEFAULT_MAX_EVENTS = 50
const MAX_EVENTS_PER_POLL = 100
const DEFAULT_NEXT_POLL_MS = Duration.toMillis(Duration.seconds(15))
/** Server-side cap on cursor replay lookback so stale cursors cannot trigger unbounded table scans. */
export const MAX_EVENT_REPLAY_AGE_MS = Duration.toMillis(Duration.days(7))

const MCP_EVENTS_METHODS: ReadonlySet<string> = new Set([
	"events/list",
	"events/poll",
	"events/subscribe",
	"events/unsubscribe",
	"events/stream",
])

export const isMcpEventsMethod = (method: string): boolean => MCP_EVENTS_METHODS.has(method)

const EVENT_NAMES_SET: ReadonlySet<string> = new Set(MCP_EVENT_NAMES)
const isKnownEventName = (name: string): name is McpEventName => EVENT_NAMES_SET.has(name)

export interface McpEventsJsonRpcError {
	readonly _tag: "Error"
	readonly status?: number | undefined
	readonly code: number
	readonly message: string
	readonly data?: unknown
}

export interface McpEventsJsonRpcResult {
	readonly _tag: "Result"
	readonly value: unknown
}

export type McpEventsResponse = McpEventsJsonRpcResult | McpEventsJsonRpcError

export interface McpEventsServerInfo {
	readonly name: string
	readonly version: string
}

export interface McpEventsHandlerApi {
	readonly handle: (options: {
		readonly method: string
		readonly params: unknown
		readonly tenant: TenantContext
		readonly serverInfo: McpEventsServerInfo
	}) => Effect.Effect<McpEventsResponse>
}

const decodeListParams = Schema.decodeUnknownOption(ListEventsParamsSchema)
const decodePollParams = Schema.decodeUnknownOption(PollEventsParamsSchema)
const decodeNamedEventParams = Schema.decodeUnknownOption(NamedEventParamsSchema)
const decodeUnsubscribeParams = Schema.decodeUnknownOption(UnsubscribeEventsParamsSchema)

const strictDecodeOptions = { onExcessProperty: "error" as const }
const decodeAlertArgs = Schema.decodeUnknownOption(AlertEventArgumentsSchema)
const decodeErrorIssueArgs = Schema.decodeUnknownOption(ErrorIssueEventArgumentsSchema)
const decodeDeploymentArgs = Schema.decodeUnknownOption(DeploymentEventArgumentsSchema)
const decodeAlertRuleId = Schema.decodeUnknownOption(AlertRuleId)

const isoOfMillis = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

const err = (code: number, message: string, data?: unknown): McpEventsJsonRpcError => ({
	_tag: "Error",
	code,
	message,
	...Option.match(Option.fromUndefinedOr(data), { onNone: () => undefined, onSome: (data) => ({ data }) }),
})

const notFoundEvent = (name: string): McpEventsJsonRpcError =>
	err(MCP_EVENTS_ERROR_CODES.notFound, `Unknown event type '${name}'`, { kind: "event" })

const forbiddenEvent = (name: string): McpEventsJsonRpcError =>
	err(
		MCP_EVENTS_ERROR_CODES.forbidden,
		`Caller lacks 'telemetry:read' permission required for event '${name}'`,
	)

const unsupportedDelivery = (mode: "webhook" | "push"): McpEventsJsonRpcError =>
	err(
		MCP_EVENTS_ERROR_CODES.unsupported,
		`Delivery mode '${mode}' is not supported; use 'poll' via events/poll`,
		{ feature: "delivery", value: mode },
	)

const serverInfoMeta = (serverInfo: McpEventsServerInfo) => ({
	"io.modelcontextprotocol/serverInfo": {
		name: serverInfo.name,
		version: serverInfo.version,
	},
})

const toAlertTriggeredOccurrence = (item: AlertTriggeredEventItem): McpEventOccurrence => ({
	eventId: item.eventId,
	name: "alert.triggered",
	timestamp: isoOfMillis(item.timestampMs),
	data: {
		incidentId: item.incidentId,
		ruleId: item.ruleId,
		ruleName: item.ruleName,
		severity: item.severity,
		signalType: item.signalType,
		status: item.status,
		comparator: item.comparator,
		threshold: item.threshold,
		observedValue: item.observedValue,
		groupKey: item.groupKey,
		groupLabel: item.groupLabel,
		service: item.labels?.service ?? null,
		environment: item.labels?.environment ?? null,
		firstTriggeredAt: isoOfMillis(item.firstTriggeredAtMs),
		errorIssueId: item.errorIssueId,
	},
})

const toAlertResolvedOccurrence = (item: AlertResolvedEventItem): McpEventOccurrence => ({
	eventId: item.eventId,
	name: "alert.resolved",
	timestamp: isoOfMillis(item.timestampMs),
	data: {
		incidentId: item.incidentId,
		ruleId: item.ruleId,
		ruleName: item.ruleName,
		severity: item.severity,
		signalType: item.signalType,
		groupKey: item.groupKey,
		groupLabel: item.groupLabel,
		service: item.labels?.service ?? null,
		environment: item.labels?.environment ?? null,
		firstTriggeredAt: isoOfMillis(item.firstTriggeredAtMs),
		resolvedAt: isoOfMillis(item.resolvedAtMs),
		errorIssueId: item.errorIssueId,
	},
})

const toErrorIssueCreatedOccurrence = (item: ErrorIssueEventItem): McpEventOccurrence => ({
	eventId: item.eventId,
	name: "error_issue.created",
	timestamp: isoOfMillis(item.timestampMs),
	data: {
		issueId: item.issueId,
		kind: item.kind,
		serviceName: item.serviceName,
		exceptionType: item.exceptionType,
		exceptionMessage: item.exceptionMessage,
		topFrame: item.topFrame,
		severity: item.severity,
		workflowState: item.workflowState,
		priority: item.priority,
		occurrenceCount: item.occurrenceCount,
		firstSeenAt: isoOfMillis(item.firstSeenAtMs),
	},
})

const toErrorIssueRegressedOccurrence = (item: ErrorIssueEventItem): McpEventOccurrence => ({
	eventId: item.eventId,
	name: "error_issue.regressed",
	timestamp: isoOfMillis(item.timestampMs),
	data: {
		issueId: item.issueId,
		kind: item.kind,
		serviceName: item.serviceName,
		exceptionType: item.exceptionType,
		exceptionMessage: item.exceptionMessage,
		topFrame: item.topFrame,
		severity: item.severity,
		workflowState: item.workflowState,
		fromState: item.fromState,
		toState: item.toState,
		priority: item.priority,
		occurrenceCount: item.occurrenceCount,
		lastSeenAt: isoOfMillis(item.lastSeenAtMs),
	},
})

const toDeploymentRecordedOccurrence = (item: DeploymentRecordedEventItem): McpEventOccurrence => ({
	eventId: item.eventId,
	name: "deployment.recorded",
	timestamp: isoOfMillis(item.timestampMs),
	data: {
		deploymentId: item.deploymentId,
		stack: item.stack,
		stage: item.stage,
		environment: item.environment,
		release: item.release,
		services: item.services,
		outcome: item.outcome,
		actor: item.actor,
		ciUrl: item.ciUrl,
		resourceCount: item.resourceCount,
		edgeCount: item.edgeCount,
		startedAt: item.startedAtMs === null ? null : isoOfMillis(item.startedAtMs),
		finishedAt: isoOfMillis(item.finishedAtMs),
	},
})

/** Computes the effective query window and whether replay had to skip past the caller's cursor. */
const resolvePollWindow = (
	now: number,
	cursorMs: number,
	cursorRowId: string,
	maxAgeMs: number | undefined,
): { readonly position: McpEventPollPosition; readonly truncated: boolean } => {
	const effectiveMaxAgeMs =
		maxAgeMs === undefined
			? MAX_EVENT_REPLAY_AGE_MS
			: Num.ReducerMin.combine(maxAgeMs, MAX_EVENT_REPLAY_AGE_MS)
	const floorMs = Num.ReducerMax.combine(0, Num.subtract(now, effectiveMaxAgeMs))
	if (cursorMs < floorMs) {
		return {
			position: { afterMs: floorMs, afterId: "", inclusive: true },
			truncated: true,
		}
	}
	return {
		position: { afterMs: cursorMs, afterId: cursorRowId, inclusive: false },
		truncated: false,
	}
}

export class McpEventsHandler extends Context.Service<McpEventsHandler, McpEventsHandlerApi>()(
	"@maple/ai/mcp/events/McpEventsHandler",
	{
		make: Effect.gen(function* () {
			const eventsService = yield* McpEventsService
			const featureFlags = yield* OrganizationFeatureFlagsService

			const deploymentsEnabled = (tenant: TenantContext) =>
				Effect.map(
					flagsInTime(featureFlags, tenant.orgId),
					(flags) => Option.isSome(flags) && flags.value.deployments,
				)

			const canReadTelemetry = (tenant: TenantContext): boolean =>
				Policy.can(tenant.permissions, "telemetry:read")

			const handleList = Effect.fn("McpEventsHandler.list")(function* (
				params: unknown,
				tenant: TenantContext,
				serverInfo: McpEventsServerInfo,
			) {
				const decoded = decodeListParams(params ?? {})
				if (Option.isNone(decoded)) {
					return err(MCP_EVENTS_ERROR_CODES.invalidParams, "Invalid events/list parameters")
				}
				if (decoded.value.cursor !== undefined) {
					return err(MCP_EVENTS_ERROR_CODES.invalidParams, "Unsupported pagination cursor")
				}
				if (!canReadTelemetry(tenant)) {
					return {
						_tag: "Result" as const,
						value: {
							_meta: serverInfoMeta(serverInfo),
							resultType: "complete",
							ttlMs: 0,
							cacheScope: "private",
							events: [],
						},
					}
				}
				const includeDeployments = yield* deploymentsEnabled(tenant)
				const events = includeDeployments
					? MAPLE_MCP_EVENT_TYPES
					: Arr.filter(MAPLE_MCP_EVENT_TYPES, (item) => item.name !== "deployment.recorded")
				return {
					_tag: "Result" as const,
					value: {
						_meta: serverInfoMeta(serverInfo),
						resultType: "complete",
						ttlMs: 0,
						cacheScope: "private",
						events,
					},
				}
			})

			const handlePoll = Effect.fn("McpEventsHandler.poll")(function* (
				params: unknown,
				tenant: TenantContext,
				serverInfo: McpEventsServerInfo,
			) {
				const decoded = decodePollParams(params)
				if (Option.isNone(decoded)) {
					return err(MCP_EVENTS_ERROR_CODES.invalidParams, "Invalid events/poll parameters")
				}
				const { name, arguments: rawArgs, cursor, maxAgeMs, maxEvents } = decoded.value
				if (!isKnownEventName(name)) {
					return notFoundEvent(name)
				}
				if (!canReadTelemetry(tenant)) {
					return forbiddenEvent(name)
				}
				if (name === "deployment.recorded" && !(yield* deploymentsEnabled(tenant))) {
					return notFoundEvent(name)
				}

				const args = rawArgs ?? {}
				const limit = Num.ReducerMin.combine(maxEvents ?? DEFAULT_MAX_EVENTS, MAX_EVENTS_PER_POLL)

				interface PollPageResult {
					readonly hasMore: boolean
					readonly last: Option.Option<{ readonly timestampMs: number; readonly rowId: string }>
					readonly events: ReadonlyArray<McpEventOccurrence>
				}
				type PollQueryFn = (
					position: McpEventPollPosition,
				) => Effect.Effect<PollPageResult, McpEventsStorageError>

				// Validate event-specific filter arguments before querying or anchoring a cursor so
				// invalid filters fail immediately on the initial `cursor: null` poll too.
				const runQuery: Option.Option<PollQueryFn> = (() => {
					switch (name) {
						case "alert.triggered": {
							const parsed = decodeAlertArgs(args, strictDecodeOptions)
							if (Option.isNone(parsed)) return Option.none()
							const ruleId =
								parsed.value.rule_id === undefined
									? Option.some(undefined)
									: decodeAlertRuleId(parsed.value.rule_id)
							if (Option.isNone(ruleId)) return Option.none()
							const filter = {
								severity: parsed.value.severity,
								ruleId: ruleId.value,
								service: parsed.value.service,
							}
							return Option.some((position: McpEventPollPosition) =>
								eventsService.pollAlertTriggered(tenant.orgId, position, limit, filter).pipe(
									Effect.map((page) => ({
										hasMore: page.hasMore,
										last: Arr.last(page.items),
										events: Arr.map(page.items, toAlertTriggeredOccurrence),
									})),
								),
							)
						}
						case "alert.resolved": {
							const parsed = decodeAlertArgs(args, strictDecodeOptions)
							if (Option.isNone(parsed)) return Option.none()
							const ruleId =
								parsed.value.rule_id === undefined
									? Option.some(undefined)
									: decodeAlertRuleId(parsed.value.rule_id)
							if (Option.isNone(ruleId)) return Option.none()
							const filter = {
								severity: parsed.value.severity,
								ruleId: ruleId.value,
								service: parsed.value.service,
							}
							return Option.some((position: McpEventPollPosition) =>
								eventsService.pollAlertResolved(tenant.orgId, position, limit, filter).pipe(
									Effect.map((page) => ({
										hasMore: page.hasMore,
										last: Arr.last(page.items),
										events: Arr.map(page.items, toAlertResolvedOccurrence),
									})),
								),
							)
						}
						case "error_issue.created": {
							const parsed = decodeErrorIssueArgs(args, strictDecodeOptions)
							if (Option.isNone(parsed)) return Option.none()
							const filter = {
								service: parsed.value.service,
								severity: parsed.value.severity,
								kind: parsed.value.kind,
							}
							return Option.some((position: McpEventPollPosition) =>
								eventsService
									.pollErrorIssueEvents(tenant.orgId, "created", position, limit, filter)
									.pipe(
										Effect.map((page) => ({
											hasMore: page.hasMore,
											last: Arr.last(page.items),
											events: Arr.map(page.items, toErrorIssueCreatedOccurrence),
										})),
									),
							)
						}
						case "error_issue.regressed": {
							const parsed = decodeErrorIssueArgs(args, strictDecodeOptions)
							if (Option.isNone(parsed)) return Option.none()
							const filter = {
								service: parsed.value.service,
								severity: parsed.value.severity,
								kind: parsed.value.kind,
							}
							return Option.some((position: McpEventPollPosition) =>
								eventsService
									.pollErrorIssueEvents(tenant.orgId, "regression", position, limit, filter)
									.pipe(
										Effect.map((page) => ({
											hasMore: page.hasMore,
											last: Arr.last(page.items),
											events: Arr.map(page.items, toErrorIssueRegressedOccurrence),
										})),
									),
							)
						}
						case "deployment.recorded": {
							const parsed = decodeDeploymentArgs(args, strictDecodeOptions)
							if (Option.isNone(parsed)) return Option.none()
							const filter = {
								stack: parsed.value.stack,
								stage: parsed.value.stage,
								environment: parsed.value.environment,
								service: parsed.value.service,
								outcome: parsed.value.outcome,
							}
							return Option.some((position: McpEventPollPosition) =>
								eventsService.pollDeployments(tenant.orgId, position, limit, filter).pipe(
									Effect.map((page) => ({
										hasMore: page.hasMore,
										last: Arr.last(page.items),
										events: Arr.map(page.items, toDeploymentRecordedOccurrence),
									})),
								),
							)
						}
					}
				})()

				if (Option.isNone(runQuery)) {
					return err(
						MCP_EVENTS_ERROR_CODES.invalidParams,
						`Invalid filter arguments for event '${name}'`,
					)
				}

				const now = yield* Clock.currentTimeMillis
				if (cursor === undefined || cursor === null) {
					return {
						_tag: "Result" as const,
						value: {
							_meta: serverInfoMeta(serverInfo),
							resultType: "complete",
							events: [],
							cursor: encodeEventCursor({ eventName: name, timestampMs: now, rowId: "" }),
							truncated: false,
							hasMore: false,
							nextPollMs: DEFAULT_NEXT_POLL_MS,
						},
					}
				}

				const decodedCursor = decodeEventCursor(cursor, name)
				if (Option.isNone(decodedCursor)) {
					return err(MCP_EVENTS_ERROR_CODES.invalidParams, `Invalid cursor for event '${name}'`)
				}

				const { position, truncated } = resolvePollWindow(
					now,
					decodedCursor.value.timestampMs,
					decodedCursor.value.rowId,
					maxAgeMs,
				)

				return yield* runQuery.value(position).pipe(
					Effect.map((page) => {
						const nextCursor = Option.match(page.last, {
							onSome: (item) =>
								encodeEventCursor({
									eventName: name,
									timestampMs: item.timestampMs,
									rowId: item.rowId,
								}),
							// When nothing matched, advance past any truncated floor so the next poll
							// does not report `truncated: true` again.
							onNone: () =>
								truncated
									? encodeEventCursor({ eventName: name, timestampMs: now, rowId: "" })
									: cursor,
						})
						return {
							_tag: "Result" as const,
							value: {
								_meta: serverInfoMeta(serverInfo),
								resultType: "complete",
								events: page.events,
								cursor: nextCursor,
								truncated,
								hasMore: page.hasMore,
								nextPollMs: page.hasMore ? 0 : DEFAULT_NEXT_POLL_MS,
							},
						}
					}),
					Effect.catchTag("@maple/backend/services/mcp/McpEventsStorageError", (error) =>
						Effect.logError("MCP events poll failed", error).pipe(
							Effect.as(
								err(
									MCP_EVENTS_ERROR_CODES.internalError,
									"Events are temporarily unavailable; retry with backoff.",
								),
							),
						),
					),
				)
			})

			const handleUnsupportedMode = Effect.fn("McpEventsHandler.unsupportedMode")(function* (
				method: "events/subscribe" | "events/stream" | "events/unsubscribe",
				params: unknown,
				tenant: TenantContext,
			) {
				if (method === "events/unsubscribe") {
					const decoded = decodeUnsubscribeParams(params)
					if (Option.isNone(decoded)) {
						return err(
							MCP_EVENTS_ERROR_CODES.invalidParams,
							"Invalid events/unsubscribe parameters",
						)
					}
					return unsupportedDelivery("webhook")
				}
				const decoded = decodeNamedEventParams(params)
				if (Option.isNone(decoded)) {
					return err(MCP_EVENTS_ERROR_CODES.invalidParams, `Invalid ${method} parameters`)
				}
				const name = decoded.value.name
				if (!isKnownEventName(name)) {
					return notFoundEvent(name)
				}
				if (!canReadTelemetry(tenant)) {
					return forbiddenEvent(name)
				}
				if (name === "deployment.recorded" && !(yield* deploymentsEnabled(tenant))) {
					return notFoundEvent(name)
				}
				return unsupportedDelivery(method === "events/subscribe" ? "webhook" : "push")
			})

			const handle: McpEventsHandlerApi["handle"] = ({ method, params, tenant, serverInfo }) => {
				switch (method) {
					case "events/list":
						return handleList(params, tenant, serverInfo)
					case "events/poll":
						return handlePoll(params, tenant, serverInfo)
					case "events/subscribe":
					case "events/stream":
					case "events/unsubscribe":
						return handleUnsupportedMode(method, params, tenant)
					default:
						return Effect.succeed(
							err(MCP_EVENTS_ERROR_CODES.unsupported, `Unsupported events method '${method}'`),
						)
				}
			}

			return { handle } satisfies McpEventsHandlerApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(McpEventsService.layer))
}
