import { createHash } from "node:crypto"
import {
	canonicalJson,
	defineSignalFields,
	type JsonValue,
	type NormalizedSignal,
	type SignalFieldCatalogEntry,
	type SignalScalar,
	type SignalSourceDefinition,
} from "@maple/eventing-core"
import {
	Number as Num,
	BigInt as Big,
	DateTime,
	Effect,
	Option,
	Result,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { OtlpFieldError, spanIdHex, traceIdHex, type AnyValue, type KeyValue } from "../otlp/encode"

const NumberOrString = Schema.Union([Schema.String, Schema.Number])
const AnyValueSchema: Schema.Codec<AnyValue> = Schema.suspend(() =>
	Schema.Struct({
		stringValue: Schema.optionalKey(Schema.String),
		boolValue: Schema.optionalKey(Schema.Boolean),
		intValue: Schema.optionalKey(NumberOrString),
		// Proto3 JSON may carry doubles as strings, as the warehouse encoder accepts.
		doubleValue: Schema.optionalKey(NumberOrString),
		bytesValue: Schema.optionalKey(Schema.String),
		value: Schema.optionalKey(Schema.String),
		arrayValue: Schema.optionalKey(
			Schema.Struct({ values: Schema.optionalKey(Schema.Array(AnyValueSchema)) }),
		),
		kvlistValue: Schema.optionalKey(
			Schema.Struct({ values: Schema.optionalKey(Schema.Array(KeyValueSchema)) }),
		),
	}),
)
const KeyValueSchema: Schema.Codec<KeyValue> = Schema.suspend(() =>
	Schema.Struct({
		key: Schema.optionalKey(Schema.String),
		value: Schema.optionalKey(AnyValueSchema),
	}),
)
const AttributesSchema = Schema.optionalKey(Schema.Array(KeyValueSchema))
const ScopeSchema = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	version: Schema.optionalKey(Schema.String),
	attributes: AttributesSchema,
})
const LogRecordSchema = Schema.Struct({
	timeUnixNano: Schema.optionalKey(NumberOrString),
	observedTimeUnixNano: Schema.optionalKey(NumberOrString),
	severityNumber: Schema.optionalKey(Schema.Number),
	severityText: Schema.optionalKey(Schema.String),
	eventName: Schema.optionalKey(Schema.String),
	body: Schema.optionalKey(AnyValueSchema),
	attributes: AttributesSchema,
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
})
type OtlpLogRecord = typeof LogRecordSchema.Type
const LogsRequestSchema = Schema.Struct({
	resourceLogs: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				resource: Schema.optionalKey(Schema.Struct({ attributes: AttributesSchema })),
				scopeLogs: Schema.optionalKey(
					Schema.Array(
						Schema.Struct({
							scope: Schema.optionalKey(ScopeSchema),
							logRecords: Schema.optionalKey(Schema.Array(LogRecordSchema)),
						}),
					),
				),
			}),
		),
	),
})
const isOtlpFieldError = Schema.is(OtlpFieldError)

const decodeLogsRequest = (request: unknown): Effect.Effect<typeof LogsRequestSchema.Type, OtlpFieldError> =>
	Schema.decodeEffect(LogsRequestSchema)(request ?? {}).pipe(
		Effect.mapError((error) => new OtlpFieldError({ message: `invalid OTLP logs: ${error.message}` })),
	)

const MAX_ATTRIBUTES = 256
const MAX_STRING_BYTES = Num.multiply(16, 1024)
const MAX_DATA_BYTES = Num.multiply(256, 1024)
const MAX_VALUE_DEPTH = 8
const MAX_VALUE_NODES = 1_024
const SENSITIVE_KEY =
	/(?:^|[._-])(authorization|cookie|password|passwd|secret|token|api[._-]?key)(?:$|[._-])/i

const allOperators = ["exists", "eq", "neq", "gt", "gte", "lt", "lte", "contains", "in"] as const
const equalityOperators = ["exists", "eq", "neq", "contains", "in"] as const

const catalog = (
	key: string,
	type: SignalScalar["type"],
	operators: SignalFieldCatalogEntry["operators"] = allOperators,
): SignalFieldCatalogEntry => ({
	field: { namespace: "signal", key, type },
	operators,
	sensitivity: "public",
	replay: "exact",
})

