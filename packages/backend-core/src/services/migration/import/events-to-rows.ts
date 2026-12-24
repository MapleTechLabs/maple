// Product events have two doors at the gateway. Page views go in as what Maple's own browser SDK
// sends for them, a session event of type `navigation`, so they become page views in Maple. Every
// other event goes to `/v1/events`, which refuses names that start with `$` but for the ones below.

import type { MigrationEventRecord } from "@maple/domain/migration/spec"
import { CH } from "@maple/query-engine"
import { Array as Arr, DateTime, Number as Num, Predicate, Record as Rec, String as Str } from "effect"
import {
	type GatewayRequest,
	type ImportOrigin,
	millisOf,
	nanosOf,
	SOURCE_ID_ATTRIBUTE,
	toJson,
} from "./otlp"

const PAGE_VIEW = "$pageview"
const TAKEN_NAMES = [PAGE_VIEW, "$screen", "$identify", "$groupidentify"]
/** The gateway counts bytes. */
const NAME_MAX_BYTES = 128
/** 30 days as the gateway has it, less a moment for the way there. */
const MAX_AGE_MS = Num.subtract(Num.multiply(30, 86_400_000), 600_000)

export type EventRefusal = "too_old" | "name"

export const EVENT_REFUSALS = {
	too_old: "Maple takes product events of the last 30 days, and these are older.",
	name: "Maple doesn't take these event names. A name starting with $ is reserved, and a name has at most 128 bytes.",
} as const satisfies Record<EventRefusal, string>

/** Why the gateway would drop this event, or null when it takes it. */
export const eventRefusalOf = (record: MigrationEventRecord, now: number): EventRefusal | null => {
	if (Num.subtract(now, millisOf(record.time)) > MAX_AGE_MS) return "too_old"
	const isReserved = Str.startsWith("$")(record.name) && !Arr.contains(TAKEN_NAMES, record.name)
	return isReserved || new TextEncoder().encode(record.name).byteLength > NAME_MAX_BYTES ? "name" : null
}

/** The gateway keeps 32, in the order of the alphabet. */
const ATTRIBUTES_MAX = 32

const ownAttributesOf = (
	record: MigrationEventRecord,
	origin: ImportOrigin,
): { readonly [key: string]: string | undefined } => ({
	[CH.MIGRATION_ID_ATTRIBUTE]: origin.migrationId,
	[CH.MIGRATION_TOOL_ATTRIBUTE]: origin.tool,
	"deployment.environment.name": record.environment,
	[SOURCE_ID_ATTRIBUTE]: record.source_id,
})

/** Cut here, so ours are not the ones left out. A property of the same name does not replace them. */
const attributesOf = (record: MigrationEventRecord, origin: ImportOrigin) => {
	const own = Rec.filter(ownAttributesOf(record, origin), Predicate.isNotUndefined)
	const properties = Rec.map(
		Rec.filter(record.properties ?? {}, (_value, key) => !Rec.has(own, key)),
		(value) =>
			typeof value === "string" ? value : typeof value === "object" ? toJson(value) : String(value),
	)
	return Rec.fromEntries(Arr.take([...Rec.toEntries(own), ...Rec.toEntries(properties)], ATTRIBUTES_MAX))
}

const identityOf = (record: MigrationEventRecord) => ({
	session_id: record.session_id ?? "",
	visitor_id: record.anonymous_id ?? "",
	user_id: record.user_id ?? "",
})

/** `2026-12-01 10:00:00.500000000`, the warehouse's own form. */
const rowTimestamp = (time: string) => {
	const iso = DateTime.formatIso(DateTime.makeUnsafe(millisOf(time)))
	const seconds = Str.replace("T", " ")(Str.slice(0, 19)(iso))
	return `${seconds}.${Str.takeRight(9)(String(nanosOf(time)))}`
}

const toPageView = (record: MigrationEventRecord, origin: ImportOrigin) => ({
	...identityOf(record),
	timestamp: rowTimestamp(record.time),
	seq: 0,
	type: "navigation",
	url: record.url ?? "",
	attributes: attributesOf(record, origin),
})

const toEvent = (record: MigrationEventRecord, origin: ImportOrigin) => ({
	...identityOf(record),
	name: record.name,
	source: record.name === "$screen" ? "mobile" : "server",
	timestamp: record.time,
	service_name: record.service ?? "",
	url: record.url ?? "",
	attributes: attributesOf(record, origin),
})

/** Which of the gateway's doors an event takes. One request holds events of one door only. */
export const isPageView = (record: MigrationEventRecord): boolean => record.name === PAGE_VIEW

export const pageViewsToRequest = (
	records: ReadonlyArray<MigrationEventRecord>,
	origin: ImportOrigin,
): GatewayRequest => ({
	path: "/v1/sessionEvents",
	contentType: "application/x-ndjson",
	records: records.length,
	body: Arr.join(
		Arr.map(records, (record) => toJson(toPageView(record, origin))),
		"\n",
	),
})

export const eventsToRequest = (
	records: ReadonlyArray<MigrationEventRecord>,
	origin: ImportOrigin,
): GatewayRequest => ({
	path: "/v1/events",
	contentType: "application/x-ndjson",
	records: records.length,
	body: Arr.join(
		Arr.map(records, (record) => toJson(toEvent(record, origin))),
		"\n",
	),
})
