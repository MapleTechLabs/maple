/**
 * Maple as the migration runner sees it: the code exchange, `/mcp`, the current migration, files and
 * days. Files are read with the real record schemas, answers are built with the real API schemas.
 */
import { gunzipSync } from "node:zlib"
import { MigrationId } from "@maple/primitives"
import { V2MigrationDay, V2MigrationLookup, type V2Migration } from "@maple/domain/http/v2"
import { daysOfRange, historyRangeOf } from "@maple/domain/migration/history-range"
import {
	MIGRATION_ITEMS_PER_REPORT,
	MIGRATION_KIND_NAME_MAX,
	MIGRATION_NAME_MAX,
	MIGRATION_NOTE_MAX,
	MigrationAdapterKind,
	type MigrationFileSignal,
	MigrationHistorySignal,
	MigrationItemKind,
	MigrationItemState,
	MigrationToolSignal,
	MigrationToolSlug,
	MigrationToolState,
} from "@maple/domain/migration/model"
import {
	MIGRATION_FILE_ERRORS_MAX,
	MIGRATION_FILE_LIMITS,
	MIGRATION_RECORDS,
} from "@maple/domain/migration/spec"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import {
	Array as Arr,
	Number as Num,
	Predicate,
	Record as Rec,
	Result,
	Schema,
	SchemaIssue,
	String as Str,
} from "effect"

export const CODE = "maple_ho_test_code"
export const KEY = "maple_ak_test_key_that_must_never_be_printed"

interface FakeFile {
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
	readonly part: number
	readonly records: ReadonlyArray<Record<string, unknown>>
}
/** The inputs of the reporting tools, strict, so a wrong report fails the test. */
const FakeTool = Schema.Struct({
	tool: MigrationToolSlug,
	name: Schema.String,
	state: MigrationToolState,
	adapter: MigrationAdapterKind,
	signals: Schema.optionalKey(Schema.Array(MigrationToolSignal)),
	note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MIGRATION_NOTE_MAX))),
	access_url: Schema.optionalKey(Schema.String),
})
type FakeTool = typeof FakeTool.Type
const FakeItem = Schema.Struct({
	tool: MigrationToolSlug,
	kind: MigrationItemKind,
	source_id: Schema.String,
	source_url: Schema.optionalKey(Schema.String),
	kind_name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MIGRATION_KIND_NAME_MAX))),
	name: Schema.String.check(Schema.isMaxLength(MIGRATION_NAME_MAX)),
	detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MIGRATION_NAME_MAX))),
	state: MigrationItemState,
	reason: Schema.optionalKey(Schema.String),
})
type FakeItem = typeof FakeItem.Type
const strict = { onExcessProperty: "error" } as const
const readTools = Schema.decodeUnknownSync(Schema.Struct({ tools: Schema.Array(FakeTool) }), strict)
const readItems = Schema.decodeUnknownSync(
	Schema.Struct({ items: Schema.Array(FakeItem).check(Schema.isMaxLength(MIGRATION_ITEMS_PER_REPORT)) }),
	strict,
)
interface FakeDay {
	readonly tool: string
	readonly signal: MigrationFileSignal
	readonly day: string
	readonly parts: number
	readonly source_records: number | null
}

const issues = SchemaIssue.makeFormatterStandardSchemaV1()
const parse = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))

const keysIn = (value: unknown) => (Predicate.isObject(value) ? Rec.keys(value) : [])
/** With the keys one level down, as Maple counts them. */
const keyCount = (value: unknown) =>
	Predicate.isObject(value) ? keysIn(value).length + Arr.flatMap(Rec.values(value), keysIn).length : 0

interface WrongLine {
	readonly line: number
	readonly field: string | null
	readonly problem: string
}

