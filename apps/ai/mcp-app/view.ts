import { normalizeLayout } from "@maple/grid-engine"
import {
	MAX_TRACE_SEARCH_OFFSET,
	TRACE_PAGE_LIMIT_NOTICE,
	traceSearchArgs,
} from "../src/mcp/tools/trace-search-args"
import {
	required,
	button,
	clock,
	div,
	el,
	empty,
	fields,
	heading,
	label,
	line,
	main,
	ms,
	number,
	status,
	warning,
	type Actions,
	type Host,
	type Output,
} from "./ui"
import { fullSpan, logs, viewTrace, waterfall } from "./trace"
import { breakdown, chart, series } from "./chart"

function traces(data: Output<"find_slow_traces"> | Output<"search_traces">, actions: Actions) {
	const box = div()
	const search = "spanLevel" in data ? data : undefined
	const coveredFrom = search?.coveredFrom
	const nextOffset = search?.pagination?.nextOffset
	box.append(
		heading(
			search?.spanLevel ? "Matching spans" : "Traces",
			(coveredFrom ?? data.timeRange.start) + " – " + data.timeRange.end + " UTC",
		),
	)
	const environments = search?.filters?.environments?.join(", ") ?? search?.filters?.environment
	if (environments) box.append(div("muted", "Environment · " + environments))
	if (search && coveredFrom) {
		box.append(
			warning(
				`Partial results. The search did not finish from ${data.timeRange.start} to ${coveredFrom} UTC. Try that interval separately or filter by service.`,
			),
		)
		if (actions.open)
			box.append(
				button("Search earlier interval →", () =>
					actions.open?.("search_traces", traceSearchArgs(search, 0, coveredFrom)),
				),
			)
	}
	if (data.traces.length === 0)
		box.append(
			empty(
				nextOffset !== undefined || (search?.pagination?.offset ?? 0) > 0
					? "No matches on this page."
					: coveredFrom
						? "No matches in the searched interval."
						: "No matches in this window.",
			),
		)
	const list = div("scroll")
	for (const t of data.traces) {
		const row = el("details", "entry")
		const summary = el("summary")
		summary.append(
			label(clock(t.startTime), "mono muted"),
			label(t.hasError ? "Error" : "–", t.hasError ? "bad" : "muted"),
			label(ms(t.durationMs), "mono"),
			label(t.rootSpanName, "clip"),
		)
		row.append(
			summary,
			fields({
				services: t.services.join(", "),
				trace: t.traceId,
				span: t.spanId,
				error: t.errorMessage,
			}),
		)
		if (actions.open) {
			row.append(viewTrace(actions, t.traceId, t.startTime))
			if (t.spanId) row.append(fullSpan(actions, t.traceId, t.spanId, t.startTime))
		}
		list.append(row)
	}
	box.append(list)
	if (search && nextOffset !== undefined && nextOffset <= MAX_TRACE_SEARCH_OFFSET)
		box.append(
			actions.open
				? button("Next page →", () =>
						actions.open?.("search_traces", traceSearchArgs(search, nextOffset)),
					)
				: label(`More results available. Ask for the next page with offset ${nextOffset}.`, "muted"),
		)
	else if (search?.pagination?.hasMore) box.append(warning(TRACE_PAGE_LIMIT_NOTICE))
	return box
}

