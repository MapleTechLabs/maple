// SigNoz, Cloud or your own server, to Maple's migration records (https://maple.dev/migrate/spec.md).
//
// Reads SigNoz's ClickHouse tables with SQL: through the query API with the API key, or directly
// over ClickHouse's HTTP interface when SIGNOZ_CLICKHOUSE_URL is set, in larger pages.
// SigNoz stores OpenTelemetry data, so records come over nearly unchanged. What the records have no
// place for: observed time, trace flags and trace state, and the shape of histograms. SigNoz stores a
// histogram as the metrics .bucket (with `le`), .count, .sum, .min and .max. They stay that way, as
// counters and gauges, so percentiles come from histogram_quantile over .bucket.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Longer than any retention SigNoz offers. Keeps out records with a wrong clock. */
const LONGEST_RETENTION = 400 * DAY
const PAGES_AT_ONCE = 4

const cut = (text, length) => (text.length > length ? text.slice(0, length) : text)
const base = (ctx) => ctx.env.SIGNOZ_URL.replace(/\/+$/, "")
const isDirect = (ctx) => ctx.env.SIGNOZ_CLICKHOUSE_URL !== "none"

// ---------------------------------------------------------------------------------------------
// SQL. Every value is selected as text: the query API rounds numbers to three decimals.

const askSignoz = async (ctx, query, requestType) => {
	const { body } = await ctx.json(`${base(ctx)}/api/v5/query_range`, {
		method: "POST",
		headers: { "signoz-api-key": ctx.env.SIGNOZ_API_KEY, "content-type": "application/json" },
		body: JSON.stringify({
			schemaVersion: "v1",
			// Required, and without effect on SQL.
			start: Date.now() - HOUR,
			end: Date.now(),
			requestType,
			compositeQuery: { queries: [{ type: "clickhouse_sql", spec: { name: "A", query } }] },
		}),
	})
	return body.data.data.results[0]
}

/** A name or password in an address. A bare `%` in it stands for itself. */
const decoded = (text) => {
	try {
		return decodeURIComponent(text)
	} catch {
		return text
	}
}

const askClickhouse = async (ctx, query) => {
	const url = new URL(ctx.env.SIGNOZ_CLICKHOUSE_URL)
	const headers = {
		"x-clickhouse-user": decoded(url.username) || "default",
		"x-clickhouse-key": decoded(url.password),
	}
	url.username = ""
	url.password = ""
	const { body } = await ctx.json(url, { method: "POST", headers, body: `${query} FORMAT JSON` })
	return body
}

const rowsOf = async (ctx, query) => {
	if (isDirect(ctx)) return (await askClickhouse(ctx, query)).data
	return ((await askSignoz(ctx, query, "raw")).rows ?? []).map((row) => row.data)
}

/** The columns of a table. They differ between versions of SigNoz. */
const columnsOf = async (ctx, table) => {
	const query = `SELECT * FROM ${table} LIMIT 0`
	const { meta, columns } = isDirect(ctx) ? await askClickhouse(ctx, query) : await askSignoz(ctx, query, "scalar")
	return new Set((meta ?? columns).map((column) => column.name))
}

/** Text as SQL. In hex, because SigNoz fills in `$name` and `{{name}}` wherever they stand. */
const literal = (text) => `unhex('${Buffer.from(text).toString("hex")}')`

const LOGS = {
	table: "signoz_logs.distributed_logs_v2",
	column: "timestamp",
	// What tells records with the same time apart, so they come in the same order each time.
	tie: "id",
	ticks: "timestamp",
	ticksPerMs: 1_000_000n,
	hasBuckets: true,
	bound: (tick) => `${tick}`,
}
const SPANS = {
	table: "signoz_traces.distributed_signoz_index_v3",
	column: "timestamp",
	tie: "trace_id, span_id",
	ticks: "toUnixTimestamp64Nano(timestamp)",
	ticksPerMs: 1_000_000n,
	hasBuckets: true,
	bound: (tick) => `fromUnixTimestamp64Nano(toInt64(${tick}))`,
}
const SAMPLES = {
	table: "signoz_metrics.distributed_samples_v4",
	column: "unix_milli",
	tie: "fingerprint",
	ticks: "unix_milli",
	ticksPerMs: 1n,
	hasBuckets: false,
	bound: (tick) => `${tick}`,
}
const SERIES = "signoz_metrics.distributed_time_series_v4"

