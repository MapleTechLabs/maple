import { CLOUDFLARE_ACCENT_CLASS, dbSystemAccentClass } from "@maple/ui/lib/cloud-platforms/accents"
import { cloudflareDisplay } from "@maple/ui/lib/cloud-platforms/cloudflare-display"
import { detectCloudflareWorker } from "@maple/domain/cloud-platform"
import { getDbStyle } from "@maple/views/service-map/graph/service-map-db-style"
import { DB_ICON } from "@maple/views/service-map/map/node-card"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { toneBoxClass } from "@maple/views/kit/tone-box"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import {
	commandEnding,
	type EffectUiSpan,
	effectUiSpan,
	formatMs,
	phaseLabel,
	queryTriggerLabel,
	sourceMark,
	sourceTitle,
	waitLabel,
} from "../effect-ui"

// The span panel's cloud platform fields, with `Icon` as an icon name. Workers detection and rows
// are shared.

export interface PlatformField {
	readonly label: string
	readonly value: string
	readonly display?: string
	readonly copyable?: boolean
	readonly wide?: boolean
}

export interface PlatformInfo {
	readonly label: string
	readonly icon: IconName
	readonly accentClassName: string
	readonly edge: string | null
	readonly location: string | null
	/** `tone` recolours an outcome that is neither good nor bad news (a superseded Command). */
	readonly outcome: {
		readonly value: string
		readonly bad: boolean
		readonly tone?: "neutral" | "warn"
	} | null
	readonly fields: ReadonlyArray<PlatformField>
}

export const outcomeBadgeStyle = (outcome: NonNullable<PlatformInfo["outcome"]>): string =>
	outcome.bad
		? toneBoxClass("error")
		: outcome.tone === "neutral"
			? "text-muted-foreground"
			: toneBoxClass(outcome.tone === "warn" ? "warn" : "info")

type Attrs = Readonly<Record<string, string>>

const pickAttr = (attrs: Attrs, ...keys: ReadonlyArray<string>): string | null =>
	Option.getOrNull(
		Arr.findFirst(
			Arr.map(keys, (key) => attrs[key]),
			(value): value is string => value !== undefined && Str.trim(value) !== "",
		),
	)

const cloudflare = (attrs: Attrs): PlatformInfo | null => {
	const worker = detectCloudflareWorker(attrs)
	if (worker === undefined) return null
	return {
		label: "Cloudflare Worker",
		icon: "CloudflareIcon",
		accentClassName: CLOUDFLARE_ACCENT_CLASS,
		...cloudflareDisplay(worker),
	}
}

const DB_SYSTEM_LABELS = new Map<string, string>(
	Rec.toEntries({
		postgresql: "PostgreSQL",
		mysql: "MySQL",
		mariadb: "MariaDB",
		clickhouse: "ClickHouse",
		redis: "Redis",
		mongodb: "MongoDB",
		elasticsearch: "Elasticsearch",
		opensearch: "OpenSearch",
		cassandra: "Cassandra",
		cockroachdb: "CockroachDB",
		sqlite: "SQLite",
		oracle: "Oracle",
		db2: "Db2",
		"microsoft.sql_server": "SQL Server",
		mssql: "SQL Server",
		"aws.dynamodb": "DynamoDB",
		dynamodb: "DynamoDB",
		"aws.redshift": "Redshift",
		redshift: "Redshift",
		"gcp.spanner": "Spanner",
		"azure.cosmosdb": "Cosmos DB",
		cosmosdb: "Cosmos DB",
		memcached: "Memcached",
		couchbase: "Couchbase",
		couchdb: "CouchDB",
		neo4j: "Neo4j",
		snowflake: "Snowflake",
		trino: "Trino",
		presto: "Presto",
		hive: "Hive",
		spanner: "Spanner",
	}),
)

const humanizeDbSystem = (system: string): string =>
	DB_SYSTEM_LABELS.get(Str.toLowerCase(system)) ??
	Arr.join(
		Arr.map(
			Arr.filter(Str.split(/[_\s-]+/)(Arr.lastNonEmpty(Str.split(".")(system))), (word) => word !== ""),
			(word) => `${Str.toUpperCase(Str.slice(0, 1)(word))}${Str.slice(1)(word)}`,
		),
		" ",
	)

const database = (attrs: Attrs): PlatformInfo | null => {
	const system = pickAttr(attrs, "db.system.name", "db.system")
	if (system === null) return null
	const operation = pickAttr(attrs, "db.operation.name", "db.operation")
	const namespace = pickAttr(attrs, "db.namespace")
	const collection = pickAttr(attrs, "db.collection.name")
	const rows = pickAttr(attrs, "db.response.returned_rows")
	const batch = pickAttr(attrs, "db.operation.batch.size")
	const statusCode = pickAttr(attrs, "db.response.status_code")
	const serverAddress = pickAttr(attrs, "server.address", "network.peer.address")
	const serverPort = pickAttr(attrs, "server.port", "network.peer.port")
	const errorType = pickAttr(attrs, "error.type")
	const fields: ReadonlyArray<PlatformField | null> = [
		operation === null ? null : { label: "Operation", value: operation },
		namespace === null ? null : { label: "Namespace", value: namespace },
		collection === null ? null : { label: "Table", value: collection },
		rows === null ? null : { label: "Rows returned", value: rows },
		batch === null ? null : { label: "Batch size", value: batch },
		serverAddress === null
			? null
			: {
					label: "Server",
					value: serverPort === null ? serverAddress : `${serverAddress}:${serverPort}`,
					copyable: true,
				},
		statusCode === null ? null : { label: "Status", value: statusCode },
	]
	return {
		label: humanizeDbSystem(system),
		icon: DB_ICON[getDbStyle(system).icon],
		accentClassName: dbSystemAccentClass(system),
		edge: null,
		location: null,
		outcome: errorType === null ? null : { value: errorType, bad: true },
		fields: Arr.filter(fields, (field): field is PlatformField => field !== null),
	}
}

