// Datadog, on any of its sites, to Maple's migration records (https://maple.dev/migrate/spec.md).
//
// Logs and spans are what Datadog still has in its index, in full. Metrics are those a dashboard, monitor
// or SLO uses, one point per minute, split by service, env, host and the tags those queries name. Datadog
// hands out metrics only as aggregates:
//   count, rate    counter with the metric's name
//   gauge          gauge with the metric's name, the average of what the split leaves together. Where a
//                  query uses sum, min or max, one more gauge with that at the end: `queue.size.max`
//   distribution   one metric per aggregate the queries use: `checkout.time.count` and `.sum` as
//                  counters, `.avg`, `.max`, `.p95` as gauges. The single values are not in the API.
// Names and tags of metrics stay as they are in Datadog, so queries can be translated one to one. Where
// Datadog has another metric called `queue.size.max`, that one keeps the name and ours is `queue.size.max_2`.

const DAY_MS = 86_400_000
/** Datadog keeps metrics for 15 months, and no log index longer than that. */
const LONGEST_DAYS = 456
/** Indexed spans stay for 15 or 30 days. */
const SPAN_DAYS = 31
/** A series has at most 1,500 points per answer, a day at this step has 1,440. */
const METRIC_STEP_S = 60

/** Value of DD_SITE to the address of the web app. The API is at api.<site>. */
const SITES = {
	"datadoghq.com": "app.datadoghq.com",
	"us3.datadoghq.com": "us3.datadoghq.com",
	"us5.datadoghq.com": "us5.datadoghq.com",
	"datadoghq.eu": "app.datadoghq.eu",
	"ap1.datadoghq.com": "ap1.datadoghq.com",
	"ap2.datadoghq.com": "ap2.datadoghq.com",
	"uk1.datadoghq.com": "uk1.datadoghq.com",
	"ddog-gov.com": "app.ddog-gov.com",
	"us2.ddog-gov.com": "us2.ddog-gov.com",
}

const cut = (text, length) => (text.length > length ? text.slice(0, length) : text)
const daysAgo = (days) => new Date(Date.now() - days * DAY_MS)

const isToken = (key) => /^dd[sp]at_/.test(key)

/** A site by its name, or an address. The keys go over plain HTTP to this machine only. */
const isSite = (site) => {
	if (Object.hasOwn(SITES, site)) return true
	if (!site.includes("://") || !URL.canParse(site)) return false
	const { protocol, hostname } = new URL(site)
	return protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname))
}
const wrongSite = (site) => `DD_SITE is ${site}. It has to be one of ${Object.keys(SITES).join(", ")}`

const call = (ctx, path, query = {}, body) => {
	const { DD_SITE: site, DD_APP_KEY: key, DD_API_KEY: apiKey } = ctx.env
	if (!isSite(site)) throw new Error(wrongSite(site))
	const base = site.includes("://") ? site.replace(/\/+$/, "") : `https://api.${site}`
	return ctx.json(`${base}${path}?${new URLSearchParams(query)}`, {
		headers: {
			...(isToken(key)
				? { authorization: `Bearer ${key}` }
				: { "dd-api-key": apiKey, "dd-application-key": key }),
			...(body && { "content-type": "application/json" }),
		},
		...(body && { method: "POST", body: JSON.stringify(body) }),
	})
}
const get = async (ctx, path, query) => (await call(ctx, path, query)).body
const post = async (ctx, path, body, query) => (await call(ctx, path, query, body)).body

/** Asks until there are no more. `query` gets the number of the page and how many entries came before. */
const all = async (ctx, path, query, entriesOf = (body) => body.data) => {
	const found = []
	for (let page = 0; ; page++) {
		const entries = entriesOf(await get(ctx, path, query(page, found.length)))
		if (!entries?.length) return found
		found.push(...entries)
	}
}

// ---------------------------------------------------------------------------------------------
// Logs and spans: the same search, by time and with a cursor, in two wrappings.

const LOGS = {
	path: "/api/v2/logs",
	limit: 5000,
	search: (attributes) => attributes,
	aggregate: (attributes) => attributes,
	counted: (body) => body.data?.buckets?.[0]?.computes?.c0,
}
const SPANS = {
	path: "/api/v2/spans",
	limit: 1000,
	search: (attributes) => ({ data: { type: "search_request", attributes } }),
	aggregate: (attributes) => ({ data: { type: "aggregate_request", attributes } }),
	counted: (body) => body.data?.[0]?.attributes.compute.c0,
}

const filterOf = (start, end, tier, query = "*") => ({
	query,
	from: start.toISOString(),
	to: end.toISOString(),
	...(tier && { storage_tier: tier }),
})

/** Datadog answers with what it has so far when a search takes too long. Only complete answers count. */
const complete = async (ctx, path, body) => {
	for (let wait = 1000; wait <= 32_000; wait *= 2) {
		const answer = await call(ctx, path, {}, body)
		if (answer.body.meta?.status !== "timeout") {
			for (const { title, detail } of answer.body.meta?.warnings ?? []) {
				ctx.log(`Datadog warns: ${title} ${detail ?? ""}`)
			}
			return answer
		}
		if (wait < 32_000) await ctx.sleep(wait)
	}
	throw Object.assign(new Error(`Datadog did not finish ${path} in time, six times in a row`), { status: 504 })
}

const page = (ctx, kind, { start, end, tier, query, cursor, sort = "timestamp", limit = kind.limit }) =>
	complete(
		ctx,
		`${kind.path}/events/search`,
		kind.search({
			filter: filterOf(start, end, tier, query),
			sort,
			page: { limit, ...(cursor && { cursor }) },
		}),
	)

