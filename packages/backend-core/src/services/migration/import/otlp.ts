// What the three OTLP signals share: attributes, times and the resource an imported record belongs to.

import { CH } from "@maple/query-engine"
import {
	Array as Arr,
	BigInt as Big,
	DateTime,
	Number as Num,
	Option,
	Predicate,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import type { MigrationId } from "@maple/primitives"

type AttributeValue = string | number | boolean | ReadonlyArray<string>
/** A value may be missing: the attribute is left out then. */
type Attributes = Readonly<Record<string, AttributeValue | undefined>>

type AnyValue =
	| { readonly stringValue: string }
	| { readonly boolValue: boolean }
	| { readonly intValue: string }
	| { readonly doubleValue: number }
	| { readonly arrayValue: { readonly values: ReadonlyArray<AnyValue> } }

export interface KeyValue {
	readonly key: string
	readonly value: AnyValue
}

const anyValue = (value: AttributeValue): AnyValue => {
	if (typeof value === "string") return { stringValue: value }
	if (typeof value === "boolean") return { boolValue: value }
	if (typeof value === "number") {
		return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value }
	}
	return { arrayValue: { values: Arr.map(value, (item) => ({ stringValue: item })) } }
}

export const keyValues = (attributes: Attributes): ReadonlyArray<KeyValue> =>
	Arr.map(Rec.toEntries(Rec.filter(attributes, Predicate.isNotUndefined)), ([key, value]) => ({
		key,
		value: anyValue(value),
	}))

const NANOS_PER_MILLI = 1_000_000n

/** Nanoseconds since 1970 of an ISO 8601 time, every digit kept. */
export const nanosOf = (time: string): bigint => {
	const [, seconds = "", fraction = "", zone = ""] = /^(.{19})(?:\.(\d{1,9}))?(.+)$/u.exec(time) ?? []
	const millis = DateTime.toEpochMillis(DateTime.makeUnsafe(`${seconds}${zone}`))
	return Big.sum(Big.multiply(BigInt(millis), NANOS_PER_MILLI), BigInt(Str.padEnd(9, "0")(fraction)))
}

export const millisOf = (time: string): number => Number(Big.divideUnsafe(nanosOf(time), NANOS_PER_MILLI))

/** The record's id in the old tool, to find it there again. */
export const SOURCE_ID_ATTRIBUTE = "maple.migration.source_id"

export const SCOPE = { name: CH.MIGRATION_SCOPE } as const

/** Which import a record belongs to. Every record says so, so Maple can count what arrived. */
export interface ImportOrigin {
	readonly migrationId: MigrationId
	readonly tool: string
}

interface ResourceRecord {
	readonly service: string
	readonly environment?: string
	readonly resource?: Attributes
}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
/** A key without a value is left out. */
export const toJson = (value: unknown): string => encodeJson(value)

const resourceOf = (record: ResourceRecord, origin: ImportOrigin): Attributes => ({
	...record.resource,
	"service.name": record.service,
	...Option.match(Option.fromUndefinedOr(record.environment), {
		onNone: () => undefined,
		onSome: (environment) => ({ "deployment.environment.name": environment }),
	}),
	[CH.MIGRATION_ID_ATTRIBUTE]: origin.migrationId,
	[CH.MIGRATION_TOOL_ATTRIBUTE]: origin.tool,
})

/** The records of each resource, for the envelope that names a resource once. */
export const byResource = <R extends ResourceRecord>(
	records: ReadonlyArray<R>,
	origin: ImportOrigin,
): ReadonlyArray<{
	readonly resource: { readonly attributes: ReadonlyArray<KeyValue> }
	readonly records: ReadonlyArray<R>
}> => {
	const groups = new Map<string, { readonly resource: Attributes; readonly records: Array<R> }>()
	Arr.forEach(records, (record) => {
		const resource = resourceOf(record, origin)
		const key = toJson(resource)
		const group = groups.get(key)
		if (group === undefined) groups.set(key, { resource, records: [record] })
		else group.records.push(record)
	})
	return Arr.map(Arr.fromIterable(groups.values()), (group) => ({
		resource: { attributes: keyValues(group.resource) },
		records: group.records,
	}))
}

/** What one batch of a file becomes: a request the gateway takes, and how many records are in it. */
export interface GatewayRequest {
	readonly path: "/v1/logs" | "/v1/traces" | "/v1/metrics" | "/v1/events" | "/v1/sessionEvents"
	readonly contentType: "application/json" | "application/x-ndjson"
	readonly body: string
	readonly records: number
}

/** `ms` as nanoseconds. Fractions of a millisecond stay, down to a nanosecond. */
export const nanosFromMillis = (ms: number): bigint => BigInt(Num.round(Num.multiply(ms, 1_000_000), 0))