const present = (fields: ReadonlyArray<PlatformField | null>): ReadonlyArray<PlatformField> =>
	Arr.filter(fields, (field): field is PlatformField => field !== null)

const EFFECT_UI = {
	icon: "EffectIcon",
	accentClassName: "text-foreground",
	edge: null,
	location: null,
} as const

/** How the Command ended, when that is worth a badge: not for a plain completion. */
const commandOutcome = (ui: Extract<EffectUiSpan, { kind: "command" }>): PlatformInfo["outcome"] => {
	const ending = commandEnding(ui)
	if (ending !== null)
		return ending.tone === "error"
			? { value: ending.label, bad: true }
			: { value: ending.label, bad: false, tone: "neutral" }
	return ui.wait === "budget" ? { value: "Gave up waiting for refetch", bad: false, tone: "warn" } : null
}

/** An Effect UI Command, query fetch or slow phase: what issued it and where in the tree. */
const effectUi = (spanName: string, attrs: Attrs): PlatformInfo | null => {
	const ui = effectUiSpan(spanName, attrs)
	if (ui === null) return null
	switch (ui.kind) {
		case "command":
			return {
				...EFFECT_UI,
				label: "Effect UI command",
				outcome: commandOutcome(ui),
				fields: present([
					ui.source === null
						? null
						: { label: "Trigger", value: sourceTitle(sourceMark(ui.source, ui.sourceName)) },
					ui.message === null
						? null
						: {
								label: "Issued by",
								value: ui.message,
								display: ui.message === "init" ? "Mount (init)" : ui.message,
							},
					ui.component === null ? null : { label: "Component", value: ui.component },
					{ label: "Mode", value: ui.mode },
					// A Command cut short has no result, only the last message it got to send.
					ui.result === null
						? null
						: { label: commandEnding(ui) === null ? "Result" : "Last message", value: ui.result },
					ui.wait === null ? null : { label: "Waited for refetch", value: waitLabel(ui.wait) },
					ui.outstanding.length === 0
						? null
						: {
								label: "Not refetched",
								value: Arr.join(ui.outstanding, ", "),
								wide: true,
							},
					ui.path === null ? null : { label: "Path", value: ui.path, copyable: true, wide: true },
					...Arr.map(ui.args, ([key, value]) => ({ label: `Arg · ${key}`, value, copyable: true })),
				]),
			}
		case "query":
			return {
				...EFFECT_UI,
				label: "Effect UI query",
				outcome: null,
				fields: present([
					{ label: "Trigger", value: ui.trigger, display: queryTriggerLabel(ui.trigger) },
					{ label: "Restart", value: ui.restart ? "Yes" : "No" },
					ui.page === null ? null : { label: "Page", value: ui.page },
				]),
			}
		case "phase": {
			const over =
				ui.durationMs !== null && ui.thresholdMs !== null
					? Num.subtract(ui.durationMs, ui.thresholdMs)
					: null
			return {
				...EFFECT_UI,
				label: `Effect UI slow ${phaseLabel(ui.phase)}`,
				outcome:
					over === null || over <= 0 ? null : { value: `${formatMs(over)} over budget`, bad: true },
				fields: present([
					ui.durationMs === null ? null : { label: "Took", value: formatMs(ui.durationMs) },
					ui.thresholdMs === null ? null : { label: "Budget", value: formatMs(ui.thresholdMs) },
					ui.component === null ? null : { label: "Component", value: ui.component },
					ui.message === null ? null : { label: "Message", value: ui.message },
					ui.path === null ? null : { label: "Path", value: ui.path, copyable: true, wide: true },
				]),
			}
		}
		case "navigation":
			return {
				label: ui.navigation === "pageload" ? "Page load" : "Navigation",
				icon: "CompassIcon",
				accentClassName: "text-muted-foreground",
				edge: null,
				location: null,
				outcome: ui.interrupted ? { value: "Cut off at 30 s", bad: true } : null,
				fields: present([
					{ label: "Route", value: ui.route },
					{ label: "Path", value: ui.path, copyable: true },
					ui.responseEndMs === null
						? null
						: { label: "Document loaded", value: formatMs(ui.responseEndMs) },
					ui.appStartMs === null ? null : { label: "App started", value: formatMs(ui.appStartMs) },
				]),
			}
	}
}

/** `getCloudPlatform`: the first adapter that recognizes these span attributes. */
export const getCloudPlatform = (attrs: Attrs, spanName = ""): PlatformInfo | null =>
	cloudflare(attrs) ?? database(attrs) ?? effectUi(spanName, attrs)