/** The time Datadog searches and sorts by. That of a span is its end. */
const timeOf = ({ attributes }) => new Date(attributes.timestamp ?? attributes.end_timestamp)
const startOf = ({ attributes }) => new Date(attributes.start_timestamp)

/** Every entry of a time range, oldest first unless `sort` says otherwise. */
async function* entriesOf(ctx, kind, range) {
	let cursor
	do {
		const { body } = await page(ctx, kind, { ...range, cursor })
		if (!body.data?.length) return
		yield* body.data
		cursor = body.meta?.page?.after
	} while (cursor)
}

const countOf = async (ctx, kind, start, end, tier) => {
	const { body } = await complete(
		ctx,
		`${kind.path}/analytics/aggregate`,
		kind.aggregate({ compute: [{ aggregation: "count" }], filter: filterOf(start, end, tier) }),
	)
	return kind.counted(body) ?? 0
}

/** Entries before `end`. Datadog can count those of the first moment after it too. */
const countBefore = async (ctx, kind, start, end, tier) => {
	const count = await countOf(ctx, kind, start, end, tier)
	if (count === 0) return 0
	let late = 0
	for await (const entry of entriesOf(ctx, kind, { start, end, tier, sort: "-timestamp", limit: 100 })) {
		if (timeOf(entry) < end) break
		late += 1
	}
	return count - late
}

const MINUTE_MS = 60_000
/**
 * The spans that began before a moment and ended after it. One that ended an hour later
 * took at least that hour, so only the first minute is read in full.
 */
async function* spansOver(ctx, moment) {
	const steps = [0, MINUTE_MS, 60 * MINUTE_MS, DAY_MS, SPAN_DAYS * DAY_MS]
	for (const [index, from] of steps.slice(0, -1).entries()) {
		const start = new Date(moment.getTime() + from)
		const end = new Date(Math.min(moment.getTime() + steps[index + 1], Date.now()))
		if (start >= end) return
		// In nanoseconds, and a second less, as the times are rounded.
		const query = from === 0 ? "*" : `@duration:>${(from - 1000) * 1e6}`
		for await (const span of entriesOf(ctx, SPANS, { start, end, query })) {
			if (startOf(span) < moment && timeOf(span) >= start && timeOf(span) < end) yield span
		}
	}
}

/** The spans that began in a range, as Maple files them. */
const countSpans = async (ctx, start, end) => {
	let count = await countBefore(ctx, SPANS, start, end)
	for await (const span of spansOver(ctx, start)) if (timeOf(span) < end) count -= 1
	for await (const span of spansOver(ctx, end)) if (startOf(span) >= start) count += 1
	return count
}

let tiers
/**
 * Where the logs are: the index, and Flex when the organization has it. Datadog doesn't say whether a
 * search in Flex finds the logs of the index too, so this looks for one of them there.
 */
const logTiers = async (ctx) => {
	if (tiers) return tiers
	const range = { start: daysAgo(LONGEST_DAYS), end: new Date() }
	let flex = 0
	try {
		flex = await countOf(ctx, LOGS, range.start, range.end, "flex")
	} catch (error) {
		if (error.status !== 400 && error.status !== 403) throw error
		ctx.log(
			`logs: Datadog refuses to search Flex Logs (HTTP ${error.status}), so only the logs in its indexes are counted and moved. Nothing is missing if the organization has no Flex Logs: ${cut(error.text ?? "", 200)}`,
		)
	}
	if (flex === 0) return (tiers = ["indexes"])
	const [indexed] = (await page(ctx, LOGS, { ...range, tier: "indexes", limit: 1 })).body.data ?? []
	if (!indexed) return (tiers = ["flex"])
	const start = new Date(indexed.attributes.timestamp)
	const end = new Date(start.getTime() + 1)
	for await (const entry of entriesOf(ctx, LOGS, { start, end, tier: "flex" })) {
		if (entry.id === indexed.id) return (tiers = ["flex"])
	}
	return (tiers = ["indexes", "flex"])
}

/** 16 or 32 hex characters. Datadog's own ids are decimal, those of OpenTelemetry and of 32 characters hex already. */
const hexId = (value, length, isDecimal) => {
	// A number this large has lost its last digits.
	if (value == null || (typeof value === "number" && !Number.isSafeInteger(value))) return null
	const text = String(value).toLowerCase()
	const hex =
		isDecimal && text.length !== 32 && /^\d+$/.test(text)
			? BigInt(text).toString(16)
			: /^[0-9a-f]+$/.test(text)
				? text
				: null
	return hex === null || hex.length > length || /^0+$/.test(hex) ? null : hex.padStart(length, "0")
}

/** `key:value` tags as attributes. A tag that is there twice becomes a list, a word alone goes to `tags`. */
const tagsOf = (tags = []) => {
	// Without a prototype, as a tag can be called `constructor`.
	const values = Object.create(null)
	for (const tag of new Set(tags)) {
		const [, key, value] = /^([^:]+):(.+)$/s.exec(tag) ?? [null, "tags", tag]
		if (values[key] === undefined && key !== "tags") values[key] = value
		else values[key] = [values[key] ?? [], value].flat()
	}
	return values
}
const first = (value) => (Array.isArray(value) ? value[0] : value)