export const OTLP_LOG_SOURCE: SignalSourceDefinition = {
	sourceKind: "otel.log",
	fields: [
		catalog("event.name", "string", equalityOperators),
		catalog("severity.number", "int64"),
		catalog("severity.text", "string", equalityOperators),
		catalog("trace.id", "string", equalityOperators),
		catalog("span.id", "string", equalityOperators),
		catalog("time", "timestamp"),
		catalog("observed_time", "timestamp"),
		{
			field: { namespace: "body", key: "value" },
			types: ["string", "boolean", "int64", "float64"],
			operators: allOperators,
			sensitivity: "public",
			replay: "coerced",
		},
	],
	openFields: [
		{
			namespace: "resource",
			types: ["string", "boolean", "int64", "float64"],
			operators: allOperators,
			sensitivity: "public",
			replay: "coerced",
		},
		{
			namespace: "scope",
			types: ["string", "boolean", "int64", "float64"],
			operators: allOperators,
			sensitivity: "public",
			replay: "coerced",
		},
		{
			namespace: "attribute",
			types: ["string", "boolean", "int64", "float64"],
			operators: allOperators,
			sensitivity: "public",
			replay: "coerced",
		},
	],
}

interface ValueBudget {
	nodes: number
}

const assertStringBound = (value: string, label: string): string => {
	if (Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES)
		throw new OtlpFieldError({ message: `${label} exceeds ${MAX_STRING_BYTES} UTF-8 bytes` })
	return value
}

const int64 = (value: string | number, label: string): string => {
	if (typeof value === "number" && !Number.isSafeInteger(value))
		throw new OtlpFieldError({
			message: `${label} must encode int64 as a decimal string when outside safe integer range`,
		})
	const decimal = String(value)
	if (!/^-?(?:0|[1-9][0-9]*)$/.test(decimal))
		throw new OtlpFieldError({ message: `${label} is not an int64` })
	const parsed = BigInt(decimal)
	if (parsed < -(1n << 63n) || parsed > Big.decrement(1n << 63n))
		throw new OtlpFieldError({ message: `${label} is outside the int64 range` })
	return decimal
}

const anyValueScalar = (value: AnyValue | undefined, label: string): SignalScalar | null => {
	if (!value) return null
	if (value.stringValue !== undefined)
		return { type: "string", value: assertStringBound(value.stringValue, label) }
	if (value.boolValue !== undefined) return { type: "boolean", value: value.boolValue }
	if (value.intValue !== undefined) return { type: "int64", value: int64(value.intValue, label) }
	if (value.doubleValue !== undefined) {
		const double =
			typeof value.doubleValue === "number"
				? value.doubleValue
				: Str.trim(value.doubleValue) === ""
					? Number.NaN
					: Number(value.doubleValue)
		if (!Number.isFinite(double)) throw new OtlpFieldError({ message: `${label} must be finite` })
		return { type: "float64", value: double }
	}
	return null
}

const anyValueJson = (
	value: AnyValue | undefined,
	label: string,
	depth = 0,
	budget: ValueBudget = { nodes: 0 },
): JsonValue | null => {
	budget.nodes = Num.increment(budget.nodes)
	if (budget.nodes > MAX_VALUE_NODES)
		throw new OtlpFieldError({ message: `${label} exceeds value node limit` })
	if (depth > MAX_VALUE_DEPTH) throw new OtlpFieldError({ message: `${label} exceeds value depth limit` })
	const scalar = anyValueScalar(value, label)
	if (scalar) return scalar.value
	if (!value) return null
	if (value.bytesValue !== undefined) return assertStringBound(value.bytesValue, `${label}.bytesValue`)
	if (value.arrayValue !== undefined)
		return Arr.map(value.arrayValue.values ?? [], (item, index) =>
			anyValueJson(item, `${label}[${index}]`, Num.increment(depth), budget),
		)
	if (value.kvlistValue !== undefined) {
		const output = nullPrototypeRecord<JsonValue>()
		for (const [index, entry] of (value.kvlistValue.values ?? []).entries()) {
			const key = assertStringBound(entry.key ?? "", `${label}.key[${index}]`)
			if (key.length === 0 || SENSITIVE_KEY.test(key)) continue
			output[key] = anyValueJson(entry.value, `${label}.${key}`, Num.increment(depth), budget)
		}
		return output
	}
	return null
}

/** A record with no prototype, so untrusted keys like `__proto__` stay plain data. */
const nullPrototypeRecord = <V>(): Record<string, V> => {
	const record: Record<string, V> = {}
	Reflect.setPrototypeOf(record, null)
	return record
}