function services(data: Output<"service_map">, actions: Actions) {
	if (data.edges.length === 0) return empty("No service dependencies in this window.")
	const box = div()
	const names = [...new Set(data.edges.flatMap((e) => [e.sourceService, e.targetService]))].sort()
	const picker = el("select")
	picker.setAttribute("aria-label", "Focus service")
	for (const n of names) picker.append(el("option", "", n))
	const graph = div("network scroll")
	const title = heading("Service map", `${names.length} services · ${data.edges.length} connections`)
	box.append(
		line(title, picker),
		div("muted", data.timeRange.start + " – " + data.timeRange.end + " UTC"),
		graph,
	)
	function focus(name: string) {
		picker.value = name
		const from = div(),
			to = div()
		for (const e of data.edges) {
			const outgoing = e.sourceService === name
			if (!outgoing && e.targetService !== name) continue
			const other = outgoing ? e.targetService : e.sourceService
			const card = button("", () => focus(other), "node")
			const rate =
				e.callCount > 0 ? number((e.errorCount * 100) / e.callCount) + "% errors" : "No calls"
			card.append(
				el("strong", "", other),
				div("muted", number(e.callCount) + " calls · " + ms(e.avgDurationMs) + " avg"),
				label(rate, e.errorCount > 0 ? "bad" : "muted"),
			)
			card.title = ms(e.maxDurationMs) + " max · " + e.errorCount + " errors"
			;(outgoing ? to : from).append(card)
		}
		const center = div("focus")
		center.append(el("strong", "", name))
		if (actions.open)
			center.append(
				button("Traces →", () =>
					actions.open?.("search_traces", {
						service: name,
						environment: data.environment,
						start_time: data.timeRange.start,
						end_time: data.timeRange.end,
					}),
				),
			)
		if (from.childElementCount === 0) from.append(empty("No callers"))
		if (to.childElementCount === 0) to.append(empty("No callees"))
		graph.replaceChildren(from, label("→"), center, label("→"), to)
	}
	picker.onchange = () => focus(picker.value)
	const calls = new Map<string, number>()
	for (const { sourceService } of data.edges) calls.set(sourceService, (calls.get(sourceService) ?? 0) + 1)
	focus(data.service ?? names.reduce((a, b) => ((calls.get(b) ?? 0) > (calls.get(a) ?? 0) ? b : a)))
	return box
}

function dashboard(data: Output<"get_dashboard"> | Output<"preview_dashboard">, actions: Actions) {
	const board = "draft" in data ? data.draft : data.dashboard
	const box = div()
	box.append(
		heading(
			board.name,
			`${board.widgets.length} widgets · ${"draft" in data ? "Unsaved layout · No queries run" : "Saved dashboard"}`,
		),
	)
	if ("draft" in data) for (const w of data.warnings) box.append(warning(w))
	// Coordinates start over on the root canvas and on each section tab.
	type Widget = (typeof board.widgets)[number]
	const grids = new Map<string, { title: string; widgets: Widget[] }>()
	function canvas(sectionId?: string, tabId?: string, title?: string) {
		const key = JSON.stringify([sectionId, tabId])
		let group = grids.get(key)
		if (!group) {
			group = { title: title ?? [sectionId, tabId].filter(Boolean).join(" · "), widgets: [] }
			grids.set(key, group)
		}
		return group.widgets
	}
	canvas()
	for (const section of board.sections ?? []) {
		for (const tab of section.tabs) {
			const title = section.tabs.length > 1 ? [section.title, tab.title].join(" · ") : section.title
			canvas(section.id, tab.id, title)
		}
	}
	for (const w of board.widgets) canvas(w.sectionId, w.tabId).push(w)
	for (const { title, widgets } of grids.values()) {
		if (widgets.length === 0) continue
		if (title) box.append(el("h3", "", title))
		const grid = div("board")
		const layout = normalizeLayout(
			widgets.map(({ id, layout: { x, y, w, h } }) => ({ i: id, x, y, w, h })),
			12,
			"vertical",
		)
		for (const [index, w] of widgets.entries()) {
			const cell = required(layout[index])
			const tile = el("details", "tile")
			const summary = el("summary")
			summary.append(div("muted", w.visualization), el("strong", "", w.display.title || w.id))
			tile.style.gridColumn = `${1 + cell.x} / span ${cell.w}`
			tile.style.gridRow = `${1 + cell.y} / span ${cell.h}`
			tile.append(summary)
			if ("dashboard" in data && actions.open)
				tile.append(
					button("Load data →", () =>
						actions.open?.("inspect_chart_data", {
							dashboard_id: data.dashboard.id,
							widget_id: w.id,
							include_points: true,
						}),
					),
				)
			tile.append(fields({ size: `${w.layout.w} × ${w.layout.h}`, source: w.dataSource }))
			grid.append(tile)
		}
		box.append(grid)
	}
	return box
}