const NAMES = {
	__proto__: null,
	"error.kind": "exception.type",
	"error.type": "exception.type",
	"error.message": "exception.message",
	"error.stack": "exception.stacktrace",
	"http.method": "http.request.method",
	"http.status_code": "http.response.status_code",
	"http.url": "url.full",
	"http.useragent": "user_agent.original",
	"logger.thread_name": "thread.name",
	"usr.email": "user.email",
	"usr.id": "user.id",
	"usr.name": "user.name",
}
/** What Datadog worked out from another attribute, its own notes, and IP addresses of people. */
const LEFT_OUT = /^(dd|_dd|http\.url_details|http\.useragent_details|network\.client)\./

/** The tags that have no field of their own in a record. */
const otherTags = (tags) =>
	Object.fromEntries(Object.entries(tags).filter(([key]) => !/^(service|env|version|host)$/.test(key)))

/** Tags and attributes by their OpenTelemetry names. */
const attributesOf = (tags, attributes) => {
	const named = {}
	for (const [key, value] of Object.entries({ ...otherTags(tags), ...attributes })) {
		if (!LEFT_OUT.test(key)) named[NAMES[key] ?? key] = value
	}
	return named
}

const SEVERITIES = {
	emerg: "fatal",
	emergency: "fatal",
	alert: "fatal",
	crit: "fatal",
	critical: "fatal",
	fatal: "fatal",
	error: "error",
	warn: "warn",
	warning: "warn",
	notice: "info",
	info: "info",
	ok: "info",
	debug: "debug",
	trace: "trace",
}

const logRecord = ({ id, attributes: log }, ctx) => {
	const tags = tagsOf(log.tags)
	const attributes = ctx.attributes(log.attributes)
	const idOf = (name, length) =>
		hexId(attributes[`dd.${name}`], length, true) ??
		hexId(attributes[`otel.${name}`] ?? attributes[name], length, false)
	return {
		type: "log",
		time: log.timestamp,
		service: log.service || first(tags.service) || first(tags.source) || "unknown_service",
		environment: first(tags.env) ?? attributes["dd.env"],
		severity: SEVERITIES[log.status?.toLowerCase()],
		body: cut(log.message ?? "", 256_000),
		trace_id: idOf("trace_id", 32),
		span_id: idOf("span_id", 16),
		attributes: attributesOf(tags, attributes),
		resource: ctx.attributes({
			"host.name": log.host,
			"service.version": first(tags.version) ?? attributes["dd.version"],
		}),
		source_id: id,
	}
}

const spanRecord = ({ attributes: span }, ctx) => {
	const { duration, error, language, env: _env, version, span: about, ...custom } = span.custom ?? {}
	const tags = tagsOf(span.tags)
	const kind = String(about?.kind).toLowerCase()
	const attributes = ctx.attributes({
		...span.attributes,
		...custom,
		"operation.name": span.operation_name,
		"span.type": span.type,
		"datadog.retained_by": span.retained_by,
	})
	const message = error?.message && cut(String(error.message), 10_000)
	return {
		type: "span",
		trace_id: hexId(span.trace_id, 32, true),
		span_id: hexId(span.span_id, 16, true),
		parent_span_id: hexId(span.parent_id, 16, true),
		name: cut(span.resource_name || span.operation_name || "unknown", 500),
		kind: ["internal", "server", "client", "producer", "consumer"].find((name) => name === kind),
		service: span.service || first(tags.service) || "unknown_service",
		environment: span.env || first(tags.env),
		time: span.start_timestamp,
		// Nanoseconds. The two timestamps only have milliseconds.
		duration_ms:
			typeof duration === "number"
				? duration / 1e6
				: Math.max(0, new Date(span.end_timestamp) - new Date(span.start_timestamp)),
		status: ["ok", "error"].find((name) => name === span.status),
		status_message: span.status === "error" ? message : null,
		attributes: attributesOf(tags, attributes),
		resource: ctx.attributes({
			"host.name": span.host,
			"service.version": version ?? first(tags.version),
			"telemetry.sdk.language": language,
		}),
		exception: error?.type
			? {
					type: cut(String(error.type), 500),
					message,
					stack: error.stack && cut(String(error.stack), 64_000),
				}
			: null,
	}
}

// ---------------------------------------------------------------------------------------------
// Dashboards, monitors and SLOs, read once: they are listed, and they say which metrics matter.

const listDashboards = async (ctx) => {
	const listed = await all(
		ctx,
		"/api/v1/dashboard",
		(_, start) => ({ count: 100, start }),
		(body) => body.dashboards,
	)
	const dashboards = []
	for (let from = 0; from < listed.length; from += 5) {
		const some = listed.slice(from, from + 5).map(({ id }) => get(ctx, `/api/v1/dashboard/${id}`))
		dashboards.push(...(await Promise.all(some)))
	}
	return dashboards
}

let definitions
const definitionsOf = async (ctx) =>
	(definitions ??= {
		dashboards: await listDashboards(ctx),
		monitors: await all(
			ctx,
			"/api/v1/monitor",
			(page) => ({ page, page_size: 1000 }),
			(body) => body,
		),
		slos: await all(ctx, "/api/v1/slo", (_, offset) => ({ limit: 1000, offset })),
	})

// ---------------------------------------------------------------------------------------------
// Metrics

/** `avg:system.cpu.user{env:prod,$host} by {host}`, also inside a formula, a function or a monitor. */
const METRIC_QUERY =
	/(?:\b(avg|sum|min|max|count|p\d+(?:\.\d+)?)(?:\([^)]*\))?:)?\b([a-zA-Z][\w.]*)\{([^{}]*)\}(?:\s*by\s*\{([^{}]*)\})?/g

