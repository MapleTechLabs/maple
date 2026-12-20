/**
 * SEP-3415 (`io.modelcontextprotocol/events`) wire types, error codes, opaque cursor codec,
 * and Maple's catalog of pollable observability event types.
 */
import { Number as Num, Option, Schema, String as Str } from "effect"

/** Extension identifier advertised in `server/discover` `capabilities.extensions`. */
export const MCP_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events"

/** Capability object advertised under `capabilities.extensions[MCP_EVENTS_EXTENSION_ID]`. */
export const MCP_EVENTS_CAPABILITY = { listChanged: false } as const

/** JSON-RPC / SEP-3415 error codes used by the events extension. */
export const MCP_EVENTS_ERROR_CODES = {
	invalidParams: -32602,
	internalError: -32603,
	headerMismatch: -32020,
	notFound: -32023,
	forbidden: -32024,
	resourceExhausted: -32025,
	unsupported: -32026,
	callbackError: -32027,
} as const

export type McpEventDeliveryMode = "poll" | "push" | "webhook"

export const MCP_EVENT_NAMES = [
	"alert.triggered",
	"alert.resolved",
	"error_issue.created",
	"error_issue.regressed",
	"deployment.recorded",
] as const

export type McpEventName = (typeof MCP_EVENT_NAMES)[number]

export interface McpEventTypeDescriptor {
	readonly name: McpEventName
	readonly title: string
	readonly description: string
	readonly delivery: readonly [McpEventDeliveryMode, ...Array<McpEventDeliveryMode>]
	readonly inputSchema: {
		readonly $schema: string
		readonly type: "object"
		readonly properties: Readonly<Record<string, unknown>>
		readonly additionalProperties: false
	}
	readonly payloadSchema: {
		readonly $schema: string
		readonly type: "object"
		readonly properties: Readonly<Record<string, unknown>>
		readonly required: ReadonlyArray<string>
		readonly additionalProperties: false
	}
}

export interface McpEventOccurrence {
	readonly eventId: string
	readonly name: McpEventName
	readonly timestamp: string
	readonly data: Readonly<Record<string, unknown>>
}

const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema"

const ALERT_INPUT_SCHEMA = {
	$schema: JSON_SCHEMA_2020_12,
	type: "object" as const,
	properties: {
		severity: {
			type: "string",
			enum: ["info", "warning", "critical"],
			description: "Only return incidents with this severity.",
		},
		rule_id: {
			type: "string",
			minLength: 1,
			description: "Only return incidents opened by this alert rule id.",
		},
		service: {
			type: "string",
			minLength: 1,
			description: "Only return incidents matching this service name.",
		},
	},
	additionalProperties: false as const,
}

const ERROR_ISSUE_INPUT_SCHEMA = {
	$schema: JSON_SCHEMA_2020_12,
	type: "object" as const,
	properties: {
		service: {
			type: "string",
			minLength: 1,
			description: "Only return issues for this service name.",
		},
		severity: {
			type: "string",
			enum: ["critical", "high", "medium", "low"],
			description: "Only return issues with this triage severity.",
		},
		kind: {
			type: "string",
			enum: ["error", "alert", "integration"],
			description: "Only return issues of this kind.",
		},
	},
	additionalProperties: false as const,
}

const DEPLOYMENT_INPUT_SCHEMA = {
	$schema: JSON_SCHEMA_2020_12,
	type: "object" as const,
	properties: {
		stack: {
			type: "string",
			minLength: 1,
			description: "Only return deployments for this stack.",
		},
		stage: {
			type: "string",
			minLength: 1,
			description: "Only return deployments for this stage.",
		},
		environment: {
			type: "string",
			minLength: 1,
			description: "Only return deployments targeting this environment.",
		},
		service: {
			type: "string",
			minLength: 1,
			description: "Only return deployments that include this service.",
		},
		outcome: {
			type: "string",
			enum: ["succeeded", "failed"],
			description: "Only return deployments with this outcome.",
		},
	},
	additionalProperties: false as const,
}