/** The wrong lines of a file, as `POST …/files` answers them. */
const wrongLines = (signal: MigrationFileSignal, day: string, lines: ReadonlyArray<string>) => {
	const decode = Schema.decodeUnknownResult(
		// SAFETY: every record schema is a struct of wire types without services.
		Schema.toCodecJson(MIGRATION_RECORDS[signal]) as Schema.Codec<{
			readonly time?: string
			readonly kind?: string
			readonly value?: number
			readonly name?: string
			readonly url?: string
		}>,
		{ onExcessProperty: "error" },
	)
	if (lines.length === 0) return [{ line: 1, field: null, problem: "The file holds no records." }]
	return Arr.flatMap(lines, (text, index): ReadonlyArray<WrongLine> => {
		const line = index + 1
		if (Buffer.byteLength(text) > MIGRATION_FILE_LIMITS.lineBytes) {
			return [{ line, field: null, problem: "Longer than 1 MiB, or not UTF-8." }]
		}
		const parsed = parse(text)
		if (Result.isSuccess(parsed) && keyCount(parsed.success) > MIGRATION_FILE_LIMITS.recordKeys) {
			return [{ line, field: null, problem: "More than 1000 keys." }]
		}
		const record = Result.flatMap(parsed, decode)
		if (Result.isFailure(record)) {
			const [first] = issues(record.failure.issue).issues
			return [
				{
					line,
					field: Arr.join(Arr.map(first?.path ?? [], String), "."),
					problem: first?.message ?? "",
				},
			]
		}
		if (signal === "issues") return []
		const { time, kind, value, name, url } = record.success
		if (!new Date(time ?? "").toISOString().startsWith(day)) {
			return [{ line, field: "time", problem: `Not within ${day} UTC.` }]
		}
		if (signal === "events" && name === "$pageview" && url === undefined) {
			return [{ line, field: "url", problem: "Missing. A page view needs the page's URL." }]
		}
		return kind === "counter" && Number(value) < 0
			? [{ line, field: "value", problem: "A counter can't be negative." }]
			: []
	})
}

const isoOf = (at: number | undefined) => (at === undefined ? null : new Date(at).toISOString())

const refused = (status: number, message: string) => VendorFake.json({ error: { message } }, status)