interface NormalizedAttributes {
	readonly scalars: ReadonlyArray<{ readonly key: string; readonly value: SignalScalar }>
	readonly data: Readonly<Record<string, JsonValue>>
}

const attributes = (values: readonly KeyValue[] | undefined, label: string): NormalizedAttributes => {
	if ((values?.length ?? 0) > MAX_ATTRIBUTES)
		throw new OtlpFieldError({ message: `${label} exceeds ${MAX_ATTRIBUTES} attributes` })
	const scalars = new Map<string, SignalScalar>()
	const data = nullPrototypeRecord<JsonValue>()
	for (const [index, entry] of (values ?? []).entries()) {
		const key = assertStringBound(entry.key ?? "", `${label}[${index}].key`)
		if (key.length === 0 || SENSITIVE_KEY.test(key)) continue
		const scalar = anyValueScalar(entry.value, `${label}.${key}`)
		if (scalar) scalars.set(key, scalar)
		data[key] = anyValueJson(entry.value, `${label}.${key}`)
	}
	return { scalars: Arr.map([...scalars], ([key, value]) => ({ key, value })), data }
}

const epochNanos = (value: string | number | undefined): bigint | null => {
	if (value === undefined || value === "" || value === 0 || value === "0") return null
	const parsed = Result.try(() => BigInt(value))
	return Result.isSuccess(parsed) && parsed.success >= 0 ? parsed.success : null
}

const nanosToTimestamp = (nanos: bigint): string => {
	const seconds = Big.divideUnsafe(nanos, 1_000_000_000n)
	const fraction = Big.remainder(nanos, 1_000_000_000n)
	const milliseconds = Num.multiply(Number(seconds), 1_000)
	const date = DateTime.make(milliseconds)
	if (Option.isNone(date))
		throw new OtlpFieldError({ message: "OTLP timestamp is outside the supported date range" })
	return `${Str.slice(0, 19)(DateTime.formatIso(date.value))}.${Str.padStart(9, "0")(fraction.toString())}Z`
}

const stringAttribute = (attrs: NormalizedAttributes, key: string): string | null => {
	const scalar = Option.getOrUndefined(Arr.findFirst(attrs.scalars, (entry) => entry.key === key))?.value
	return scalar?.type === "string" ? scalar.value : null
}

const trimOrNull = (value: string | null): string | null => (value === null ? null : Str.trim(value))

const boundedIdentity = (value: string, prefix: string): string =>
	value.length <= 256
		? value
		: `${prefix}:sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`

const sourceUri = (resource: NormalizedAttributes, record: NormalizedAttributes): string => {
	const explicit = trimOrNull(
		stringAttribute(record, "event.source") ?? stringAttribute(record, "cloudevents.source"),
	)
	if (explicit) return boundedIdentity(assertStringBound(explicit, "event source"), "urn:maple:source")
	const service = trimOrNull(stringAttribute(resource, "service.name"))
	const source = service
		? `urn:maple:source:otel:${encodeURIComponent(service)}`
		: "urn:maple:source:otel:local"
	return boundedIdentity(source, "urn:maple:source")
}

const sourceOccurrenceId = (record: NormalizedAttributes): string | null => {
	for (const key of ["event.id", "cloudevents.id"]) {
		const value = trimOrNull(stringAttribute(record, key))
		if (value) return boundedIdentity(value, "source")
	}
	return null
}

export interface OtlpRecoveryIdentity {
	readonly sourceKind: "otel.log"
	readonly source: string
	readonly tenantId: string
	readonly occurrenceId: string
	readonly occurredAt: string | null
}

const recoveryStringAttribute = (values: readonly KeyValue[] | undefined, key: string): string | null => {
	let value: string | null = null
	for (const entry of values ?? []) {
		if (entry.key !== key) continue
		if (typeof entry.value?.stringValue === "string") value = entry.value.stringValue
	}
	return value
}

const recoveryBoundedIdentity = (value: string, prefix: string): string | null =>
	Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES ? null : boundedIdentity(value, prefix)