export const MAPLE_MCP_EVENT_TYPES: ReadonlyArray<McpEventTypeDescriptor> = [
	{
		name: "alert.triggered",
		title: "Alert Triggered",
		description: "Fires when an alert rule breaches its threshold and opens an alert incident.",
		delivery: ["poll"],
		inputSchema: ALERT_INPUT_SCHEMA,
		payloadSchema: {
			$schema: JSON_SCHEMA_2020_12,
			type: "object",
			properties: {
				incidentId: { type: "string" },
				ruleId: { type: "string" },
				ruleName: { type: "string" },
				severity: { type: "string" },
				signalType: { type: "string" },
				status: { type: "string" },
				comparator: { type: "string" },
				threshold: { type: "number" },
				observedValue: { type: ["number", "null"] },
				groupKey: { type: ["string", "null"] },
				groupLabel: { type: ["string", "null"] },
				service: { type: ["string", "null"] },
				environment: { type: ["string", "null"] },
				firstTriggeredAt: { type: "string", format: "date-time" },
				errorIssueId: { type: ["string", "null"] },
			},
			required: [
				"incidentId",
				"ruleId",
				"ruleName",
				"severity",
				"signalType",
				"status",
				"comparator",
				"threshold",
				"observedValue",
				"groupKey",
				"groupLabel",
				"service",
				"environment",
				"firstTriggeredAt",
				"errorIssueId",
			],
			additionalProperties: false,
		},
	},
	{
		name: "alert.resolved",
		title: "Alert Resolved",
		description: "Fires when an open alert incident resolves.",
		delivery: ["poll"],
		inputSchema: ALERT_INPUT_SCHEMA,
		payloadSchema: {
			$schema: JSON_SCHEMA_2020_12,
			type: "object",
			properties: {
				incidentId: { type: "string" },
				ruleId: { type: "string" },
				ruleName: { type: "string" },
				severity: { type: "string" },
				signalType: { type: "string" },
				groupKey: { type: ["string", "null"] },
				groupLabel: { type: ["string", "null"] },
				service: { type: ["string", "null"] },
				environment: { type: ["string", "null"] },
				firstTriggeredAt: { type: "string", format: "date-time" },
				resolvedAt: { type: "string", format: "date-time" },
				errorIssueId: { type: ["string", "null"] },
			},
			required: [
				"incidentId",
				"ruleId",
				"ruleName",
				"severity",
				"signalType",
				"groupKey",
				"groupLabel",
				"service",
				"environment",
				"firstTriggeredAt",
				"resolvedAt",
				"errorIssueId",
			],
			additionalProperties: false,
		},
	},
	{
		name: "error_issue.created",
		title: "Error Issue Created",
		description: "Fires when Maple detects a new error issue fingerprint for the organization.",
		delivery: ["poll"],
		inputSchema: ERROR_ISSUE_INPUT_SCHEMA,
		payloadSchema: {
			$schema: JSON_SCHEMA_2020_12,
			type: "object",
			properties: {
				issueId: { type: "string" },
				kind: { type: "string" },
				serviceName: { type: "string" },
				exceptionType: { type: "string" },
				exceptionMessage: { type: "string" },
				topFrame: { type: "string" },
				severity: { type: ["string", "null"] },
				workflowState: { type: "string" },
				priority: { type: "integer" },
				occurrenceCount: { type: "integer" },
				firstSeenAt: { type: "string", format: "date-time" },
			},
			required: [
				"issueId",
				"kind",
				"serviceName",
				"exceptionType",
				"exceptionMessage",
				"topFrame",
				"severity",
				"workflowState",
				"priority",
				"occurrenceCount",
				"firstSeenAt",
			],
			additionalProperties: false,
		},
	},
	{
		name: "error_issue.regressed",
		title: "Error Issue Regressed",
		description: "Fires when a previously resolved error issue starts occurring again.",
		delivery: ["poll"],
		inputSchema: ERROR_ISSUE_INPUT_SCHEMA,
		payloadSchema: {
			$schema: JSON_SCHEMA_2020_12,
			type: "object",
			properties: {
				issueId: { type: "string" },
				kind: { type: "string" },
				serviceName: { type: "string" },
				exceptionType: { type: "string" },
				exceptionMessage: { type: "string" },
				topFrame: { type: "string" },
				severity: { type: ["string", "null"] },
				workflowState: { type: "string" },
				fromState: { type: ["string", "null"] },
				toState: { type: ["string", "null"] },
				priority: { type: "integer" },
				occurrenceCount: { type: "integer" },
				lastSeenAt: { type: "string", format: "date-time" },
			},
			required: [
				"issueId",
				"kind",
				"serviceName",
				"exceptionType",
				"exceptionMessage",
				"topFrame",
				"severity",
				"workflowState",
				"fromState",
				"toState",
				"priority",
				"occurrenceCount",
				"lastSeenAt",
			],
			additionalProperties: false,
		},
	},
	{
		name: "deployment.recorded",
		title: "Deployment Recorded",
		description: "Fires when a deployment record is ingested for the organization.",
		delivery: ["poll"],
		inputSchema: DEPLOYMENT_INPUT_SCHEMA,
		payloadSchema: {
			$schema: JSON_SCHEMA_2020_12,
			type: "object",
			properties: {
				deploymentId: { type: "string" },
				stack: { type: "string" },
				stage: { type: "string" },
				environment: { type: ["string", "null"] },
				release: { type: ["string", "null"] },
				services: { type: "array", items: { type: "string" } },
				outcome: { type: "string" },
				actor: { type: ["string", "null"] },
				ciUrl: { type: ["string", "null"] },
				resourceCount: { type: "integer" },
				edgeCount: { type: "integer" },
				startedAt: { type: ["string", "null"], format: "date-time" },
				finishedAt: { type: "string", format: "date-time" },
			},
			required: [
				"deploymentId",
				"stack",
				"stage",
				"environment",
				"release",
				"services",
				"outcome",
				"actor",
				"ciUrl",
				"resourceCount",
				"edgeCount",
				"startedAt",
				"finishedAt",
			],
			additionalProperties: false,
		},
	},
]

