// Sentry, on sentry.io or your own server, to Maple's migration records (https://maple.dev/migrate/spec.md).
//
// Reads errors and Sentry Logs as log records, and issues with status, assignee, comments and stack
// trace. Errors come as table rows, so a row has no stack trace: the issue carries the latest one.
// The service is the Sentry project's slug. Map it in .maple-migration/services.json where it differs.

const cut = (text, length) => (typeof text === "string" && text.length > length ? text.slice(0, length) : text)

/** Lists that only cover the projects of the token's user, unless asked for all with -1. */
const BY_PROJECT = ["events/", "issues/", "detectors/", "workflows/", "monitors/"]

const get = (ctx, path, query = {}) => {
	const params = new URLSearchParams(query)
	if (BY_PROJECT.includes(path)) params.set("project", "-1")
	return ctx.json(
		`${ctx.env.SENTRY_URL.replace(/\/+$/, "")}/api/0/organizations/${ctx.env.SENTRY_ORG}/${path}?${params}`,
		{ headers: { authorization: `Bearer ${ctx.env.SENTRY_AUTH_TOKEN}` } },
	)
}

/** Every page of a list, by the `cursor` of the `Link` header. */
async function* pages(ctx, path, query) {
	const params = new URLSearchParams(query)
	for (;;) {
		const { body, headers } = await get(ctx, path, params)
		yield body
		const next = (headers.get("link") ?? "").split(",").find((link) => link.includes('rel="next"'))
		if (!next?.includes('results="true"')) return
		params.set("cursor", /cursor="([^"]+)"/.exec(next)[1])
	}
}

const all = async (ctx, path, query) => {
	const found = []
	for await (const page of pages(ctx, path, query)) found.push(...page)
	return found
}

// ---------------------------------------------------------------------------------------------
// Errors and logs: rows of the events table, 100 per page and at most 20 fields.

const DATASETS = {
	errors: (
		"id timestamp title level project environment release trace issue transaction platform " +
		"error.type error.value error.handled user.id http.url http.method"
	).split(" "),
	logs: (
		"id timestamp timestamp_precise message severity project environment release trace span_id " +
		"logger.name origin user.id server.address browser.name os.name " +
		"code.file.path code.function.name code.line.number"
	).split(" "),
}

/** Sentry takes times in UTC without a zone. */
const sentryTime = (date) => date.toISOString().slice(0, -1)
const between = (start, end) => ({ start: sentryTime(start), end: sentryTime(end) })

const countOf = async (ctx, dataset, period) => {
	const { body } = await get(ctx, "events/", { dataset, field: "count()", ...period })
	return Number(body.data[0]?.["count()"] ?? 0)
}

/** Rows before `end`. Sentry can count those of the first moment after it too. */
const countBefore = async (ctx, dataset, start, end) => {
	const count = await countOf(ctx, dataset, between(start, end))
	if (count === 0) return 0
	const query = { dataset, field: "timestamp", sort: "-timestamp", per_page: "100", ...between(start, end) }
	let late = 0
	for await (const { data } of pages(ctx, "events/", query)) {
		const found = data.filter((row) => new Date(row.timestamp) >= end).length
		late += found
		if (found < data.length) break
	}
	return count - late
}

/** Rows of a time range, oldest first. Halves the range until its pages stay few. */
async function* rowsOf(ctx, dataset, start, end) {
	const count = await countOf(ctx, dataset, between(start, end))
	if (count === 0) return
	const length = end.getTime() - start.getTime()
	if (count > 5000 && length > 2000) {
		const middle = new Date(start.getTime() + Math.ceil(length / 2000) * 1000)
		yield* rowsOf(ctx, dataset, start, middle)
		yield* rowsOf(ctx, dataset, middle, end)
		return
	}
	const query = new URLSearchParams({ dataset, sort: "timestamp", per_page: "100", ...between(start, end) })
	for (const field of DATASETS[dataset]) query.append("field", field)
	for await (const { data } of pages(ctx, "events/", query)) {
		for (const row of data) {
			const time = new Date(row.timestamp)
			if (time >= start && time < end) yield row
		}
	}
}

/** Errors list the exceptions of a chain. The last one was thrown. */
const last = (value) => (Array.isArray(value) ? value.at(-1) : value)