const tickOf = (source, time) => BigInt(Number(time)) * source.ticksPerMs

/** `from` included, `to` not. */
const within = (source, from, to, filter = "1") => {
	const conditions = [`${source.column} >= ${source.bound(from)}`, `${source.column} < ${source.bound(to)}`]
	if (source.hasBuckets) {
		// The first column of the sorting key: the half hour of the record, in seconds.
		conditions.push(`ts_bucket_start >= ${from / 1_000_000_000n - 1800n}`)
		conditions.push(`ts_bucket_start <= ${to / 1_000_000_000n}`)
	}
	return [...conditions, filter].join(" AND ")
}

/**
 * Splits a range into slices of at most one page, by the counts SigNoz has. A slice is read whole:
 * no cursor and no offset, so records with the same time can't be skipped or come twice.
 */
async function* slicesOf(ctx, source, from, to, filter) {
	const pageSize = isDirect(ctx) ? 20_000 : 5000
	const width = (to - from) / 1440n + 1n
	const counts = await rowsOf(
		ctx,
		`SELECT toString(intDiv(${source.ticks} - ${from}, ${width})) AS slot, toString(count()) AS records FROM ${source.table} WHERE ${within(source, from, to, filter)} GROUP BY slot`,
	)
	let open = null
	for (const { slot, records } of counts.sort((one, other) => one.slot - other.slot)) {
		const start = from + BigInt(slot) * width
		const end = start + width < to ? start + width : to
		const count = Number(records)
		if (open !== null && open.count + count > pageSize) {
			yield open
			open = null
		}
		if (count > pageSize && width > 1n) yield* slicesOf(ctx, source, start, end, filter)
		else if (open === null) open = { start, end, count }
		else open = { start: open.start, end, count: open.count + count }
	}
	if (open !== null) yield open
}

/** The rows of a range, slice after slice. */
async function* read(ctx, source, select, from, to, filter) {
	const pageOf = ({ start, end }) =>
		rowsOf(ctx, `SELECT ${select} FROM ${source.table} WHERE ${within(source, start, end, filter)} ORDER BY ${source.column}, ${source.tie}`)
	let slices = []
	const pages = async function* () {
		for (const rows of await Promise.all(slices.map(pageOf))) yield* rows
		slices = []
	}
	for await (const slice of slicesOf(ctx, source, from, to, filter)) {
		slices.push(slice)
		if (slices.length === PAGES_AT_ONCE) yield* pages()
	}
	yield* pages()
}

const countOf = async (ctx, source, from, to, filter) => {
	const [row] = await rowsOf(
		ctx,
		`SELECT toString(count()) AS records, toString(min(${source.ticks})) AS oldest FROM ${source.table} WHERE ${within(source, from, to, filter)}`,
	)
	return { records: Number(row.records), oldest: BigInt(row.oldest) / source.ticksPerMs }
}

// ---------------------------------------------------------------------------------------------
// Records

/** Nanoseconds since 1970 as ISO 8601, with all nine digits. */
const isoTime = (nanos) => {
	const time = BigInt(nanos)
	const rest = String(time % 1_000_000n).padStart(6, "0")
	return new Date(Number(time / 1_000_000n)).toISOString().replace("Z", `${rest}Z`)
}
const hexId = (id, length) => (id.length === length && /^[0-9a-f]+$/.test(id) ? id : null)

/** Strings, numbers and booleans are stored apart. */
const TYPED = ["string", "number", "bool"]
const ATTRIBUTES = TYPED.map((type) => `toJSONString(attributes_${type}) AS ${type}s`).join(", ")
const attributesOf = (row) => Object.assign({}, ...TYPED.map((type) => JSON.parse(row[`${type}s`])))