const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

export const AlertEventArgumentsSchema = Schema.Struct({
	severity: Schema.optionalKey(Schema.Literals(["info", "warning", "critical"])),
	rule_id: Schema.optionalKey(NonEmptyString),
	service: Schema.optionalKey(NonEmptyString),
})

export const ErrorIssueEventArgumentsSchema = Schema.Struct({
	service: Schema.optionalKey(NonEmptyString),
	severity: Schema.optionalKey(Schema.Literals(["critical", "high", "medium", "low"])),
	kind: Schema.optionalKey(Schema.Literals(["error", "alert", "integration"])),
})

export const DeploymentEventArgumentsSchema = Schema.Struct({
	stack: Schema.optionalKey(NonEmptyString),
	stage: Schema.optionalKey(NonEmptyString),
	environment: Schema.optionalKey(NonEmptyString),
	service: Schema.optionalKey(NonEmptyString),
	outcome: Schema.optionalKey(Schema.Literals(["succeeded", "failed"])),
})

export const ListEventsParamsSchema = Schema.Struct({
	cursor: Schema.optionalKey(Schema.String),
	_meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

export const PollEventsParamsSchema = Schema.Struct({
	name: NonEmptyString,
	arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
	maxAgeMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
	maxEvents: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	_meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

export const NamedEventParamsSchema = Schema.Struct({
	name: NonEmptyString,
	_meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

export const UnsubscribeEventsParamsSchema = Schema.Struct({
	subscriptionId: NonEmptyString,
	_meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})

const CursorPayloadSchema = Schema.Struct({
	v: Schema.Literal(1),
	e: Schema.String,
	t: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	i: Schema.String,
})

const CursorJsonCodec = Schema.fromJsonString(CursorPayloadSchema)
const encodeCursorJson = Schema.encodeSync(CursorJsonCodec)
const decodeCursorJson = Schema.decodeUnknownOption(CursorJsonCodec)

export interface DecodedEventCursor {
	readonly eventName: string
	readonly timestampMs: number
	readonly rowId: string
}

const encodeBase64Url = (text: string): string => {
	const bytes = new TextEncoder().encode(text)
	let binary = ""
	for (const byte of bytes) binary = `${binary}${String.fromCharCode(byte)}`
	return Str.replace(/=+$/, "")(Str.replace(/\//g, "_")(Str.replace(/\+/g, "-")(btoa(binary))))
}

const decodeBase64Url = (token: string): Option.Option<string> => {
	if (token.length === 0 || !/^[A-Za-z0-9_-]+$/.test(token)) return Option.none()
	const padded = Str.replace(/_/g, "/")(Str.replace(/-/g, "+")(token))
	const mod = Num.remainder(padded.length, 4)
	if (mod === 1) return Option.none()
	const normalized = mod === 0 ? padded : `${padded}${Str.repeat(Num.subtract(4, mod))("=")}`
	return Option.liftThrowable(() => {
		const binary = atob(normalized)
		const bytes = new Uint8Array(binary.length)
		for (let idx = 0; idx < binary.length; idx = Num.increment(idx)) {
			bytes[idx] = Option.getOrElse(Str.charCodeAt(idx)(binary), () => 0)
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
	})()
}

export const encodeEventCursor = (cursor: DecodedEventCursor): string =>
	encodeBase64Url(
		encodeCursorJson({
			v: 1,
			e: cursor.eventName,
			t: Math.floor(cursor.timestampMs),
			i: cursor.rowId,
		}),
	)

export const decodeEventCursor = (
	token: string,
	expectedEventName: string,
): Option.Option<DecodedEventCursor> =>
	Option.flatMap(decodeBase64Url(token), (json) =>
		Option.flatMap(decodeCursorJson(json), (decoded) =>
			decoded.e === expectedEventName
				? Option.some({
						eventName: decoded.e,
						timestampMs: decoded.t,
						rowId: decoded.i,
					})
				: Option.none(),
		),
	)