const errorRecord = (row, ctx) => ({
	type: "log",
	time: row.timestamp,
	service: row.project,
	environment: row.environment || null,
	severity: { warning: "warn", sample: "info" }[row.level] ?? row.level,
	body: row.title ?? "",
	trace_id: /^[0-9a-f]{32}$/.test(row.trace) ? row.trace : null,
	attributes: ctx.attributes({
		"exception.type": last(row["error.type"]),
		"exception.message": cut(last(row["error.value"]), 10_000),
		"sentry.dataset": "errors",
		"sentry.issue": row.issue,
		"sentry.handled": last(row["error.handled"]),
		"sentry.transaction": row.transaction,
		"user.id": row["user.id"],
		"url.full": row["http.url"],
		"http.request.method": row["http.method"],
	}),
	resource: ctx.attributes({ "service.version": row.release, "telemetry.sdk.language": row.platform }),
	source_id: row.id,
})

/** Nanoseconds since 1970 as ISO 8601, to the microsecond: JSON's numbers have no more digits. */
const isoTime = (nanos) => {
	const micros = Math.floor(nanos / 1000)
	return new Date(Math.floor(micros / 1000)).toISOString().replace("Z", `${String(micros % 1000).padStart(3, "0")}Z`)
}

const logRecord = (row, ctx) => ({
	type: "log",
	// Nanoseconds, when the server has them. `timestamp` only has seconds.
	time: Number(row.timestamp_precise) > 0 ? isoTime(Number(row.timestamp_precise)) : row.timestamp,
	service: row.project,
	environment: row.environment || null,
	severity: ["trace", "debug", "info", "warn", "error", "fatal"].find((name) => name === row.severity) ?? null,
	body: cut(row.message ?? "", 256_000),
	trace_id: /^[0-9a-f]{32}$/.test(row.trace) ? row.trace : null,
	span_id: /^[0-9a-f]{16}$/.test(row.span_id) ? row.span_id : null,
	attributes: ctx.attributes({
		"sentry.dataset": "logs",
		"sentry.origin": row.origin,
		"logger.name": row["logger.name"],
		"user.id": row["user.id"],
		"browser.name": row["browser.name"],
		"code.file.path": row["code.file.path"],
		"code.function.name": row["code.function.name"],
		"code.line.number": row["code.line.number"],
	}),
	resource: ctx.attributes({
		"service.version": row.release,
		"server.address": row["server.address"],
		"os.name": row["os.name"],
	}),
	source_id: row.id,
})

// ---------------------------------------------------------------------------------------------
// Issues

/** One frame the way the language prints it, so Maple recognises the same error when it comes again. */
const frameLine = (platform, frame) => {
	const name = frame.function ?? "<anonymous>"
	const file = frame.absPath ?? frame.filename ?? frame.module ?? "<unknown>"
	const line = frame.lineNo ?? 0
	switch (platform) {
		case "python":
			return `  File "${file}", line ${line}, in ${name}`
		case "ruby":
			return `    from ${file}:${line}:in '${name}'`
		case "go":
			return `${frame.module ? `${frame.module}.` : ""}${name}\n\t${file}:${line}`
		case "java":
			return `\tat ${frame.module ? `${frame.module}.` : ""}${name}(${frame.filename ?? "Unknown Source"}:${line})`
		case "csharp":
			return `   at ${frame.module ? `${frame.module}.` : ""}${name} in ${file}:line ${line}`
		default:
			return `    at ${name} (${file}:${line}${frame.colNo ? `:${frame.colNo}` : ""})`
	}
}

const stackOf = (event) => {
	const thrown = event.entries?.find((entry) => entry.type === "exception")?.data.values?.at(-1)
	const frames = thrown?.stacktrace?.frames
	if (!frames?.length) return null
	// Sentry lists the outermost call first. Only Python prints it like that.
	const lines = frames.map((frame) => frameLine(event.platform, frame))
	const head = `${thrown.type}: ${thrown.value ?? ""}`
	return cut(
		event.platform === "python"
			? ["Traceback (most recent call last):", ...lines, head].join("\n")
			: [head, ...lines.reverse()].join("\n"),
		64_000,
	)
}