/** The service by OpenTelemetry's rule: one without a name is `unknown_service`. */
const originOf = (resource) => ({
	service: cut(resource["service.name"] || "unknown_service", 500),
	environment: cut(resource["deployment.environment.name"] || resource["deployment.environment"] || "", 500) || null,
})

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"]
const LEVEL_NAMES = { warning: "warn", err: "error", critical: "fatal", information: "info" }
const severityOf = (number, text) => {
	if (number >= 1 && number <= 24) return LEVELS[Math.floor((number - 1) / 4)]
	const name = text.toLowerCase()
	return LEVELS.find((level) => level === (LEVEL_NAMES[name] ?? name)) ?? null
}

/** Newer versions can keep the body as JSON, and a plain text in it as `message`. */
const bodyOf = (row) => {
	if (row.text !== "") return row.text
	const { message, ...rest } = JSON.parse(row.document)
	const isAlone = Object.keys(rest).length === 0
	if (message == null || message === "") return isAlone ? "" : JSON.stringify(rest)
	return isAlone && typeof message === "string" ? message : JSON.stringify({ message, ...rest })
}

async function* logsOf(ctx, from, to) {
	const columns = await columnsOf(ctx, LOGS.table)
	const select = [
		"toString(timestamp) AS time, id, trace_id, span_id, severity_text, severity_number, body AS text",
		`${columns.has("body_v2") ? "toJSONString(body_v2)" : "'{}'"} AS document`,
		`${columns.has("event_name") ? "toString(event_name)" : "''"} AS event`,
		`${ATTRIBUTES}, toJSONString(resources_string) AS resources, scope_name, scope_version`,
	].join(", ")
	for await (const row of read(ctx, LOGS, select, from, to)) {
		const resource = JSON.parse(row.resources)
		yield {
			type: "log",
			time: isoTime(row.time),
			...originOf(resource),
			severity: severityOf(Number(row.severity_number), row.severity_text),
			body: cut(bodyOf(row), 256_000),
			trace_id: hexId(row.trace_id, 32),
			span_id: hexId(row.span_id, 16),
			attributes: ctx.attributes({
				...attributesOf(row),
				"event.name": row.event || null,
				"otel.scope.name": row.scope_name || null,
				"otel.scope.version": row.scope_version || null,
			}),
			resource,
			source_id: row.id,
		}
	}
}

const KINDS = [null, "internal", "server", "client", "producer", "consumer"]
const SPAN_COLUMNS = `toString(${SPANS.ticks}) AS time, toString(trace_id) AS trace, span_id, parent_span_id, name, kind, toString(duration_nano) AS duration, status_code, status_message, ${ATTRIBUTES}, toJSONString(resources_string) AS resources, toJSONString(events) AS happened, links`

