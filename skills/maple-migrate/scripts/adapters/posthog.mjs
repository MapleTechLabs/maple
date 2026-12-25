// PostHog, in the US or EU cloud or on your own server, to Maple's migration records
// (https://maple.dev/migrate/spec.md). One project per run.
//
// Events come from PostHog's file download exports, a day at a time. PostHog bills them like batch
// exports, by row. Issues, logs and traces come from their own APIs.
// PostHog has no services, so the service of an event or issue is the library that sent it (`web`,
// `posthog-node`, `posthog-ios`). Map each to the service that uses it in .maple-migration/services.json:
// { "web": "storefront", "posthog-node": "checkout-api" }. Logs and traces have a service.name.
import { pipeline, Readable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import { createGunzip } from "node:zlib"

const DAY_MS = 86_400_000
const cut = (text, length) => (typeof text === "string" && text.length > length ? text.slice(0, length) : text)
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)
/** PostHog's times are UTC, some without saying so. Keeps the microseconds. */
const utc = (text) => {
	const time = text.replace(" ", "T").replace(/\+00:00$/, "Z")
	return /(Z|[+-]\d\d:\d\d)$/.test(time) ? time : `${time}Z`
}

/** Events are sent to `us.i.posthog.com`, the API is at `us.posthog.com`. */
const appOf = (ctx) => ctx.env.POSTHOG_URL.replace(/\/+$/, "").replace(/\.i\.posthog\.com$/, ".posthog.com")
const pageOf = (ctx, path) => `${appOf(ctx)}/project/${ctx.env.POSTHOG_PROJECT_ID}/${path}`
const apiOf = (ctx, path) => `${appOf(ctx)}/api/projects/${ctx.env.POSTHOG_PROJECT_ID}/${path}`
const auth = (ctx) => ({ authorization: `Bearer ${ctx.env.POSTHOG_PERSONAL_API_KEY}` })

const get = async (ctx, path, query = {}) =>
	(await ctx.json(apiOf(ctx, `${path}?${new URLSearchParams(query)}`), { headers: auth(ctx) })).body

const post = async (ctx, path, body) => {
	const answer = await ctx.json(apiOf(ctx, path), {
		method: "POST",
		headers: { ...auth(ctx), "content-type": "application/json" },
		body: JSON.stringify(body),
	})
	return answer.body
}

const isMissingScope = (error) => error.status === 403 && /scope/i.test(error.text)

/** Null for a product this server or plan does not have. A missing scope is still an error. */
const ifThere = (request) =>
	request.catch((error) => {
		if (error.status === 404 || error.status === 402 || (error.status === 403 && !isMissingScope(error))) return null
		throw error
	})

const all = async (ctx, path, query) => {
	const found = []
	for (;;) {
		const page = await ifThere(get(ctx, path, { ...query, limit: "100", offset: String(found.length) }))
		found.push(...(page?.results ?? []))
		if (!page?.next || page.results.length === 0) return found
	}
}

/** One small question in PostHog's SQL. Not for events themselves: PostHog wants those exported. */
const ask = async (ctx, query) => {
	const { results } = await post(ctx, "query/", {
		name: "Maple migration",
		query: { kind: "HogQLQuery", query, modifiers: { convertToProjectTimezone: false } },
	})
	return results
}

// ---------------------------------------------------------------------------------------------
// Events

/** PostHog's own events that Maple takes. Every other name with a `$` is refused there. */
const TAKEN = ["$pageview", "$screen", "$identify", "$groupidentify"]
/** The frequent ones of the others, left out of the export because every row costs. */
const NOISE = [
	"$autocapture",
	"$pageleave",
	"$web_vitals",
	"$rageclick",
	"$dead_click",
	"$$heatmap",
	"$feature_flag_called",
	"$exception",
	"$set",
]
const isTaken = (name) => !name.startsWith("$") || TAKEN.includes(name)
const TAKEN_SQL = `(NOT startsWith(event, '$') OR event IN (${TAKEN.map((name) => `'${name}'`).join(", ")}))`