/** Metric name to the aggregates and tags its queries use. */
const usedMetrics = ({ dashboards, monitors, slos }) => {
	const used = new Map()
	const read = (source, variables = []) => {
		for (const [, aggregate = "avg", name, filter, by = ""] of JSON.stringify(source).matchAll(
			METRIC_QUERY,
		)) {
			const metric = used.get(name) ?? {
				aggregates: new Set(),
				tags: new Set(["service", "env", "host"]),
			}
			used.set(name, metric)
			metric.aggregates.add(aggregate)
			for (const [, tag] of filter.matchAll(
				/(?<=^|[\s,(!-])([a-zA-Z][\w./-]*)(?::|\s+(?:NOT\s+)?IN\b)/gi,
			))
				metric.tags.add(tag)
			for (const tag of by.split(","))
				if (/^[a-zA-Z][\w./-]*$/.test(tag.trim())) metric.tags.add(tag.trim())
			for (const { name: variable, prefix } of variables) {
				if (prefix && `${filter},${by}`.includes(`$${variable}`)) metric.tags.add(prefix)
			}
		}
	}
	for (const { widgets, template_variables } of dashboards) read(widgets, template_variables ?? [])
	for (const { query } of monitors) read(query)
	for (const { query, sli_specification } of slos) read([query, sli_specification])
	return used
}

/** The queries for one metric, and what their points are in Maple. */
const queriesFor = (name, type, { aggregates, tags }) => {
	const by = `{*} by {${[...tags].join(",")}}`
	if (["count", "rate", "counter"].includes(type)) {
		const query = `sum:${name}${by}.as_count().rollup(sum, ${METRIC_STEP_S})`
		return [{ name, kind: "counter", query }]
	}
	if (type === "gauge" || type === null) {
		return ["avg", ...["sum", "min", "max"].filter((aggregate) => aggregates.has(aggregate))].map(
			(aggregate) => ({
				name: aggregate === "avg" ? name : `${name}.${aggregate}`,
				kind: "gauge",
				// Datadog averages over time first: its highest of all hosts is the highest average.
				query: `${aggregate}:${name}${by}.rollup(avg, ${METRIC_STEP_S})`,
			}),
		)
	}
	return [...aggregates].map((aggregate) => {
		const isAdded = aggregate === "count" || aggregate === "sum"
		return {
			name: `${name}.${aggregate}`,
			kind: isAdded ? "counter" : "gauge",
			// The rollup of a distribution has no method: it is taken over all values of the minute.
			query: `${aggregate}:${name}${by}${isAdded ? ".as_count()" : ""}.rollup(${METRIC_STEP_S})`,
		}
	})
}

let plan
/** Every metric query of a day. The same for each day. */
const metricPlan = async (ctx) => {
	if (plan) return plan
	const used = usedMetrics(await definitionsOf(ctx))
	const names = [...used.keys()]
	const metrics = []
	for (let from = 0; from < names.length; from += 50) {
		// Leaves out names it doesn't know, such as those of metrics that are gone.
		const { data } = await get(ctx, "/api/v2/metrics/metadata", {
			"filter[metric_name]": names.slice(from, from + 50).join(","),
		})
		metrics.push(...data.map(({ id, attributes }) => ({ id, type: attributes.metric_type })))
	}
	const taken = new Set(metrics.map(({ id }) => id))
	const queries = metrics.flatMap(({ id, type }) =>
		queriesFor(id, type, used.get(id)).map((query) => {
			if (query.name === id) return query
			let name = query.name
			for (let next = 2; taken.has(name); next++) name = `${query.name}_${next}`
			taken.add(name)
			if (name !== query.name) {
				ctx.log(`${query.query} is imported as ${name}, because Datadog has another metric called ${query.name}`)
			}
			return { ...query, name }
		}),
	)
	const distributions = metrics.filter(({ type }) => /distribution|histogram/.test(type)).length
	return (plan = { queries, distributions })
}

const UCUM = {
	bit: "bit",
	byte: "By",
	kibibyte: "KiBy",
	mebibyte: "MiBy",
	gibibyte: "GiBy",
	tebibyte: "TiBy",
	nanosecond: "ns",
	microsecond: "us",
	millisecond: "ms",
	second: "s",
	minute: "min",
	hour: "h",
	day: "d",
	percent: "%",
	fraction: "1",
	hertz: "Hz",
	watt: "W",
	"degree celsius": "Cel",
}
const unitOf = (unit) => unit && (UCUM[unit.name] ?? `{${unit.name}}`)

const refusedQueries = new Set()
/** The series of one query, or none when Datadog refuses it. */
const seriesOf = async (ctx, query, start, end, interval = METRIC_STEP_S * 1000) => {
	const attributes = {
		from: start.getTime(),
		to: end.getTime(),
		interval,
		queries: [{ data_source: "metrics", name: "a", query }],
		formulas: [{ formula: "a" }],
	}
	try {
		const { data, errors } = await post(ctx, "/api/v2/query/timeseries", {
			data: { type: "timeseries_request", attributes },
		})
		if (errors) throw Object.assign(new Error(errors), { status: 400, text: errors })
		const { series = [], times = [], values = [] } = data.attributes
		return series.map((one, index) => ({ ...one, times, values: values[index] ?? [] }))
	} catch (error) {
		if (error.status !== 400) throw error
		// One metric that can't be read, such as a percentile that is turned off, must not hold up the rest.
		if (!refusedQueries.has(query)) ctx.log(`left out, Datadog refuses ${query}: ${cut(error.text, 200)}`)
		refusedQueries.add(query)
		return []
	}
}

async function* pointsOf(ctx, metric, start, end) {
	for (const { group_tags, unit, times, values } of await seriesOf(ctx, metric.query, start, end)) {
		// Datadog writes N/A for a tag the series does not have.
		const tags = tagsOf(group_tags?.filter((tag) => !/:n\/a$/i.test(tag)))
		const [primary, per] = (unit ?? []).map(unitOf)
		const record = {
			type: "metric",
			// Metrics of an integration have no service: `aws.elb.request_count` comes from `aws`.
			service: first(tags.service) ?? metric.name.split(".")[0],
			environment: first(tags.env),
			name: metric.name,
			kind: metric.kind,
			unit: primary && per && metric.kind === "gauge" ? `${primary}/${per}` : primary,
			attributes: otherTags(tags),
			resource: ctx.attributes({
				"host.name": first(tags.host),
				"service.version": first(tags.version),
			}),
		}
		for (const [index, value] of values.entries()) {
			const time = times[index]
			if (value === null || time < start.getTime() || time >= end.getTime()) continue
			yield { ...record, time: new Date(time).toISOString(), value }
		}
	}
}

/**
 * Datadog can't count points, so this reads yesterday for a few queries and takes that for all. How far
 * back they go is asked for each one, as it limits what is imported.
 */
const metricHolding = async (ctx) => {
	const { queries } = await metricPlan(ctx)
	if (queries.length === 0) return { signal: "metrics", days: 0, records: 0 }
	const looked = queries.filter((_, index) => index % Math.ceil(queries.length / 20) === 0)
	const today = new Date(new Date().toISOString().slice(0, 10))
	let points = 0
	let oldest = Date.now()
	for (const metric of queries) {
		if (looked.includes(metric)) {
			for await (const _ of pointsOf(ctx, metric, new Date(today - DAY_MS), today)) points += 1
		} else {
			// Asked too, to list every one Datadog refuses.
			await seriesOf(ctx, metric.query, new Date(today - 3_600_000), today)
		}
		if (refusedQueries.has(metric.query)) continue
		const query = metric.query.replace(/ by \{.*?\}/, "").replace(/\.rollup\(.*?\)$/, "")
		for (const { times, values } of await seriesOf(ctx, query, daysAgo(LONGEST_DAYS), today, DAY_MS)) {
			const at = values.findIndex((value) => value !== null)
			if (at !== -1) oldest = Math.min(oldest, times[at])
		}
	}
	const days = Math.min(LONGEST_DAYS, Math.ceil((Date.now() - oldest) / DAY_MS))
	ctx.log(
		`metrics: ${queries.length} queries per day. The number of records is an estimate from yesterday, by ${looked.length} of them.`,
	)
	return { signal: "metrics", days, records: Math.round((points / looked.length) * queries.length * days) }
}

// ---------------------------------------------------------------------------------------------
// Error Tracking

const ISSUE_STATES = {
	OPEN: "open",
	ACKNOWLEDGED: "open",
	RESOLVED: "resolved",
	IGNORED: "ignored",
	EXCLUDED: "ignored",
}

/** The issues of one state with their errors, and until when each was seen. An answer holds 100, so a full one is asked again in halves, down to a day. */
const searchIssues = async (ctx, state, from, to, found) => {
	const { data } = await post(ctx, "/api/v2/error-tracking/issues/search", {
		data: {
			type: "search_request",
			attributes: { query: "*", persona: "ALL", states: [state], from, to },
		},
	})
	if (data.length >= 100 && to - from > DAY_MS) {
		const middle = Math.floor((from + to) / 2)
		await searchIssues(ctx, state, from, middle, found)
		await searchIssues(ctx, state, middle, to, found)
		return
	}
	if (data.length >= 100) {
		ctx.log(
			`100 or more ${state} issues had errors around ${new Date(from).toISOString().slice(0, 10)}. Datadog lists 100 at a time, so some can be missing or have a low count.`,
		)
	}
	for (const { id, attributes } of data) {
		const known = found.get(id) ?? { count: 0, seen: 0 }
		found.set(id, {
			count: known.count + (attributes.total_count ?? 0),
			seen: Math.max(known.seen, to),
		})
	}
}

/** Issue id and number of errors, those seen last first. Datadog keeps an issue for a year after its last error. */
const listIssues = async (ctx) => {
	const found = new Map()
	const now = Date.now()
	for (const state of Object.keys(ISSUE_STATES)) {
		await searchIssues(ctx, state, now - 365 * DAY_MS, now, found)
	}
	return [...found].sort(([, one], [, other]) => other.seen - one.seen).map(([id, { count }]) => [id, count])
}

/** The stack trace of an error event. Logs, spans and browser errors keep it in different places. */
const stackOf = (samples, head) => {
	for (const { attributes } of samples) {
		const { custom, attributes: nested, error } = attributes.event ?? {}
		const stack = [custom?.error?.stack, nested?.error?.stack, error?.stack].find(
			(text) => typeof text === "string" && text !== "",
		)
		if (stack) return cut(stack, 64_000)
	}
	const frames = samples.find(({ attributes }) => attributes.error_stack?.frames?.length)?.attributes
		.error_stack.frames
	return frames ? cut([head, ...frames.map(({ text }) => text)].join("\n"), 64_000) : null
}

const issueRecord = async (id, count, ctx) => {
	const { data, included = [] } = await get(ctx, `/api/v2/error-tracking/issues/${id}`, {
		include: "assignee,samples",
	})
	const issue = data.attributes
	const type = issue.error_type || "Error"
	const title = issue.error_message ? `${type}: ${issue.error_message}` : type
	const assignee = data.relationships?.assignee?.data?.id
	return {
		type: "issue",
		source_id: id,
		url: SITES[ctx.env.DD_SITE] && `https://${SITES[ctx.env.DD_SITE]}/error-tracking/issue/${id}`,
		title: cut(title, 500),
		service: issue.service || "unknown_service",
		status: ISSUE_STATES[issue.state] ?? "open",
		level: issue.is_crash ? "fatal" : null,
		assignee_email: assignee && included.find((one) => one.id === assignee)?.attributes.email,
		first_seen: new Date(issue.first_seen).toISOString(),
		last_seen: new Date(issue.last_seen).toISOString(),
		count,
		exception: {
			type: cut(type, 500),
			message: issue.error_message && cut(issue.error_message, 10_000),
			stack: stackOf(
				included.filter((one) => one.type === "error_tracking_issue_sample"),
				title,
			),
		},
	}
}

// ---------------------------------------------------------------------------------------------
// Inventory

/** How far back a search goes and how many records it finds. */
const holdingOf = async (ctx, kind, days, tier) => {
	const start = daysAgo(days)
	const end = new Date()
	const { body, headers } = await page(ctx, kind, { start, end, tier, limit: 1 })
	const [oldest] = body.data ?? []
	if (!oldest) return { days: 0, records: 0 }
	const records = await countOf(ctx, kind, start, end, tier)
	const [limit, period] = ["limit", "period"].map((name) => headers.get(`x-ratelimit-${name}`))
	ctx.log(
		`${kind.path.slice(8)}: ${records} records are ${Math.ceil(records / kind.limit)} requests${limit && period ? `, Datadog allows ${limit} in ${period} seconds` : ""}`,
	)
	return { days: Math.ceil((end - (kind === SPANS ? startOf : timeOf)(oldest)) / DAY_MS), records }
}

/** Monitors that watch a product Maple does not have. */
const FOREIGN_MONITORS = [
	"ci-pipelines alert",
	"ci-tests alert",
	"data-jobs alert",
	"data-quality alert",
	"database-monitoring alert",
	"network-path alert",
	"network-performance alert",
	"process alert",
]
const FOREIGN_TESTS = ["browser", "mobile", "icmp", "udp", "websocket", "grpc"]

const NOT_IMPORTED = "Datadog keeps what was recorded so far."
/** What the usage of the last month tells about products with no signal of their own here. */
const PRODUCTS = [
	[
		"rum",
		"Real User Monitoring",
		/^(browser_|mobile_)?rum_.*session/,
		"cannot_move",
		`${NOT_IMPORTED} New visits are recorded by Maple's browser SDK.`,
	],
	[
		"session-replay",
		"Session Replay",
		/rum_.*replay/,
		"cannot_move",
		`${NOT_IMPORTED} New recordings are made by Maple's browser SDK.`,
	],
	[
		"product-analytics",
		"Product Analytics",
		/^product_analytics_/,
		"cannot_move",
		`${NOT_IMPORTED} New product events are sent to Maple.`,
	],
	[
		"llm-observability",
		"LLM Observability",
		/^llm_observability_/,
		"cannot_move",
		`${NOT_IMPORTED} New agent sessions are recorded by Maple's agent tracing.`,
	],
	[
		"profiler",
		"Continuous Profiler",
		/^profiling_|profiler/,
		"cannot_move",
		"Datadog's API has no export for profiles.",
	],
	[
		"cloud-cost",
		"Cloud Cost Management",
		/^(ccm_|cloud_cost_)/,
		"cannot_move",
		"Maple reads the costs from the providers. Connect them in Maple.",
	],
	[
		"security",
		"Security: SIEM, cloud, workload and app protection",
		/^(cloud_siem|siem|csm|cspm|cws|appsec|asm|vuln)_/,
		"stays",
		"Maple has no threat detection for clouds, workloads and requests.",
	],
	[
		"ci-visibility",
		"CI Visibility and Test Optimization",
		/^ci_/,
		"stays",
		"Maple has no test optimization.",
	],
	[
		"database-monitoring",
		"Database Monitoring",
		/^dbm_/,
		"stays",
		"Maple shows the queries in traces, not explain plans and database internals.",
	],
	[
		"network",
		"Network and device monitoring",
		/^(npm|ndm|netflow|network|snmp)_/,
		"stays",
		"Maple has no network monitoring.",
	],
	[
		"incidents",
		"Incident Management",
		/^incident_management_/,
		"stays",
		"Maple opens incidents from alerts and has no incident management for people.",
	],
	[
		"data-streams",
		"Data Streams and Data Jobs Monitoring",
		/^(data_stream|data_jobs|do_jobs)_/,
		"stays",
		"Maple has no monitoring of streams and data jobs.",
	],
	["feature-flags", "Feature Flags", /^feature_flags_/, "stays", "Maple has no feature flags."],
	[
		"automation",
		"Workflows and App Builder",
		/^(workflow_executions|published_app)_/,
		"stays",
		"Maple has no workflows and no app builder.",
	],
	[
		"pipelines",
		"Observability Pipelines",
		/^observability_pipelines_/,
		"stays",
		"It runs on your servers and can send to other tools.",
	],
]

/** Things the main permissions don't cover. Without access the person hears about it and the rest goes on. */
const optional = async (ctx, what, scope, read) => {
	try {
		return await read()
	} catch (error) {
		if (error.status !== 403 && error.status !== 404) throw error
		ctx.log(`not looked at: ${what}. The key has no ${scope}`)
		return []
	}
}

const productsInUse = async (ctx) => {
	const month = new Date()
	month.setUTCDate(0)
	const usage = await get(ctx, "/api/v1/usage/summary", { start_month: month.toISOString().slice(0, 7) })
	return PRODUCTS.filter(([, , fields]) =>
		Object.entries(usage).some(([field, value]) => fields.test(field) && value > 0),
	).map(([source_id, name, , state, reason]) => ({ kind: "other", source_id, name, state, reason }))
}

const itemsOf = async (ctx) => {
	const app = SITES[ctx.env.DD_SITE] && `https://${SITES[ctx.env.DD_SITE]}`
	const at = (path) => (app ? { source_url: `${app}${path}` } : undefined)
	const other = (type, definition, name, rest) => ({
		kind: "other",
		source_id: `${type}:${definition.id}`,
		name: name || `${type} ${definition.id}`,
		definition,
		...rest,
	})
	const { dashboards, monitors, slos } = await definitionsOf(ctx)
	const tests = []
	for (let page = 0, total = 1; page * 100 < total; page++) {
		// A page can be short or empty when the key may not see each test, so only the total tells the end.
		const body = await get(ctx, "/api/v1/synthetics/tests", { page_size: 100, page_number: page })
		tests.push(...body.tests)
		total = body.total ?? (body.tests.length === 100 ? (page + 2) * 100 : 0)
	}
	const numbered = (page) => ({ "page[size]": 50, "page[number]": page })
	return [
		...dashboards.map((definition) => ({
			kind: "dashboard",
			source_id: definition.id,
			name: definition.title || definition.id,
			definition,
			...at(definition.url),
		})),
		...monitors.map((definition) => ({
			kind: "alert",
			source_id: String(definition.id),
			name: definition.name || `Monitor ${definition.id}`,
			definition,
			...at(`/monitors/${definition.id}`),
			...(definition.type === "synthetics alert"
				? { state: "skipped", reason: "Part of a synthetic test, which is listed on its own." }
				: FOREIGN_MONITORS.includes(definition.type)
					? { state: "cannot_move", reason: `Maple has no data for a ${definition.type}.` }
					: undefined),
		})),
		...slos.map((definition) => ({
			kind: "slo",
			source_id: definition.id,
			name: definition.name,
			definition,
			...at(`/slo?slo_id=${definition.id}`),
		})),
		...tests.map((definition) => {
			const foreign = FOREIGN_TESTS.find(
				(type) => type === definition.type || type === definition.subtype,
			)
			return {
				kind: "monitor",
				source_id: definition.public_id,
				name: definition.name,
				definition,
				...at(`/synthetics/details/${definition.public_id}`),
				...(foreign && {
					state: "cannot_move",
					reason: `Maple has no ${foreign} checks, only HTTP, TCP and DNS.`,
				}),
			}
		}),
		...(await optional(ctx, "on-call", "on_call_read", async () => [
			...(await all(ctx, "/api/v2/on-call/schedules", numbered)).map((definition) =>
				other("on-call-schedule", definition, definition.attributes.name),
			),
			...(await all(ctx, "/api/v2/on-call/escalation-policies", numbered)).map((definition) =>
				other("escalation-policy", definition, definition.attributes.name),
			),
		])),
		...(await optional(ctx, "status pages", "status_pages_settings_read", async () =>
			(
				await all(ctx, "/api/v2/statuspages", (_, offset) => ({
					"page[limit]": 50,
					"page[offset]": offset,
				}))
			).map((definition) => other("status-page", definition, definition.attributes.name)),
		)),
		...(await optional(ctx, "log pipelines", "logs_read_config", async () =>
			(await get(ctx, "/api/v1/logs/config/pipelines"))
				// Datadog's own come with an integration and can't be changed.
				.filter((definition) => !definition.is_read_only)
				.map((definition) => other("log-pipeline", definition, definition.name)),
		)),
		...(await optional(ctx, "log archives", "logs_read_archives", async () =>
			((await get(ctx, "/api/v2/logs/config/archives")).data ?? []).map((definition) => {
				const { name, destination } = definition.attributes
				return other("log-archive", definition, name, {
					state: "stays",
					reason: `The files stay in your own storage (${destination?.bucket ?? destination?.container ?? destination?.type}). They can hold more logs than Datadog's search. This adapter does not read them.`,
				})
			}),
		)),
		...(await optional(ctx, "notebooks", "notebooks_read", async () =>
			(await all(ctx, "/api/v1/notebooks", (_, start) => ({ count: 100, start }))).map((definition) =>
				other("notebook", definition, definition.attributes.name, {
					state: "stays",
					reason: "Maple has no notebooks.",
					...at(`/notebook/${definition.id}`),
				}),
			),
		)),
		...(await optional(ctx, "other products in use", "usage_read", () => productsInUse(ctx))),
	]
}

const lostMetrics = ({ queries, distributions }) => {
	const refused = queries.filter(({ query }) => refusedQueries.has(query))
	return [
		{
			kind: "other",
			source_id: "unused-metrics",
			name: "Metrics no dashboard, monitor or SLO uses",
			state: "skipped",
			reason: "Their past is not imported, to stay within Datadog's rate limits. New data has all of them.",
		},
		...(distributions > 0
			? [
					{
						kind: "other",
						source_id: "distributions",
						name: `Single values of ${distributions} distribution metrics`,
						state: "cannot_move",
						reason: "Datadog hands out only counts, sums, averages and percentiles. Those that are in use are imported. Percentiles over a longer time or more services can't be worked out from them.",
					},
				]
			: []),
		...(refused.length > 0
			? [
					{
						kind: "other",
						source_id: "refused-metrics",
						name: `${refused.length} metrics Datadog refuses to hand out`,
						state: "cannot_move",
						reason: `Datadog answers their queries with an error: ${refused.map(({ name }) => name).join(", ")}`,
						definition: refused,
					},
				]
			: []),
	]
}

const LAST_HOUR = () => ({ start: new Date(Date.now() - 3_600_000), end: new Date(), limit: 1 })
/** The permissions it can't do without, each with one small request that needs it. */
const PROBES = {
	logs_read_data: (ctx) => page(ctx, LOGS, LAST_HOUR()),
	apm_read: (ctx) => page(ctx, SPANS, LAST_HOUR()),
	metrics_read: (ctx) => get(ctx, "/api/v2/metrics/metadata", { "filter[metric_name]": "system.cpu.user" }),
	timeseries_query: (ctx) => seriesOf(ctx, "avg:system.cpu.user{*}", LAST_HOUR().start, new Date()),
	dashboards_read: (ctx) => get(ctx, "/api/v1/dashboard", { count: 1 }),
	monitors_read: (ctx) => get(ctx, "/api/v1/monitor", { page: 0, page_size: 1 }),
	slos_read: (ctx) => get(ctx, "/api/v1/slo", { limit: 1 }),
	synthetics_read: (ctx) => get(ctx, "/api/v1/synthetics/tests", { page_size: 1, page_number: 0 }),
	error_tracking_read: (ctx) => searchIssues(ctx, "OPEN", Date.now() - 60_000, Date.now(), new Map()),
}

export default {
	tool: "datadog",
	name: "Datadog",
	env: {
		DD_APP_KEY: {
			about: "service access token (ddsat_), personal access token (ddpat_) or application key",
		},
		DD_API_KEY: { about: "API key, needed only next to an application key", default: "none" },
		DD_SITE: {
			about: `your Datadog site, one of ${Object.keys(SITES).join(", ")}`,
			default: "datadoghq.com",
			public: true,
		},
	},
	access: {
		url: "https://app.datadoghq.com/organization-settings/service-accounts",
		about: `on your own Datadog site: Organization Settings, Service Accounts, a service account, New Token, with the scopes ${Object.keys(PROBES).join(", ")}, logs_read_index_data. For everything else that is worth listing also logs_read_config, logs_read_archives, notebooks_read, on_call_read, status_pages_settings_read and usage_read. An application key with these scopes works too, together with an API key`,
	},

	async check(ctx) {
		const { DD_SITE: site, DD_APP_KEY: key, DD_API_KEY: apiKey } = ctx.env
		if (!isSite(site)) return { ok: false, problem: wrongSite(site) }
		if (!isToken(key) && apiKey === "none") {
			return {
				ok: false,
				problem: "DD_API_KEY is missing. An application key only works together with an API key",
			}
		}
		const missing = []
		for (const [scope, probe] of Object.entries(PROBES)) {
			try {
				await probe(ctx)
			} catch (error) {
				if (error.status !== 401 && error.status !== 403) throw error
				missing.push(scope)
			}
		}
		if (missing.length === Object.keys(PROBES).length) {
			return {
				ok: false,
				problem: `${site} does not accept the key. Is DD_SITE the site you sign in to?`,
			}
		}
		return missing.length === 0
			? { ok: true }
			: { ok: false, problem: `The key has no ${missing.join(", no ")}` }
	},

	async inventory(ctx) {
		const logs = []
		for (const tier of await logTiers(ctx)) logs.push(await holdingOf(ctx, LOGS, LONGEST_DAYS, tier))
		const metrics = await metricHolding(ctx)
		return {
			signals: [
				{
					signal: "logs",
					days: Math.max(...logs.map(({ days }) => days)),
					records: logs.reduce((sum, { records }) => sum + records, 0),
				},
				{ signal: "traces", ...(await holdingOf(ctx, SPANS, SPAN_DAYS)) },
				metrics,
				{ signal: "issues", days: 365, records: (await listIssues(ctx)).length },
			],
			items: [...(await itemsOf(ctx)), ...lostMetrics(await metricPlan(ctx))],
		}
	},

	async *read({ signal, start, end }, ctx) {
		const isWithin = (entry) => timeOf(entry) >= start && timeOf(entry) < end
		if (signal === "logs") {
			for (const tier of await logTiers(ctx)) {
				for await (const entry of entriesOf(ctx, LOGS, { start, end, tier })) {
					if (isWithin(entry)) yield logRecord(entry, ctx)
				}
			}
		} else if (signal === "traces") {
			for await (const entry of entriesOf(ctx, SPANS, { start, end })) {
				if (isWithin(entry) && startOf(entry) >= start) yield spanRecord(entry, ctx)
			}
			for await (const entry of spansOver(ctx, end)) {
				if (startOf(entry) >= start) yield spanRecord(entry, ctx)
			}
		} else if (signal === "metrics") {
			for (const metric of (await metricPlan(ctx)).queries) yield* pointsOf(ctx, metric, start, end)
		} else if (signal === "issues") {
			const found = await listIssues(ctx)
			for (let from = 0; from < found.length; from += 5) {
				yield* await Promise.all(
					found.slice(from, from + 5).map(([id, count]) => issueRecord(id, count, ctx)),
				)
			}
		}
	},

	async count({ signal, start, end }, ctx) {
		if (signal === "traces") return countSpans(ctx, start, end)
		if (signal !== "logs") return null
		let sum = 0
		for (const tier of await logTiers(ctx)) sum += await countBefore(ctx, LOGS, start, end, tier)
		return sum
	},
}