export const makeFakeMaple = (options: {
	/** Days selected for every signal. */
	readonly days: number
	readonly services: ReadonlyArray<string>
	/** Answers instead of Maple, before it has done anything. */
	readonly before?: (request: Request) => Response | undefined
}) => {
	const tools = new Map<string, FakeTool>()
	const items = new Map<string, FakeItem>()
	const files = new Map<string, FakeFile>()
	const days = new Map<string, FakeDay>()
	const calls: Array<{ readonly name: string; readonly input: unknown }> = []
	const requests: Array<Request> = []
	const live = new Map<string, number>()
	const imported = new Set<string>()
	const refusedDays = new Set<string>()
	let isCodeUsed = false
	let isStarted = true
	let scope: V2Migration["scope"] = "both"
	let id = "7f0c1a52-3c55-4a3f-9c0e-2f6f0f1f2a10"

	const historyOf = (tool: FakeTool, signal: MigrationToolSignal): V2Migration["history"] => {
		if (!Schema.is(MigrationHistorySignal)(signal.signal)) return []
		const range = historyRangeOf(
			Arr.map(options.services, (service) => ({ service, liveSince: live.get(service) ?? null })),
			{ selected: signal.unavailable === null ? options.days : 0, available: signal.days, kept: 90 },
			Date.now(),
		)
		const wanted = range === null ? [] : daysOfRange(range)
		return [
			{
				object: "migration_history",
				tool: tool.tool,
				signal: signal.signal,
				available_days: signal.days,
				kept_days: 90,
				available_records: signal.records,
				selected_days: 7,
				from_day: range?.fromDay ?? null,
				to_day: range?.toDay ?? null,
				settled: range?.settled ?? false,
				days: wanted.length,
				uploaded_days: Arr.filter(wanted, (day) => days.has(`${tool.tool} ${signal.signal} ${day}`))
					.length,
				records: signal.records,
				bytes: signal.bytes,
				uploaded_records: 0,
				imported_records: 0,
				cut_records: 0,
				refused_records: 0,
				usage_usd: null,
				unavailable: signal.unavailable,
			},
		]
	}

	const migration = (): V2Migration => ({
		object: "migration",
		id: MigrationId.make(id),
		created_at: "2026-12-01T00:00:00.000Z",
		agent_name: null,
		scope,
		connected_at: null,
		agent_last_seen_at: null,
		live_at: null,
		import_approved_at: isStarted ? "2026-12-01T00:00:00.000Z" : null,
		import_started_at: null,
		import_finished_at: null,
		import_state: "waiting",
		import_error: null,
		needs_card: false,
		check_started_at: null,
		check_finished_at: null,
		finished_at: null,
		stopped_at: null,
		next_step: { step: "history", turn: "agent", code: "uploading", subject: null, until: null },
		blocker: null,
		history_selection: { logs: 7, traces: 7, metrics: 7, events: 7 },
		tools: Arr.map([...tools.values()], (tool) => ({
			object: "migration_tool",
			id: tool.tool,
			name: tool.name,
			state: tool.state,
			adapter: tool.adapter,
			signals: tool.signals ?? [],
			note: tool.note ?? null,
			access_url: tool.access_url ?? null,
		})),
		services: Arr.map(options.services, (name) => ({
			object: "migration_service",
			name,
			runtime: null,
			setup_path: null,
			repository: null,
			tools: [],
			skipped: false,
			live_since: isoOf(live.get(name)),
		})),
		history: Arr.flatMap([...tools.values()], (tool) =>
			Arr.flatMap(tool.signals ?? [], (signal) => historyOf(tool, signal)),
		),
		item_counts: [],
		alerts_to_turn_on: [],
		pull_requests: [],
		problems: [],
		activity: [],
	})

	const callTool = (name: string, input: unknown): string => {
		calls.push({ name, input })
		switch (name) {
			case "report_migration_tools":
				for (const tool of readTools(input).tools)
					tools.set(tool.tool, { ...tools.get(tool.tool), ...tool })
				return "Reported."
			case "link_migration_items":
				for (const item of readItems(input).items)
					items.set(`${item.tool} ${item.kind} ${item.source_id}`, item)
				return "Linked."
			default:
				return "Step: find. Look for observability tools in the code."
		}
	}

	const mcp = async (request: Request) => {
		const accept = request.headers.get("accept") ?? ""
		if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
			return VendorFake.empty(406)
		}
		const { method, params } = await request.json()
		const result =
			method === "tools/list"
				? {
						tools: [
							{
								name: "get_migration",
								description: "Read the migration. More words.",
								inputSchema: { type: "object", properties: { agent: { type: "string" } } },
							},
						],
					}
				: params.name === "query_data"
					? {
							isError: true,
							content: [
								{ type: "text", text: "Not ready yet. Retry in about 5s; go on meanwhile." },
							],
						}
					: { content: [{ type: "text", text: callTool(params.name, params.arguments) }] }
		return VendorFake.json({ jsonrpc: "2.0", id: 1, result })
	}

	const file = async (request: Request, query: URLSearchParams) => {
		const packed = Buffer.from(await request.arrayBuffer())
		const unpacked = gunzipSync(packed)
		const lines = Arr.filter(Str.split(unpacked.toString("utf8"), "\n"), Str.isNonEmpty)
		if (
			packed.length > MIGRATION_FILE_LIMITS.compressedBytes ||
			unpacked.length > MIGRATION_FILE_LIMITS.decompressedBytes ||
			lines.length > MIGRATION_FILE_LIMITS.records
		) {
			return refused(400, "The file is too large.")
		}
		const about = {
			tool: query.get("tool") ?? "",
			// SAFETY: a wrong signal fails the test at the schema lookup.
			signal: query.get("signal") as MigrationFileSignal,
			day: query.get("day") ?? "",
			part: Number(query.get("part")),
		}
		const errors = wrongLines(about.signal, about.day, lines)
		const day = `${about.tool} ${about.signal} ${about.day}`
		const isImported = imported.has(day) || imported.has(`${day} ${about.part}`)
		const isKept = errors.length === 0 && query.get("check_only") !== "true" && !isImported
		if (isKept) {
			// A day with a new part is open until it is completed again.
			days.delete(day)
			refusedDays.delete(day)
			files.set(`${about.tool} ${about.signal} ${about.day} ${about.part}`, {
				...about,
				records: Arr.map(lines, (line) => JSON.parse(line)),
			})
		}
		return VendorFake.json({
			object: "migration_file",
			...about,
			accepted: errors.length === 0,
			state: isImported ? "imported" : isKept ? "stored" : null,
			records: lines.length,
			bytes: unpacked.length,
			error_count: errors.length,
			errors: Arr.take(errors, MIGRATION_FILE_ERRORS_MAX),
		})
	}

	const uploadedOf = (day: FakeDay) =>
		Num.sumAll(
			Arr.map(
				Arr.filter(
					[...files.values()],
					(kept) => kept.tool === day.tool && kept.signal === day.signal && kept.day === day.day,
				),
				(kept) => kept.records.length,
			),
		)

	const dayRows = (wanted: (day: FakeDay) => boolean) => ({
		object: "list",
		data: Arr.map(Arr.filter([...days.values()], wanted), (day) =>
			Schema.encodeSync(V2MigrationDay)({
				object: "migration_day",
				tool: day.tool,
				signal: day.signal,
				day: day.day,
				uploaded: true,
				source_records: day.source_records,
				uploaded_records: uploadedOf(day),
				imported_records: 0,
				cut_records: 0,
				refused_records: 0,
				maple_records: null,
				error: refusedDays.has(`${day.tool} ${day.signal} ${day.day}`) ? "400: bad request" : null,
			}),
		),
		has_more: false,
		next_cursor: null,
	})

	const completeDays = async (request: Request) => {
		const {
			tool,
			days: sent,
		}: { readonly tool: string; readonly days: ReadonlyArray<Omit<FakeDay, "tool">> } =
			await request.json()
		for (const day of sent) {
			for (let part = 0; part < day.parts; part++) {
				if (!files.has(`${tool} ${day.signal} ${day.day} ${part}`))
					return refused(409, `Part ${part} is missing.`)
			}
			for (const [key, kept] of files) {
				const isSameDay = kept.tool === tool && kept.signal === day.signal && kept.day === day.day
				if (isSameDay && kept.part >= day.parts) files.delete(key)
			}
			days.set(`${tool} ${day.signal} ${day.day}`, { ...day, tool })
		}
		return VendorFake.json(
			dayRows((day) => day.tool === tool && Arr.some(sent, (one) => one.day === day.day)),
		)
	}

	const handler = async (request: Request): Promise<Response> => {
		requests.push(request.clone())
		const early = options.before?.(request)
		if (early !== undefined) return early
		const { pathname, searchParams } = new URL(request.url)
		if (pathname === "/api/auth/cli/device/token") {
			const { deviceCode } = await request.json()
			if (isCodeUsed || deviceCode !== CODE) return VendorFake.json({ status: "expired" })
			isCodeUsed = true
			return VendorFake.json({ status: "complete", token: KEY, orgId: "org_1", userId: "user_1" })
		}
		if (request.headers.get("authorization") !== `Bearer ${KEY}`)
			return refused(401, "This key is not valid.")
		if (pathname === "/mcp") return mcp(request)
		const current = Schema.encodeSync(V2MigrationLookup)({
			object: "migration_lookup",
			migration: migration(),
		})
		if (pathname === "/v2/migrations/current") return VendorFake.json(current)
		const own = `/v2/migrations/${current.migration?.id}`
		const asked = `${request.method} ${pathname}`
		if (asked === `POST ${own}/files`) return file(request, searchParams)
		if (asked === `POST ${own}/days`) return completeDays(request)
		// An earlier migration can still be read, but takes nothing.
		if (!/^GET \/v2\/migrations\/[^/]+\/days$/.test(asked)) return refused(404, "No such migration.")
		return VendorFake.json(
			dayRows(
				(day) =>
					(searchParams.get("tool") ?? day.tool) === day.tool &&
					day.signal === searchParams.get("signal"),
			),
		)
	}

	return {
		handler,
		tools,
		items,
		files,
		days,
		calls,
		requests,
		/** The service's first live data arrives. */
		goLive: (service: string, at = Date.now()) => live.set(service, at),
		/** What moves, and whether a person pressed Start import. */
		decide: (next: { readonly scope?: V2Migration["scope"]; readonly started?: boolean }) => {
			scope = next.scope ?? scope
			isStarted = next.started ?? isStarted
		},
		/** The key belongs to another migration from now on, as after a new connection. */
		switchMigration: () => {
			id = "0b9d6a3e-5d0c-4c57-8a53-1c2f7e9d4b60"
		},
		/** Maple has imported this day, or one part of it, so its files stay as they are. */
		finishImport: (day: string) => imported.add(day),
		/** The import stopped at a file of this day. */
		refuse: (day: string) => refusedDays.add(day),
		recordsOf: (tool: string, signal: MigrationFileSignal, day?: string) =>
			Arr.flatMap(
				Arr.filter(
					[...files.values()],
					(kept) =>
						kept.tool === tool &&
						kept.signal === signal &&
						(day === undefined || kept.day === day),
				),
				(kept: FakeFile) => kept.records,
			),
	}
}