/** What PostHog adds to an event and a person looks for. Everything the app set itself is kept. */
const KEPT = (
	"$pathname $referrer $referring_domain $browser $browser_version $os $os_version $device_type " +
	"$device_model $app_name $app_version $geoip_country_code $geoip_city_name $screen_name " +
	"$group_type $group_key $groups $lib_version"
).split(" ")

const propertiesOf = (properties, ctx) => {
	const kept = {}
	for (const [key, value] of Object.entries(properties)) {
		if (!key.startsWith("$") && key !== "token" && key !== "distinct_id") kept[key] = value
	}
	// Last, because Maple keeps the first 32.
	for (const key of KEPT) kept[key] = properties[key]
	const flat = ctx.attributes(kept)
	for (const [key, value] of Object.entries(flat)) flat[key] = cut(value, 10_000)
	return flat
}

const eventRecord = (row, ctx) => {
	const properties = row.properties ?? {}
	const id = cut(row.distinct_id, 500) || null
	// Browsers and phones say whether somebody was signed in. A server sends the id of a user.
	const isAnonymous =
		properties.$is_identified === false ||
		properties.$process_person_profile === false ||
		(id !== null && id === properties.$device_id)
	const url = row.event === "$screen" ? properties.$screen_name : properties.$current_url
	return {
		type: "event",
		time: utc(row.timestamp),
		// A page view needs its address. Without one it is kept as an event of the app.
		name: row.event === "$pageview" && !url ? "pageview" : cut(row.event, 500),
		user_id: isAnonymous ? null : id,
		anonymous_id: isAnonymous ? id : cut(properties.$anon_distinct_id ?? properties.$device_id, 500) || null,
		session_id: properties.$session_id || null,
		service: properties.$lib || null,
		url: cut(url, 4000) || null,
		properties: propertiesOf(properties, ctx),
		source_id: row.uuid,
	}
}

const moment = (date) => `toDateTime64('${date.toISOString().slice(0, -1).replace("T", " ")}', 3, 'UTC')`
const within = (start, end) => `timestamp >= ${moment(start)} AND timestamp < ${moment(end)} AND ${TAKEN_SQL}`

const countEvents = async (ctx, start, end) => {
	const [[count]] = await ask(ctx, `SELECT count(DISTINCT uuid) FROM events WHERE ${within(start, end)}`)
	return count
}

/** The days on which the events of this period reached PostHog, the one with the most first. */
const arrivalsOf = (ctx, start, end) =>
	ask(
		ctx,
		`SELECT formatDateTime(toTimeZone(created_at, 'UTC'), '%Y-%m-%d') AS day, count(DISTINCT uuid) AS events FROM events WHERE ${within(start, end)} GROUP BY day ORDER BY events DESC LIMIT 10000`,
	)

/** Exports of this run by day of arrival. PostHog keeps the files for a week. */
const exports = new Map()

/** Everything that reached PostHog on a day, as the addresses of its files. */
const exportOf = async (ctx, day) => {
	if (exports.has(day)) return exports.get(day)
	const start = new Date(`${day}T00:00:00.000Z`)
	const dayEnd = start.getTime() + DAY_MS
	// The end may not be in the future, by PostHog's clock.
	const end = Math.min(dayEnd, Date.now() - 60_000)
	const { id } = await post(ctx, "file_download_batch_exports/", {
		model: "events",
		exclude: NOISE,
		data_interval_start: start.toISOString(),
		data_interval_end: new Date(end).toISOString(),
		file: { format: "JSONLines", compression: "gzip", max_size_mb: 100 },
	})
	let waited = 0
	for (let pause = 500; ; pause = Math.min(pause * 2, 15_000)) {
		const run = await get(ctx, `file_download_batch_exports/${id}/`)
		if (run.status === "Completed") {
			const files = run.files.map((file) => `file_download_batch_exports/${id}/download/${file}/`)
			if (end === dayEnd) exports.set(day, files)
			return files
		}
		if (run.status !== "Starting" && run.status !== "Running") {
			throw new Error(`PostHog's export of ${day} ended as ${run.status}: ${run.error ?? "no reason given"}`)
		}
		await ctx.sleep(pause)
		const minutes = Math.floor((waited + pause) / 60_000)
		if (minutes > Math.floor(waited / 60_000)) ctx.log(`PostHog is still making its export of ${day}, ${minutes} min so far`)
		waited += pause
	}
}