async function* spansOf(ctx, from, to) {
	const columns = await columnsOf(ctx, SPANS.table)
	const select = `${SPAN_COLUMNS}, ${columns.has("scope") ? "toJSONString(scope)" : "'{}'"} AS origin`
	for await (const row of read(ctx, SPANS, select, from, to)) {
		const scope = JSON.parse(row.origin)
		const resource = JSON.parse(row.resources)
		// Each event is JSON of its own.
		const events = JSON.parse(row.happened)
		const thrown = events.findLast((text) => JSON.parse(text).name === "exception")
		const exception = thrown && (JSON.parse(thrown).attributeMap ?? {})
		// The parent is in the list too, as CHILD_OF.
		const links = (JSON.parse(row.links || "[]") ?? []).filter((link) => link.refType !== "CHILD_OF")
		yield {
			type: "span",
			trace_id: row.trace,
			span_id: row.span_id,
			parent_span_id: hexId(row.parent_span_id, 16),
			name: cut(row.name || "unknown", 500),
			kind: KINDS[row.kind],
			...originOf(resource),
			time: isoTime(row.time),
			// A span that ends before it starts is stored as a huge number.
			duration_ms: Math.max(0, Number(BigInt.asIntN(64, BigInt(row.duration))) / 1e6),
			status: [null, "ok", "error"][row.status_code],
			status_message: cut(row.status_message, 10_000) || null,
			attributes: ctx.attributes({
				...attributesOf(row),
				// A record has one exception and no events or links. The others stay readable here.
				"signoz.events": events.length > (thrown ? 1 : 0) ? events.filter((text) => text !== thrown) : null,
				"signoz.links": links.length > 0 ? links : null,
				"otel.scope.name": scope.name || null,
				"otel.scope.version": scope.version || null,
			}),
			resource,
			exception: exception && {
				type: cut(exception["exception.type"] || "Error", 500),
				message: exception["exception.message"] && cut(exception["exception.message"], 10_000),
				stack: exception["exception.stacktrace"] && cut(exception["exception.stacktrace"], 64_000),
			},
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Metrics: points in one table, the labels of their series in another.

/** What SigNoz calculates from spans itself. Maple does that from the imported spans. */
const DERIVED = "startsWith(metric_name, 'signoz_')"

/**
 * How far back a total's last point is looked for. The samples are in one partition per day, sorted by
 * metric, so this reads as much again as the day itself.
 */
const LOOK_BACK = BigInt(DAY)

/** Leaves out points that only say that a series stopped. */
const realPoints = async (ctx) => {
	const columns = await columnsOf(ctx, SAMPLES.table)
	return `NOT ${DERIVED} AND isFinite(value)${columns.has("flags") ? " AND bitAnd(flags, 1) = 0" : ""}`
}

/** Metrics in groups that are read together: many small ones, or one large one. */
const metricGroupsOf = async (ctx, from, to, filter) => {
	const metrics = await rowsOf(
		ctx,
		`SELECT toString(metric_name) AS metric, toString(count()) AS points FROM ${SAMPLES.table} WHERE ${within(SAMPLES, from, to, filter)} GROUP BY metric ORDER BY metric`,
	)
	const groups = []
	let room = 0
	for (const { metric, points } of metrics) {
		if (room < Number(points) || groups.at(-1).length === 200) {
			groups.push([])
			room = 100_000
		}
		groups.at(-1).push(metric)
		room -= Number(points)
	}
	return groups
}

const seriesOf = async (ctx, from, to, names) => {
	const rows = await rowsOf(
		ctx,
		`SELECT toString(fingerprint) AS series, toString(any(metric_name)) AS metric, toString(any(temporality)) AS mode, toString(any(is_monotonic)) AS grows, toString(any(unit)) AS measure, any(toJSONString(attrs)) AS labels, any(toJSONString(scope_attrs)) AS scope, any(toJSONString(resource_attrs)) AS resources FROM ${SERIES} WHERE metric_name IN (${names}) AND unix_milli >= ${from - BigInt(HOUR)} AND unix_milli < ${to} GROUP BY fingerprint`,
	)
	const own = (labels) => Object.fromEntries(Object.entries(labels).filter(([name]) => !name.startsWith("__")))
	return new Map(
		rows.map((row) => {
			const scope = JSON.parse(row.scope)
			const resource = own(JSON.parse(row.resources))
			// A sum that can also fall is a level, no counter.
			const grows = ["true", "1"].includes(row.grows)
			const isTotal = grows && row.mode === "Cumulative"
			const record = {
				type: "metric",
				...originOf(resource),
				name: cut(row.metric, 500),
				kind: isTotal || (grows && row.mode === "Delta") ? "counter" : "gauge",
				unit: cut(row.measure, 500) || null,
				attributes: {
					...own(JSON.parse(row.labels)),
					...own(scope),
					...(scope["__scope.name__"] ? { "otel.scope.name": scope["__scope.name__"] } : undefined),
					...(scope["__scope.version__"] ? { "otel.scope.version": scope["__scope.version__"] } : undefined),
				},
				resource,
			}
			return [row.series, { isTotal, record }]
		}),
	)
}

async function* pointsOf(ctx, from, to) {
	const real = await realPoints(ctx)
	for (const group of await metricGroupsOf(ctx, from, to, real)) {
		const names = group.map(literal).join(", ")
		const filter = `metric_name IN (${names}) AND ${real}`
		const series = await seriesOf(ctx, from, to, names)
		// A total that only grows becomes the difference to the point before, also over midnight.
		const before = await rowsOf(
			ctx,
			`SELECT toString(fingerprint) AS series, toString(argMax(value, unix_milli)) AS amount FROM ${SAMPLES.table} WHERE ${within(SAMPLES, from - LOOK_BACK, from, filter)} AND temporality = 'Cumulative' GROUP BY fingerprint`,
		)
		const totals = new Map(before.map((row) => [row.series, Number(row.amount)]))
		const select = "toString(fingerprint) AS series, toString(unix_milli) AS time, toString(value) AS amount"
		for await (const row of read(ctx, SAMPLES, select, from, to, filter)) {
			const found = series.get(row.series)
			if (found === undefined) continue
			let value = Number(row.amount)
			if (found.isTotal) {
				const last = totals.get(row.series)
				totals.set(row.series, value)
				if (last === undefined) continue
				// Lower than before: the process started again at zero.
				if (value >= last) value -= last
			}
			yield { ...found.record, time: new Date(Number(row.time)).toISOString(), value }
		}
	}
}

/** Points of a day, without the first one of a new total: it has no point to compare with. */
const countPoints = async (ctx, from, to) => {
	const totals = `SELECT fingerprint FROM ${SERIES} WHERE temporality = 'Cumulative' AND is_monotonic AND unix_milli >= ${from - BigInt(HOUR)} AND unix_milli < ${to}`
	const perSeries = `SELECT fingerprint, countIf(unix_milli >= ${from}) AS points, min(unix_milli) >= ${from} AS is_new FROM ${SAMPLES.table} WHERE ${within(SAMPLES, from - LOOK_BACK, to, await realPoints(ctx))} GROUP BY fingerprint`
	const [row] = await rowsOf(
		ctx,
		`SELECT toString(sum(points) - countIf(is_new AND fingerprint GLOBAL IN (${totals}))) AS records FROM (${perSeries})`,
	)
	return Number(row.records)
}

// ---------------------------------------------------------------------------------------------
// Dashboards, alerts and the rest. Older versions have other addresses, so newest first.

const get = async (ctx, path, query = {}) => {
	const { body } = await ctx.json(`${base(ctx)}/api/${path}?${new URLSearchParams(query)}`, {
		headers: { "signoz-api-key": ctx.env.SIGNOZ_API_KEY },
	})
	return body.data
}

/** SigNoz answers an address it does not know with its web page, and 501 where its edition has nothing. */
const isUnknown = (error) => [200, 404, 405, 501].includes(error.status)

const listOf = async (ctx, path, key) => {
	const found = []
	for (;;) {
		const data = await get(ctx, path, { limit: "200", offset: String(found.length), sort: "created_at", order: "asc" })
		const page = (Array.isArray(data) ? data : data?.[key]) ?? []
		found.push(...page)
		// A list without a total comes whole: SigNoz ignores the limit there.
		if (page.length === 0 || !(data.total > found.length)) return found
	}
}

/** The list at the first of these addresses that this version has, or null. */
const firstListOf = async (ctx, paths, key) => {
	for (const path of paths) {
		try {
			return { path, rows: await listOf(ctx, path, key) }
		} catch (error) {
			if (!isUnknown(error)) throw error
		}
	}
	return null
}

const DASHBOARDS = ["v2/dashboards", "v1/dashboards"]
const RULES = ["v3/rules", "v2/rules", "v1/rules"]

const needed = async (ctx, paths, key) => {
	const list = await firstListOf(ctx, paths, key)
	if (list === null) throw new Error(`${base(ctx)} has no list of ${key} at ${paths.join(" or ")}`)
	return list
}

const dashboardsOf = async (ctx) => {
	const { path, rows } = await needed(ctx, DASHBOARDS, "dashboards")
	const items = []
	for (const row of rows) {
		items.push({
			kind: "dashboard",
			source_id: row.id,
			source_url: `${base(ctx)}/dashboard/${row.id}`,
			name: row.spec?.display?.name || row.data?.title || row.name || row.id,
			definition: path === "v2/dashboards" && !row.legacy ? await get(ctx, `v2/dashboards/${row.id}`) : row,
			...(row.legacy
				? { reason: "In an old format that SigNoz's API can't hand out. Export its JSON in SigNoz to rebuild it." }
				: undefined),
		})
	}
	return items
}

const rulesOf = async (ctx) => {
	const { path, rows } = await needed(ctx, RULES, "rules")
	const items = []
	for (const row of rows) {
		items.push({
			kind: "alert",
			source_id: row.id,
			source_url: `${base(ctx)}/alerts/edit?ruleId=${row.id}`,
			name: row.alert,
			// The newest list leaves out the condition.
			definition: path === "v3/rules" ? await get(ctx, `v2/rules/${row.id}`) : row,
		})
	}
	return items
}

/** What else there is: address, key of the list, and what happens to it. */
const OTHERS = [
	{ type: "channel", paths: ["v2/notification_channels", "v1/channels"], key: "channels" },
	{ type: "routing", paths: ["v1/route_policies"] },
	{ type: "maintenance", paths: ["v1/downtime_schedules"] },
	{ type: "pipeline", paths: ["v2/log_pipelines", "v1/logs/pipelines/latest"], key: "pipelines" },
	{ type: "funnel", paths: ["v1/trace-funnels/list"] },
	{
		type: "view",
		paths: ["v2/saved_views"],
		state: "cannot_move",
		reason: "Saved views are made by hand in Maple. The definition has the filters.",
	},
	{
		type: "reduced-metric",
		paths: ["v2/metric_reduction_rules"],
		key: "rules",
		state: "cannot_move",
		reason: "SigNoz keeps this metric without some labels in tables of its own. Its past does not come along.",
	},
]

const othersOf = async (ctx) => {
	const items = []
	for (const { type, paths, key, ...outcome } of OTHERS) {
		let list
		try {
			list = await firstListOf(ctx, paths, key)
		} catch (error) {
			// Not in this plan, or not for this key.
			if (error.status !== 403 && error.status !== 451) throw error
			ctx.log(`could not list ${paths[0]}: SigNoz answered ${error.status}`)
		}
		for (const row of list?.rows ?? []) {
			const id = row.id ?? row.funnel_id
			items.push({
				kind: "other",
				source_id: `${type}:${id}`,
				name: row.displayName || row.spec?.displayName || row.metricName || row.funnel_name || row.name || String(id),
				// The settings of a channel hold its secrets.
				definition: type === "channel" ? { id, name: row.displayName ?? row.name, kind: row.kind ?? row.type } : row,
				...outcome,
			})
		}
	}
	return items
}

/** Metrics that don't come along, or not whole. */
const metricNotesOf = async (ctx, from, to) => {
	const derived = await countOf(ctx, SAMPLES, from, to, DERIVED)
	const exponential = await countOf(ctx, { ...SAMPLES, table: "signoz_metrics.distributed_exp_hist" }, from, to)
	const items = []
	if (derived.records > 0) {
		items.push({
			kind: "other",
			source_id: "span-metrics",
			name: "Metrics SigNoz calculates from spans (signoz_*)",
			state: "skipped",
			reason: "Maple calculates its own from the spans.",
		})
	}
	if (exponential.records > 0) {
		items.push({
			kind: "other",
			source_id: "exponential-histograms",
			name: "Percentiles of exponential histograms",
			state: "cannot_move",
			reason: "SigNoz keeps a sketch instead of the buckets. Count, sum, minimum and maximum come along.",
		})
	}
	return items
}

// ---------------------------------------------------------------------------------------------

const rangeOf = (source, start, end) => [tickOf(source, start), tickOf(source, end)]

export default {
	tool: "signoz",
	name: "SigNoz",
	env: {
		SIGNOZ_API_KEY: { about: "key of a service account with the role signoz-viewer" },
		SIGNOZ_URL: {
			about: "the address you open SigNoz at, such as https://acme.us.signoz.cloud",
			public: true,
		},
		SIGNOZ_CLICKHOUSE_URL: {
			about:
				"optional, for your own server with much data: https://user:password@host:8443 of its ClickHouse, or http://user:password@host:8123 inside a private network, with a user that may only read",
			default: "none",
		},
	},
	access: {
		url: "https://signoz.io/docs/manage/administrator-guide/iam/service-accounts/",
		about: "In SigNoz: Settings, Service Accounts, new account with the role signoz-viewer, then add a key to it",
	},

	async check(ctx) {
		const missing = []
		try {
			await get(ctx, "v1/downtime_schedules")
		} catch (error) {
			if (error.status === 401) {
				return { ok: false, problem: `${base(ctx)} does not accept SIGNOZ_API_KEY. It is wrong or has expired` }
			}
			if (error.status === 404 || error.status === 200) {
				return { ok: false, problem: `There is no SigNoz API at SIGNOZ_URL ${base(ctx)}` }
			}
			// Nice to have. The lists below are not.
			if (error.status !== 403) throw error
		}
		for (const [what, paths] of [
			["dashboards", DASHBOARDS],
			["alert rules", RULES],
		]) {
			try {
				if ((await firstListOf(ctx, paths, what)) === null) {
					return { ok: false, problem: `${base(ctx)} has no list of ${what}. This SigNoz may be too old, update it` }
				}
			} catch (error) {
				if (error.status !== 403) throw error
				missing.push(what)
			}
		}
		for (const { table } of [LOGS, SPANS, SAMPLES, { table: SERIES }]) {
			try {
				await columnsOf(ctx, table)
			} catch (error) {
				if (isDirect(ctx)) {
					if (![401, 403, 404].includes(error.status)) throw error
					return { ok: false, problem: `The ClickHouse user in SIGNOZ_CLICKHOUSE_URL can't read ${table}` }
				}
				if (isUnknown(error)) {
					return { ok: false, problem: "This SigNoz is too old for the query API v5. Update it or set SIGNOZ_CLICKHOUSE_URL" }
				}
				if (error.status !== 403) throw error
				missing.push("logs, traces and metrics with ClickHouse SQL")
				break
			}
		}
		if (missing.length === 0) return { ok: true }
		return { ok: false, problem: `The key may not read ${missing.join(" and ")}. Give its service account the role signoz-viewer` }
	},

	async inventory(ctx) {
		const now = Date.now()
		const holdingOf = async (signal, source, filter) => {
			const { records, oldest } = await countOf(ctx, source, ...rangeOf(source, now - LONGEST_RETENTION, now), filter)
			return { signal, records, days: records === 0 ? 0 : Math.ceil((now - Number(oldest)) / DAY) }
		}
		return {
			signals: [
				await holdingOf("logs", LOGS),
				await holdingOf("traces", SPANS),
				await holdingOf("metrics", SAMPLES, await realPoints(ctx)),
			],
			items: [
				...(await dashboardsOf(ctx)),
				...(await rulesOf(ctx)),
				...(await othersOf(ctx)),
				...(await metricNotesOf(ctx, ...rangeOf(SAMPLES, now - LONGEST_RETENTION, now))),
			],
		}
	},

	async *read({ signal, start, end }, ctx) {
		if (signal === "logs") yield* logsOf(ctx, ...rangeOf(LOGS, start, end))
		if (signal === "traces") yield* spansOf(ctx, ...rangeOf(SPANS, start, end))
		if (signal === "metrics") yield* pointsOf(ctx, ...rangeOf(SAMPLES, start, end))
	},

	async count({ signal, start, end }, ctx) {
		if (signal === "metrics") return countPoints(ctx, ...rangeOf(SAMPLES, start, end))
		const source = { logs: LOGS, traces: SPANS }[signal]
		return source ? (await countOf(ctx, source, ...rangeOf(source, start, end))).records : null
	},
}