const issueRecord = async (issue, ctx) => {
	const [event, comments] = await Promise.all([
		get(ctx, `issues/${issue.id}/events/latest/`, { collapse: "adjacentEvents" }).then(
			({ body }) => body,
			(error) => {
				// The issue outlived its events.
				if (error.status === 404) return {}
				throw error
			},
		),
		issue.numComments > 0 ? all(ctx, `issues/${issue.id}/notes/`) : [],
	])
	return {
		type: "issue",
		source_id: issue.id,
		url: issue.permalink,
		title: cut(issue.title, 500),
		service: issue.project.slug,
		environment: event.tags?.find((tag) => tag.key === "environment")?.value,
		status: { resolved: "resolved", ignored: "ignored" }[issue.status] ?? "open",
		ignored_until: issue.status === "ignored" ? issue.statusDetails?.ignoreUntil : null,
		level: { debug: "info", sample: "info" }[issue.level] ?? issue.level,
		assignee_email: issue.assignedTo?.type === "user" ? issue.assignedTo.email : null,
		first_seen: issue.firstSeen,
		last_seen: issue.lastSeen,
		count: Number(issue.count),
		exception: {
			type: cut(issue.metadata.type || issue.title, 500),
			message: cut(issue.metadata.value, 10_000),
			stack: stackOf(event),
		},
		comments: comments
			.slice(0, 200)
			.map((note) => ({
				time: note.dateCreated,
				author: note.user?.name || note.user?.email,
				body: cut(note.data.text, 10_000),
			})),
	}
}

const issuePages = (ctx, query = "issue.category:error") =>
	pages(ctx, "issues/", { query, statsPeriod: "90d", sort: "new", limit: "100" })

/** Those seen last first. Listed by age, because a new error would move the pages otherwise. */
async function* issuesOf(ctx) {
	const issues = []
	for await (const page of issuePages(ctx)) issues.push(...page)
	issues.sort((one, other) => new Date(other.lastSeen) - new Date(one.lastSeen))
	for (let from = 0; from < issues.length; from += 5) {
		yield* await Promise.all(issues.slice(from, from + 5).map((issue) => issueRecord(issue, ctx)))
	}
}

// ---------------------------------------------------------------------------------------------
// Inventory

/** What a dataset holds. How far back a question may go depends on the plan, so ask for less when refused. */
const holdingOf = async (ctx, dataset) => {
	for (const statsPeriod of ["90d", "30d", "14d", "7d"]) {
		try {
			const records = await countOf(ctx, dataset, { statsPeriod })
			if (records === 0) return { days: 0, records }
			const query = { dataset, field: "timestamp", sort: "timestamp", per_page: "1", statsPeriod }
			const { body } = await get(ctx, "events/", query)
			const age = Date.now() - new Date(body.data[0].timestamp).getTime()
			return { days: Math.ceil(age / 86_400_000), records }
		} catch (error) {
			if (error.status !== 400 || statsPeriod === "7d") throw error
		}
	}
}

/** Products of Sentry whose past can't come along, and how a project shows that it uses them. */
const PRODUCTS = [
	["replays", "Session replays", "hasReplays", "Sentry's recordings can't be exported."],
	["profiles", "Profiles", "hasProfiles", "Sentry has no list of profiles to export."],
	["release-health", "Release health", "hasSessions", "Maple has no crash-free rate per release."],
	["feedback", "User feedback", "hasFeedbacks", "Maple has no feedback form."],
]

/** A list that a server of an older version does not have, or null there. */
const newerList = (ctx, path) =>
	all(ctx, path, { per_page: "100" }).catch((error) => {
		if (error.status === 404) return null
		throw error
	})

const countOfWidgets = (widgets) => (widgets?.length ? `${widgets.length} ${widgets.length === 1 ? "widget" : "widgets"}` : undefined)

const definitionsOf = async (ctx) => {
	const items = []
	for (const { id, title, prebuiltId } of await all(ctx, "dashboards/", { per_page: "100" })) {
		const { body: definition } = await get(ctx, `dashboards/${id}/`)
		items.push({
			kind: "dashboard",
			source_id: id,
			source_url: `${ctx.env.SENTRY_URL}/organizations/${ctx.env.SENTRY_ORG}/dashboard/${id}/`,
			name: title,
			detail: countOfWidgets(definition.widgets),
			definition,
			...(prebuiltId ? { state: "skipped", reason: "Comes with Sentry. Nobody in the organization made it." } : undefined),
		})
	}
	for (const definition of (await newerList(ctx, "detectors/")) ?? []) {
		const { id, name, type } = definition
		// Cron monitors come from their own list, with their schedule.
		if (type === "monitor_check_in_failure") continue
		items.push({
			kind: type === "uptime_domain_failure" ? "monitor" : "alert",
			source_id: `monitor:${id}`,
			name,
			definition,
			...(["error", "issue_stream"].includes(type)
				? { state: "skipped", reason: "Sentry's own monitor for new issues. Maple opens issues by itself." }
				: undefined),
		})
	}
	const rules = await newerList(ctx, "workflows/")
	if (rules === null) {
		items.push({
			kind: "alert",
			source_id: "alert-rules",
			name: "Alert rules",
			state: "cannot_move",
			reason: "This version of Sentry has no list of its alert rules that can be read.",
		})
	}
	for (const definition of rules ?? []) {
		items.push({ kind: "alert", source_id: `alert:${definition.id}`, name: definition.name, definition })
	}
	for (const definition of await all(ctx, "monitors/", { per_page: "100" })) {
		items.push({ kind: "monitor", source_id: `cron:${definition.slug}`, name: definition.name, definition })
	}
	return items
}