const recoveryIdentity = (
	resourceAttributes: readonly KeyValue[] | undefined,
	log: OtlpLogRecord,
	tenantId: string,
): OtlpRecoveryIdentity | null => {
	let occurrenceId: string | null = null
	for (const key of ["event.id", "cloudevents.id"]) {
		const value = trimOrNull(recoveryStringAttribute(log.attributes, key))
		if (!value) continue
		occurrenceId = recoveryBoundedIdentity(value, "source")
		break
	}
	if (occurrenceId === null) return null

	const explicit = trimOrNull(
		recoveryStringAttribute(log.attributes, "event.source") ??
			recoveryStringAttribute(log.attributes, "cloudevents.source"),
	)
	let source: string | null
	if (explicit) source = recoveryBoundedIdentity(explicit, "urn:maple:source")
	else {
		const service = trimOrNull(recoveryStringAttribute(resourceAttributes, "service.name"))
		source = recoveryBoundedIdentity(
			service ? `urn:maple:source:otel:${encodeURIComponent(service)}` : "urn:maple:source:otel:local",
			"urn:maple:source",
		)
	}
	if (source === null) return null

	const occurredNanos = epochNanos(log.timeUnixNano) ?? epochNanos(log.observedTimeUnixNano)
	let occurredAt: string | null = null
	if (occurredNanos !== null) {
		const timestamp = Result.try(() => nanosToTimestamp(occurredNanos))
		if (Result.isSuccess(timestamp)) occurredAt = timestamp.success
		else if (!isOtlpFieldError(timestamp.failure)) throw timestamp.failure
	}
	return { sourceKind: "otel.log", source, tenantId, occurrenceId, occurredAt }
}

const derivedOccurrenceId = (input: JsonValue): string =>
	`derived:sha256:${createHash("sha256").update(canonicalJson(input)).digest("hex")}`

const normalizeLogRecord = (
	log: OtlpLogRecord,
	resource: NormalizedAttributes,
	scope: NormalizedAttributes,
	scopeInfo: typeof ScopeSchema.Type | undefined,
	tenantId: string,
): NormalizedSignal | null => {
	const record = attributes(log.attributes, "log.attributes")
	const occurredNanos = epochNanos(log.timeUnixNano) ?? epochNanos(log.observedTimeUnixNano)
	// OTLP permits both timestamps to be absent or zero. Such records still
	// belong in the warehouse, but cannot acquire a durable event identity.
	if (occurredNanos === null) return null
	const observedNanos = epochNanos(log.observedTimeUnixNano)
	const occurredAt = nanosToTimestamp(occurredNanos)
	const sourceObservedAt =
		observedNanos !== null && observedNanos > 0n ? nanosToTimestamp(observedNanos) : occurredAt
	const bodyScalar = anyValueScalar(log.body, "log.body")
	const traceId = traceIdHex(log.traceId, "logRecord.traceId")
	const spanId = spanIdHex(log.spanId, "logRecord.spanId")
	const data: JsonValue = {
		resource: resource.data,
		scope: {
			name: assertStringBound(scopeInfo?.name ?? "", "scope.name"),
			version: assertStringBound(scopeInfo?.version ?? "", "scope.version"),
			attributes: scope.data,
		},
		record: {
			eventName: assertStringBound(log.eventName ?? "", "log.eventName"),
			severityNumber: log.severityNumber ?? 0,
			severityText: assertStringBound(log.severityText ?? "", "log.severityText"),
			traceId,
			spanId,
			body: anyValueJson(log.body, "log.body"),
			attributes: record.data,
		},
	}
	if (Buffer.byteLength(canonicalJson(data), "utf8") > MAX_DATA_BYTES)
		throw new OtlpFieldError({ message: `normalized log event exceeds ${MAX_DATA_BYTES} UTF-8 bytes` })
	const source = sourceUri(resource, record)
	const occurrenceId = sourceOccurrenceId(record)
	const subject = stringAttribute(record, "event.subject") ?? stringAttribute(record, "cloudevents.subject")
	return {
		sourceKind: "otel.log",
		source,
		tenantId,
		occurrenceId:
			occurrenceId ?? derivedOccurrenceId({ source, occurredAt, signalKind: "otel.log", data }),
		identityQuality: occurrenceId === null ? "derived" : "source",
		occurredAt,
		observedAt: sourceObservedAt,
		subject,
		fields: defineSignalFields([
			...(log.eventName
				? [
						{
							field: {
								namespace: "signal" as const,
								key: "event.name",
								type: "string" as const,
							},
							value: { type: "string" as const, value: log.eventName },
						},
					]
				: []),
			{
				field: { namespace: "signal", key: "severity.number", type: "int64" },
				value: {
					type: "int64",
					value: int64(log.severityNumber ?? 0, "severity.number"),
				},
			},
			...(log.severityText
				? [
						{
							field: {
								namespace: "signal" as const,
								key: "severity.text",
								type: "string" as const,
							},
							value: { type: "string" as const, value: log.severityText },
						},
					]
				: []),
			...(traceId
				? [
						{
							field: {
								namespace: "signal" as const,
								key: "trace.id",
								type: "string" as const,
							},
							value: { type: "string" as const, value: traceId },
						},
					]
				: []),
			...(spanId
				? [
						{
							field: {
								namespace: "signal" as const,
								key: "span.id",
								type: "string" as const,
							},
							value: { type: "string" as const, value: spanId },
						},
					]
				: []),
			{
				field: { namespace: "signal", key: "time", type: "timestamp" },
				value: { type: "timestamp", value: occurredAt },
			},
			{
				field: { namespace: "signal", key: "observed_time", type: "timestamp" },
				value: { type: "timestamp", value: sourceObservedAt },
			},
			...Arr.map(resource.scalars, ({ key, value }) => ({
				field: { namespace: "resource" as const, key, type: value.type },
				value,
			})),
			...Arr.map(scope.scalars, ({ key, value }) => ({
				field: { namespace: "scope" as const, key, type: value.type },
				value,
			})),
			...Arr.map(record.scalars, ({ key, value }) => ({
				field: { namespace: "attribute" as const, key, type: value.type },
				value,
			})),
			...(bodyScalar
				? [
						{
							field: {
								namespace: "body" as const,
								key: "value",
								type: bodyScalar.type,
							},
							value: bodyScalar,
						},
					]
				: []),
		]),
		data,
	}
}