const openFile = async (ctx, path) => {
	// The answer points to storage with an address that is signed. The key stays here.
	const answer = await ctx.fetch(apiOf(ctx, path), { headers: auth(ctx), redirect: "manual" })
	const target = answer.headers.get("location")
	const file = target ? await ctx.fetch(new URL(target, appOf(ctx))) : answer
	if (!file.ok) {
		throw Object.assign(new Error(`PostHog's file download answered ${file.status}`), { status: file.status })
	}
	return file
}

async function* textOf(file) {
	const decoder = new StringDecoder("utf8")
	// `fetch` has unpacked it already when the server names the packing.
	const isUnpacked = file.headers.get("content-encoding") === "gzip"
	const bytes = isUnpacked ? file.body : pipeline(Readable.fromWeb(file.body), createGunzip(), () => {})
	for await (const chunk of bytes) yield decoder.write(Buffer.from(chunk))
}

/** The rows of an exported file. After a lost connection it goes on behind the last row handed out. */
async function* rowsOf(ctx, path) {
	let done = 0
	for (let attempt = 1; ; attempt++) {
		try {
			let line = 0
			let rest = ""
			for await (const text of textOf(await openFile(ctx, path))) {
				const lines = (rest + text).split("\n")
				rest = lines.pop()
				for (const row of lines) {
					line += 1
					if (line <= done) continue
					const parsed = JSON.parse(row)
					done = line
					yield parsed
				}
			}
			if (rest !== "") yield JSON.parse(rest)
			return
		} catch (error) {
			if (attempt === 5) throw error
			ctx.log(`the download broke off after ${done} rows, going on from there`)
			await ctx.sleep(1000 * attempt)
		}
	}
}

/** Remembers ids by 64 of their random bits: a day can have more than fit into a Set. */
const makeSeen = (expected) => {
	const slots = 2 ** Math.ceil(Math.log2(expected * 2 + 1024))
	const table = new Uint32Array(slots * 2)
	/** Whether the id is new. */
	return (uuid) => {
		const high = parseInt(uuid.slice(-8), 16)
		// Never 0, which marks a free slot.
		const low = Math.max(1, parseInt(uuid.slice(-17, -8).replace("-", ""), 16))
		let slot = high % slots
		while (table[slot * 2 + 1] !== 0) {
			if (table[slot * 2] === high && table[slot * 2 + 1] === low) return false
			slot = (slot + 1) % slots
		}
		table[slot * 2] = high
		table[slot * 2 + 1] = low
		return true
	}
}

/**
 * The events of one day. PostHog exports by the time an event arrived, and a phone sends some hours or
 * days late. So this reads the exports of the day itself, the day after, and the other days on which
 * PostHog says events of this day arrived, until it has as many as PostHog counts.
 */