export default {
	tool: "sentry",
	name: "Sentry",
	env: {
		SENTRY_AUTH_TOKEN: { about: "token with org:read, event:read and alerts:read" },
		SENTRY_ORG: { about: "the organization's slug, as in its address", public: true },
		SENTRY_URL: {
			about: "https://de.sentry.io for an organization in the EU, or the address of your own server",
			default: "https://sentry.io",
			public: true,
		},
	},
	access: {
		url: "https://sentry.io/orgredirect/organizations/:orgslug/settings/developer-settings/",
		about:
			"Create New Integration, Internal Integration, permissions Organization: Read, Issue & Event: Read and Alerts: Read, save, copy the token at the bottom",
	},

	async check(ctx) {
		const missing = []
		const probes = { "org:read": "projects/", "event:read": "issues/", "alerts:read": "detectors/" }
		for (const [scope, path] of Object.entries(probes)) {
			try {
				await get(ctx, path)
			} catch (error) {
				if (error.status === 401) return { ok: false, problem: `${ctx.env.SENTRY_URL} does not accept SENTRY_AUTH_TOKEN` }
				if (error.status === 404 && path === "projects/") {
					return { ok: false, problem: `${ctx.env.SENTRY_URL} has no organization ${ctx.env.SENTRY_ORG} for this token` }
				}
				if (error.status === 404 && path === "detectors/") continue
				if (error.status !== 403) throw error
				missing.push(scope)
			}
		}
		return missing.length === 0 ? { ok: true } : { ok: false, problem: `The token has no ${missing.join(" and no ")}` }
	},

	async inventory(ctx) {
		const projects = await all(ctx, "projects/", { per_page: "100" })
		const uses = (flag) => projects.some((project) => project[flag])
		const errors = await holdingOf(ctx, "errors")
		const logs = await holdingOf(ctx, "logs")
		let issues = 0
		for await (const page of issuePages(ctx)) issues += page.length
		const { body: others } = await get(ctx, "issues/", {
			query: "!issue.category:error",
			statsPeriod: "90d",
			limit: "1",
		})
		return {
			signals: [
				{ signal: "logs", days: Math.max(errors.days, logs.days), records: errors.records + logs.records },
				{ signal: "issues", days: 90, records: issues },
				...(uses("firstTransactionEvent")
					? [{ signal: "traces", unavailable: "Sentry's API has no export for traces, only a table of some fields." }]
					: []),
				...(uses("hasTraceMetrics")
					? [{ signal: "metrics", unavailable: "Sentry's API has no export for metrics." }]
					: []),
			],
			items: [
				...(await definitionsOf(ctx)),
				...PRODUCTS.filter(([, , flag]) => uses(flag)).map(([source_id, name, , reason]) => ({
					kind: "other",
					source_id,
					name,
					state: "cannot_move",
					reason,
				})),
				...(errors.records + logs.records > 0
					? [
							{
								kind: "other",
								source_id: "unlisted-fields",
								name: "Fields Sentry's API does not list",
								state: "cannot_move",
								reason: "Custom attributes of logs, and the tags, breadcrumbs and stack trace of each error. The API hands out 20 fixed fields per record. An issue brings the stack trace of its latest error.",
							},
						]
					: []),
				...(others.length > 0
					? [
							{
								kind: "other",
								source_id: "other-issues",
								name: "Performance, uptime and cron issues",
								state: "cannot_move",
								reason: "Only error issues have an equal in Maple. The checks behind the others are listed on their own.",
							},
						]
					: []),
			],
		}
	},

	async *read({ signal, start, end }, ctx) {
		if (signal === "issues") return yield* issuesOf(ctx)
		for await (const row of rowsOf(ctx, "errors", start, end)) yield errorRecord(row, ctx)
		for await (const row of rowsOf(ctx, "logs", start, end)) yield logRecord(row, ctx)
	},

	async count({ signal, start, end }, ctx) {
		if (signal === "issues") return null
		return (await countBefore(ctx, "errors", start, end)) + (await countBefore(ctx, "logs", start, end))
	},
}