function widget(data: Output<"inspect_chart_data">, actions: Actions, requestedPoints: boolean) {
	const box = div()
	box.append(
		heading(
			data.widget.title || data.widget.id,
			data.dashboardName + " · " + data.verdict.replaceAll("_", " "),
		),
	)
	if (data.outcome === "unsupported") box.append(warning("This widget does not support data inspection."))
	for (const note of [...data.flags, ...data.notes]) box.append(warning(note))
	if (data.rawSql) {
		if (data.rawSql.error) box.append(warning(data.rawSql.error))
		const rows = div("scroll")
		rows.append(div("muted", `${data.rawSql.rows.length} of ${data.rawSql.rowCount} rows`))
		for (const row of data.rawSql.rows) rows.append(fields(row))
		box.append(rows)
	}
	let partial = false
	for (const query of data.queries) {
		const { stats } = query
		box.append(el("h3", "", query.queryName + " · " + stats.rowCount + " rows"))
		if (query.error) box.append(warning(query.error))
		if (query.reducedValue != null) box.append(el("h2", "", number(query.reducedValue)))
		if (stats.seriesStats.length === 0) continue
		const samples = required(stats.seriesStats[0]).samples
		if (stats.firstBucket && stats.seriesStats.every((s) => s.samples.length === stats.rowCount)) {
			const points = samples.map((sample, i) => ({
				bucket: sample.bucket ?? "",
				series: Object.fromEntries(
					stats.seriesStats.flatMap((s) => {
						const value = s.samples[i]?.value
						return value == null ? [] : [[s.name, value]]
					}),
				),
			}))
			box.append(series(points, number))
		} else {
			if (!stats.firstBucket)
				box.append(
					breakdown(
						samples.flatMap((s) =>
							s.value === null ? [] : [{ name: s.bucket ?? "", value: s.value }],
						),
						number,
					),
				)
			if (samples.length < stats.rowCount) {
				partial ||= !!stats.firstBucket
				box.append(warning("Summary only · " + samples.length + " samples per series"))
			}
			for (const s of stats.seriesStats)
				box.append(fields({ series: s.name, min: s.min, max: s.max, average: s.avg }))
		}
	}
	if (partial && requestedPoints)
		box.append(warning("Narrow the time range to fit the 2,000-value chart preview."))
	if (partial && actions.open && !requestedPoints)
		box.append(
			button("Request chart points", () =>
				actions.open?.("inspect_chart_data", {
					dashboard_id: data.dashboardId,
					widget_id: data.widget.id,
					include_points: true,
					start_time: data.timeRange.startTime,
					end_time: data.timeRange.endTime,
					variables: data.variables ? JSON.stringify(data.variables) : undefined,
				}),
			),
		)
	return box
}

type Result = Output<
	| "get_dashboard"
	| "preview_dashboard"
	| "inspect_chart_data"
	| "service_map"
	| "search_logs"
	| "inspect_trace"
	| "query_data"
	| "find_slow_traces"
	| "search_traces"
	| "inspect_span"
>
function render(data: Result, actions: Actions, requestedPoints = false) {
	if ("spans" in data) return waterfall(data, actions)
	if ("logs" in data) return logs(data, actions)
	if ("traces" in data) return traces(data, actions)
	if ("edges" in data) return services(data, actions)
	if ("queryContext" in data) return chart(data, actions)
	if ("dashboard" in data || "draft" in data) return dashboard(data, actions)
	if ("widget" in data) return widget(data, actions, requestedPoints)
	if ("found" in data) return data.found ? fields(data) : empty("Span not found.")
	return warning("Unknown Maple result. See the text response.")
}

let generation = 0
// Every host result, including errors and cancellation, supersedes earlier drilldowns.
export function resetView(message = "") {
	generation++
	main.inert = false
	status.textContent = ""
	main.textContent = message
}

export function show(result: unknown, host: Host) {
	resetView()
	const current = generation
	const history: Node[][] = []
	const actions: Actions = { select: host.select }
	const { read } = host
	if (read)
		actions.open = (name, args) => {
			if (main.inert) return
			main.inert = true
			status.textContent = "Loading…"
			void read(name, args)
				.then((next) => {
					if (generation !== current) return
					const view = render(next as Result, actions, args.include_points === true)
					history.push(Array.from(main.childNodes))
					const back = button(
						"← Back",
						() => {
							main.replaceChildren(...required(history.pop()))
							status.textContent = ""
						},
						"back",
					)
					main.replaceChildren(back, view)
					status.textContent = ""
					main.inert = false
					back.focus()
				})
				.catch((err: unknown) => {
					if (generation === current) status.textContent = String(err)
				})
				.finally(() => {
					if (generation === current) main.inert = false
				})
		}
	main.replaceChildren(render(result as Result, actions))
}