export interface OtlpLogNormalizationResult {
	readonly signals: readonly NormalizedSignal[]
	readonly unprojectedIdentities: readonly OtlpRecoveryIdentity[]
	readonly ineligible: number
	readonly failures: number
}

/** Projection limits isolate individual records; resource and scope attributes are normalized once per group. */
const normalizeDecodedLogs = (
	input: typeof LogsRequestSchema.Type,
	tenantId: string,
): OtlpLogNormalizationResult => {
	const signals: NormalizedSignal[] = []
	const unprojectedIdentities: OtlpRecoveryIdentity[] = []
	let ineligible = 0
	let failures = 0
	for (const resourceLogs of input.resourceLogs ?? []) {
		const resource = Result.try(() =>
			attributes(resourceLogs.resource?.attributes, "resource.attributes"),
		)
		for (const scopeLogs of resourceLogs.scopeLogs ?? []) {
			const scope = Result.try(() => attributes(scopeLogs.scope?.attributes, "scope.attributes"))
			for (const log of scopeLogs.logRecords ?? []) {
				const normalized = Result.gen(function* () {
					const resourceValue = yield* resource
					const scopeValue = yield* scope
					return yield* Result.try(() =>
						normalizeLogRecord(log, resourceValue, scopeValue, scopeLogs.scope, tenantId),
					)
				})
				if (Result.isFailure(normalized)) {
					if (!isOtlpFieldError(normalized.failure)) throw normalized.failure
					failures = Num.increment(failures)
				} else if (normalized.success === null) ineligible = Num.increment(ineligible)
				else {
					signals.push(normalized.success)
					continue
				}
				const identity = recoveryIdentity(resourceLogs.resource?.attributes, log, tenantId)
				if (identity !== null) unprojectedIdentities.push(identity)
			}
		}
	}
	return { signals, unprojectedIdentities, ineligible, failures }
}

/** An undecodable request fails as a whole; a malformed record is counted and skipped. */
export const normalizeOtlpLogsWithDiagnostics = (
	request: unknown,
	_acceptedAt = DateTime.formatIso(DateTime.nowUnsafe()),
	tenantId = "local",
): Effect.Effect<OtlpLogNormalizationResult, OtlpFieldError> =>
	decodeLogsRequest(request).pipe(
		// Per-record field errors are already counted, so anything thrown here is a defect.
		Effect.flatMap((input) => Effect.sync(() => normalizeDecodedLogs(input, tenantId))),
	)

export const normalizeOtlpLogs = (
	request: unknown,
	acceptedAt = DateTime.formatIso(DateTime.nowUnsafe()),
	tenantId = "local",
): Effect.Effect<readonly NormalizedSignal[], OtlpFieldError> =>
	normalizeOtlpLogsWithDiagnostics(request, acceptedAt, tenantId).pipe(Effect.map(({ signals }) => signals))