async function* eventsOf(ctx, day, start, end) {
	const arrivals = await arrivalsOf(ctx, start, end)
	const expected = arrivals.reduce((sum, [, events]) => sum + events, 0)
	if (expected === 0) return
	const isNew = makeSeen(expected)
	const next = dayOf(start.getTime() + DAY_MS)
	let read = 0
	for (const arrival of new Set([day, next, ...arrivals.map(([arrived]) => arrived)])) {
		const missing = expected - read
		if (missing <= 0) return
		if (new Date(arrival).getTime() > Date.now() - 120_000) continue
		// Files as large as this day's, for a handful of events, are not worth it. Those of a small day are.
		if (arrival !== day && arrival !== next && expected > 100_000 && missing * 1000 < expected) {
			ctx.log(`${missing} of ${expected} events of ${day} reached PostHog on other days and are left out`)
			return
		}
		for (const file of await exportOf(ctx, arrival)) {
			for await (const row of rowsOf(ctx, file)) {
				const time = new Date(utc(row.timestamp))
				if (time < start || time >= end || !isTaken(row.event) || !isNew(row.uuid)) continue
				read += 1
				yield eventRecord(row, ctx)
			}
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Logs and traces: pages with a cursor of time and id, so equal times at a border are no problem.

const hexId = (id, length) => {
	const hex = (id ?? "").toLowerCase()
	return hex.length === length && /[1-9a-f]/.test(hex) ? hex : null
}
const environmentOf = (resource) =>
	cut(resource["deployment.environment.name"] || resource["deployment.environment"], 500) || null

const logRecord = (row, ctx) => ({
	type: "log",
	time: utc(row.timestamp),
	// OpenTelemetry's own name for a process that did not say who it is.
	service: cut(row.resource_attributes["service.name"], 500) || "unknown_service",
	environment: environmentOf(row.resource_attributes),
	severity:
		["trace", "debug", "info", "warn", "error", "fatal"].find((name) =>
			(row.severity_text ?? "").toLowerCase().startsWith(name),
		) ?? null,
	body: cut(row.body, 256_000),
	trace_id: hexId(row.trace_id, 32),
	span_id: hexId(row.span_id, 16),
	attributes: ctx.attributes({ ...row.attributes, "otel.scope.name": row.instrumentation_scope || null }),
	resource: ctx.attributes(row.resource_attributes),
	source_id: row.uuid,
})

/** Null for a span without the ids that every span needs. */
const spanRecord = (row, ctx) => {
	const trace_id = hexId(row.trace_id, 32)
	const span_id = hexId(row.span_id, 16)
	if (!trace_id || !span_id) return null
	const thrown = row.events?.findLast((event) => event.name === "exception")?.attributes
	return {
		type: "span",
		trace_id,
		span_id,
		parent_span_id: hexId(row.parent_span_id, 16),
		name: cut(row.name, 500) || "unnamed",
		kind: [null, "internal", "server", "client", "producer", "consumer"][row.kind] ?? null,
		service: cut(row.service_name, 500) || "unknown_service",
		environment: environmentOf(row.resource_attributes),
		time: utc(row.timestamp),
		duration_ms: row.duration_nano / 1e6,
		status: [null, "ok", "error"][row.status_code] ?? null,
		attributes: ctx.attributes(row.attributes),
		resource: ctx.attributes(row.resource_attributes),
		exception: thrown?.["exception.type"]
			? {
					type: cut(thrown["exception.type"], 500),
					message: cut(thrown["exception.message"], 10_000),
					stack: cut(thrown["exception.stacktrace"], 64_000),
				}
			: null,
	}
}

const TELEMETRY = {
	logs: { list: "logs/query/", count: "logs/count/", query: { orderBy: "earliest" }, record: logRecord },
	traces: {
		list: "tracing/spans/query/",
		count: "tracing/spans/count/",
		query: {
			orderBy: "timestamp",
			orderDirection: "ASC",
			// Every span on its own, not only the first of each trace.
			rootSpans: false,
			flatSpans: true,
			includeEvents: true,
		},
		record: spanRecord,
	},
}
const between = (start, end) => ({ date_from: start.toISOString(), date_to: end.toISOString() })

async function* telemetryOf(ctx, signal, start, end) {
	const { list, query, record } = TELEMETRY[signal]
	let after = null
	let leftOut = 0
	do {
		const page = await post(ctx, list, { query: { ...query, dateRange: between(start, end), limit: 1000, ...(after && { after }) } })
		for (const row of page.results) {
			const time = new Date(utc(row.timestamp))
			if (time < start || time >= end) continue
			const made = record(row, ctx)
			if (made) yield made
			else leftOut += 1
		}
		after = page.hasMore ? page.nextCursor : null
	} while (after)
	if (leftOut > 0) ctx.log(`${leftOut} spans of ${dayOf(start)} have no valid trace or span id and are left out`)
}

const countTelemetry = async (ctx, signal, start, end) =>
	(await post(ctx, TELEMETRY[signal].count, { query: { dateRange: between(start, end) } })).count

/** Counted day by day: PostHog gives up on a long period with many rows. */
const telemetryHolding = async (ctx, signal) => {
	const now = new Date()
	const { list, query } = TELEMETRY[signal]
	const { results } = await post(ctx, list, {
		query: { ...query, dateRange: between(new Date(now - 90 * DAY_MS), now), limit: 1 },
	})
	if (results.length === 0) return { signal, days: 0, records: 0 }
	const days = Math.ceil((now - new Date(utc(results[0].timestamp))) / DAY_MS)
	let records = 0
	for (let back = days; back > 0; back--) {
		const from = new Date(now - back * DAY_MS)
		records += await countTelemetry(ctx, signal, from, new Date(from.getTime() + DAY_MS))
	}
	return { signal, days, records }
}

// ---------------------------------------------------------------------------------------------
// Issues of the last 90 days

const ISSUE_PERIOD = { dateRange: { date_from: "-90d" }, filterTestAccounts: false }

async function* issuePages(ctx) {
	let offset = 0
	while (offset !== undefined) {
		const page = await post(ctx, "error_tracking/query/issues/", {
			...ISSUE_PERIOD,
			status: "all",
			// Oldest first, so a new issue does not move the pages.
			orderBy: "first_seen",
			orderDirection: "ASC",
			limit: 100,
			offset,
		})
		yield page.results
		offset = page.hasMore ? page.nextOffset : undefined
	}
}

/** One frame the way the language prints it, so Maple recognises the same error when it comes again. */
const frameLine = (frame) => {
	const name = frame.resolved_name ?? frame.mangled_name ?? "<anonymous>"
	const file = frame.source ?? "<unknown>"
	const line = frame.line ?? 0
	switch (frame.lang) {
		case "python":
			return `  File "${file}", line ${line}, in ${name}`
		case "ruby":
			return `    from ${file}:${line}:in '${name}'`
		case "go":
			return `${name}\n\t${file}:${line}`
		case "java":
			return `\tat ${name}(${file}:${line})`
		default:
			return `    at ${name} (${file}:${line}${frame.column ? `:${frame.column}` : ""})`
	}
}

const stackOf = (exception) => {
	const frames = exception?.stacktrace?.frames
	if (!frames?.length) return null
	// PostHog lists the outermost call first. Only Python prints it like that.
	const lines = frames.map(frameLine)
	const head = `${exception.type}: ${exception.value ?? ""}`
	return cut(
		frames[0].lang === "python"
			? ["Traceback (most recent call last):", ...lines, head].join("\n")
			: [head, ...lines.reverse()].join("\n"),
		64_000,
	)
}

const issueRecord = async (issue, ctx) => {
	const { results } = await post(ctx, "error_tracking/query/issue_events/", {
		...ISSUE_PERIOD,
		issueId: issue.id,
		limit: 1,
		include: ["exception", "stacktrace"],
		onlyAppFrames: false,
	})
	const exception = results[0]?.properties.$exception_list?.[0]
	const type = exception?.type || issue.name || "Error"
	const message = exception?.value || issue.description
	return {
		type: "issue",
		source_id: issue.id,
		url: pageOf(ctx, `error_tracking/${issue.id}`),
		title: cut([issue.name || type, issue.description].filter(Boolean).join(": "), 500),
		service: issue.library || "unknown_service",
		status: { resolved: "resolved", suppressed: "ignored", archived: "ignored" }[issue.status] ?? "open",
		level: { critical: "fatal", high: "error", medium: "warning", low: "info" }[issue.severity] ?? null,
		first_seen: utc(issue.first_seen),
		last_seen: utc(issue.last_seen ?? issue.first_seen),
		count: Math.round(issue.aggregations?.occurrences ?? 0),
		exception: { type: cut(type, 500), message: cut(message, 10_000), stack: stackOf(exception) },
	}
}

/** Those seen last first. */
async function* issuesOf(ctx) {
	const issues = []
	for await (const page of issuePages(ctx)) issues.push(...page)
	const seen = (issue) => new Date(utc(issue.last_seen ?? issue.first_seen))
	issues.sort((one, other) => seen(other) - seen(one))
	for (let from = 0; from < issues.length; from += 3) {
		yield* await Promise.all(issues.slice(from, from + 3).map((issue) => issueRecord(issue, ctx)))
	}
}

// ---------------------------------------------------------------------------------------------
// Inventory

/** Products of PostHog that don't move: their list, id, name, state and why. */
const PRODUCTS = [
	["feature_flags/", "feature-flags", "Feature flags", "stays", "Maple has no feature flags."],
	["experiments/", "experiments", "Experiments", "stays", "Maple has no experiments."],
	["surveys/", "surveys", "Surveys", "stays", "Maple has no surveys. Answers come along as events."],
	[
		"cohorts/",
		"cohorts",
		"Cohorts",
		"cannot_move",
		"Maple has no saved cohorts. Its query_cohort tool answers who did one thing and not another.",
	],
	[
		"actions/",
		"actions",
		"Actions",
		"cannot_move",
		"Maple has no saved groups of events. Dashboards name the events themselves.",
	],
	["notebooks/", "notebooks", "Notebooks", "cannot_move", "Maple has no notebooks."],
	[
		"hog_functions/?type=destination",
		"destinations",
		"Data pipeline destinations",
		"stays",
		"Maple does not forward events to other tools.",
	],
]

const productsOf = async (ctx) => {
	const items = []
	for (const [path, source_id, name, state, reason] of PRODUCTS) {
		const [list, type] = path.split("?type=")
		const page = await ifThere(get(ctx, list, { limit: "1", ...(type && { type }) }))
		const count = page?.count ?? page?.results.length ?? 0
		if (count > 0) items.push({ kind: "other", source_id, name: `${name} (${count})`, state, reason })
	}
	const recordings = await ifThere(get(ctx, "session_recordings/", { limit: "1", date_from: "-90d" }))
	if (recordings?.results.length > 0) {
		items.push({
			kind: "other",
			source_id: "session-recordings",
			name: "Session recordings",
			state: "cannot_move",
			reason: "PostHog has no export for recordings. New sessions are recorded in Maple.",
		})
	}
	return items
}

/** Definitions come with their last results. Those are data, not definition. */
const withoutResults = (definition) =>
	JSON.parse(JSON.stringify(definition, (key, value) => (key === "result" ? undefined : value)))

const definitionsOf = async (ctx) => {
	const items = []
	for (const { id, name } of await all(ctx, "dashboards/")) {
		items.push({
			kind: "dashboard",
			source_id: String(id),
			source_url: pageOf(ctx, `dashboard/${id}`),
			name: name || `Dashboard ${id}`,
			definition: withoutResults(await get(ctx, `dashboards/${id}/`)),
		})
	}
	for (const { id, short_id, name, derived_name, dashboard_tiles } of await all(ctx, "insights/", {
		saved: "true",
		basic: "true",
	})) {
		if (dashboard_tiles?.some((tile) => !tile.deleted)) continue
		items.push({
			// A chart in Maple lives on a dashboard, so that is what this one becomes a part of.
			kind: "dashboard",
			source_id: `insight:${short_id}`,
			source_url: pageOf(ctx, `insights/${short_id}`),
			name: name || derived_name || `Insight ${short_id}`,
			definition: withoutResults(await get(ctx, `insights/${id}/`)),
		})
	}
	for (const alert of await all(ctx, "alerts/")) {
		items.push({
			kind: "alert",
			source_id: alert.id,
			source_url: alert.insight?.short_id ? pageOf(ctx, `insights/${alert.insight.short_id}`) : null,
			name: alert.name || `Alert ${alert.id}`,
			definition: withoutResults(alert),
		})
	}
	for (const alert of await all(ctx, "logs/alerts/")) {
		items.push({ kind: "alert", source_id: `logs:${alert.id}`, name: alert.name, definition: alert })
	}
	// Alerts for new and reopened issues are functions that listen to PostHog's own events.
	for (const fn of await all(ctx, "hog_functions/", { type: "internal_destination" })) {
		if (!JSON.stringify(fn.filters ?? {}).includes("$error_tracking")) continue
		items.push({ kind: "alert", source_id: `errors:${fn.id}`, name: fn.name || `Alert ${fn.id}`, definition: fn })
	}
	return items
}

const eventHolding = async (ctx) => {
	for (const days of [2600, 365, 30]) {
		try {
			const [[records, oldest]] = await ask(
				ctx,
				`SELECT count(), toString(min(timestamp)) FROM events WHERE ${within(new Date(Date.now() - days * DAY_MS), new Date())}`,
			)
			if (records === 0) return { signal: "events", days: 0, records }
			return { signal: "events", days: Math.ceil((Date.now() - new Date(utc(oldest))) / DAY_MS), records }
		} catch (error) {
			// PostHog stops a question after ten seconds. Ask for less, at last for what Maple takes.
			if (![400, 504, 512, 513].includes(error.status) || days === 30) throw error
		}
	}
}

/** PostHog's own events that stay behind, with how many there were. */
const leftOutEvents = async (ctx) => {
	const names = await ask(
		ctx,
		`SELECT event, count() AS events FROM events WHERE timestamp >= ${moment(new Date(Date.now() - 30 * DAY_MS))} AND NOT ${TAKEN_SQL} GROUP BY event ORDER BY events DESC LIMIT 100`,
	)
	return names.map(([name, events]) => ({
		kind: "other",
		source_id: `event:${name}`,
		name: `${name} events (${events} in 30 days)`,
		state: "cannot_move",
		reason:
			name === "$exception"
				? "Maple imports the issue of these errors, with its last one as the example, not every single error."
				: "An event of PostHog's own. Maple imports page views, screen views, identify calls and your own events.",
	}))
}

/** One request per scope that only works with it. */
const SCOPES = {
	"project:read": (ctx) => get(ctx, ""),
	"query:read": (ctx) => ask(ctx, "SELECT 1"),
	"batch_export:read": (ctx) => get(ctx, "file_download_batch_exports/", { limit: "1" }),
	// Without a body it starts nothing, and is refused for the scope first.
	"batch_export:write": (ctx) => post(ctx, "file_download_batch_exports/", {}),
	"error_tracking:read": (ctx) => get(ctx, "error_tracking/issues/", { limit: "1" }),
	"logs:read": (ctx) => get(ctx, "logs/has_logs/"),
	"tracing:read": (ctx) => get(ctx, "tracing/spans/has_spans/"),
	"metrics:read": (ctx) => get(ctx, "metrics/has_metrics/"),
	"dashboard:read": (ctx) => get(ctx, "dashboards/", { limit: "1" }),
	"insight:read": (ctx) => get(ctx, "insights/", { limit: "1", basic: "true" }),
	"alert:read": (ctx) => get(ctx, "alerts/", { limit: "1" }),
	"feature_flag:read": (ctx) => get(ctx, "feature_flags/", { limit: "1" }),
	"experiment:read": (ctx) => get(ctx, "experiments/", { limit: "1" }),
	"survey:read": (ctx) => get(ctx, "surveys/", { limit: "1" }),
	"cohort:read": (ctx) => get(ctx, "cohorts/", { limit: "1" }),
	"action:read": (ctx) => get(ctx, "actions/", { limit: "1" }),
	"notebook:read": (ctx) => get(ctx, "notebooks/", { limit: "1" }),
	"hog_function:read": (ctx) => get(ctx, "hog_functions/", { limit: "1" }),
	"session_recording:read": (ctx) => get(ctx, "session_recordings/", { limit: "1" }),
}
/** The scopes to pick for a key. In PostHog the write scope of a thing includes its read scope. */
const SCOPE_LIST = Object.keys(SCOPES)
	.filter((scope) => scope !== "batch_export:read")
	.join(", ")

export default {
	tool: "posthog",
	name: "PostHog",
	env: {
		POSTHOG_PERSONAL_API_KEY: {
			about: `personal API key (phx_, not the project's phc_ key) for the project, with ${SCOPE_LIST}`,
		},
		POSTHOG_PROJECT_ID: { about: "the number of the project, as in its address", public: true },
		POSTHOG_URL: {
			about: "https://eu.posthog.com for a project in the EU, or the address of your own server",
			default: "https://us.posthog.com",
			public: true,
		},
	},
	access: {
		url: "https://app.posthog.com/settings/user-api-keys",
		about: `Create personal API key, access to this project only, scopes ${SCOPE_LIST}. Batch export needs write because PostHog makes the files with events on request. It bills exported rows like batch exports.`,
	},

	async check(ctx) {
		const missing = []
		for (const [scope, probe] of Object.entries(SCOPES)) {
			try {
				await probe(ctx)
			} catch (error) {
				if (error.status === 401) {
					return { ok: false, problem: `${appOf(ctx)} does not accept POSTHOG_PERSONAL_API_KEY` }
				}
				if (isMissingScope(error)) missing.push(scope)
				else if (scope === "project:read" && [403, 404].includes(error.status)) {
					return { ok: false, problem: `${appOf(ctx)} has no project ${ctx.env.POSTHOG_PROJECT_ID} for this key` }
				} else if (scope.startsWith("batch_export") && error.status === 404) {
					return { ok: false, problem: "This PostHog server is too old to export files. Update it first." }
				} else if (![400, 402, 403, 404].includes(error.status)) throw error
			}
		}
		return missing.length === 0 ? { ok: true } : { ok: false, problem: `The key has no ${missing.join(", no ")}` }
	},

	async inventory(ctx) {
		const signals = [await eventHolding(ctx)]
		let issues = null
		if (await ifThere(get(ctx, "error_tracking/issues/", { limit: "1" }))) {
			issues = 0
			for await (const page of issuePages(ctx)) issues += page.length
		}
		if (issues !== null) signals.push({ signal: "issues", days: 90, records: issues })
		if ((await ifThere(get(ctx, "logs/has_logs/")))?.hasLogs) signals.push(await telemetryHolding(ctx, "logs"))
		if ((await ifThere(get(ctx, "tracing/spans/has_spans/")))?.hasSpans) {
			signals.push(await telemetryHolding(ctx, "traces"))
		}
		if ((await ifThere(get(ctx, "metrics/has_metrics/")))?.hasMetrics) {
			signals.push({
				signal: "metrics",
				unavailable: "PostHog's API hands out the newest 1,000 points of a metric and has no pages for the rest.",
			})
		}
		return {
			signals,
			items: [
				...(await definitionsOf(ctx)),
				...(await productsOf(ctx)),
				...(await leftOutEvents(ctx)),
				{
					kind: "other",
					source_id: "person-properties",
					name: "Person and group properties",
					state: "cannot_move",
					reason: "The import takes events, not profiles. They fill again with the next identify call to Maple.",
				},
			],
		}
	},

	async *read({ signal, day, start, end }, ctx) {
		if (signal === "events") yield* eventsOf(ctx, day, start, end)
		else if (signal === "issues") yield* issuesOf(ctx)
		else yield* telemetryOf(ctx, signal, start, end)
	},

	async count({ signal, start, end }, ctx) {
		if (signal === "issues") return null
		return signal === "events" ? countEvents(ctx, start, end) : countTelemetry(ctx, signal, start, end)
	},
}
