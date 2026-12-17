import {
	required,
	button,
	clock,
	div,
	el,
	empty,
	epoch,
	fields,
	heading,
	label,
	line,
	ms,
	paint,
	stamp,
	warning,
	type Actions,
	type Output,
} from "./ui"

// Both inspection tools can skip the trace index when given a time near the span.
function timeHint(timestamp?: string) {
	const time = epoch(timestamp)
	return Number.isFinite(time) ? { timestamp: stamp(time) } : undefined
}

export function viewTrace(actions: Actions, traceId: string, timestamp?: string) {
	return button("View trace →", () =>
		actions.open?.("inspect_trace", { trace_id: traceId, ...timeHint(timestamp) }),
	)
}

export function fullSpan(actions: Actions, traceId: string, spanId: string, startTime?: string) {
	return button("Full span →", () =>
		actions.open?.("inspect_span", { trace_id: traceId, span_id: spanId, ...timeHint(startTime) }),
	)
}

export function waterfall(trace: Output<"inspect_trace">, actions: Actions) {
	const { spans, traceId } = trace
	if (spans.length === 0) return empty("No spans returned for this trace.")
	const services = [...new Set(spans.map((s) => s.serviceName))]
	const times = spans.map((s) => epoch(s.startTime))
	const origin = Math.min(...times.filter(Number.isFinite))
	const range = Math.max(
		0.001,
		...spans.map((s, i) => (Number.isFinite(times[i]) ? required(times[i]) - origin + s.durationMs : 0)),
	)
	const errors = spans.filter((s) => s.statusCode === "Error")
	const box = div()
	const title = heading(
		required(spans[0]).spanName,
		`${ms(trace.rootDurationMs)} · ${spans.length} spans · ${services.length} services`,
	)
	const badge = label(
		errors.length > 0 ? `${errors.length} error${errors.length === 1 ? "" : "s"}` : "No errors shown",
		errors.length > 0 ? "bad" : "muted",
	)
	box.append(line(title, badge))
	if (
		trace.truncated ||
		trace.spanCap ||
		trace.errorsOnly ||
		trace.rootMissing ||
		trace.boundsUnchecked ||
		(trace.orphanSpanCount ?? 0) > 0
	) {
		box.append(
			warning(
				`Partial trace · ${spans.length} spans shown${trace.rootMissing ? " · root missing" : ""}`,
			),
		)
	}
	if (trace.timestamp) {
		const note = div("muted", "Time-limited trace. Spans separated by a day or more may be missing.")
		if (actions.open)
			note.append(
				" ",
				button("Search full retention", () => actions.open?.("inspect_trace", { trace_id: traceId })),
			)
		box.append(note)
	}
	const timeline = div("scroll waterfall")
	const ticks = div("ticks")
	for (const t of [0, 0.25, 0.5, 0.75, 1]) ticks.append(label(ms(t * range)))
	const head = div("spanRow ruler")
	head.append(label("Operation"), ticks)
	timeline.append(head)
	const inspector = div("inspector")
	const collapsed = new Set<number>()
	const rows: HTMLElement[] = []
	let active = -1
	function select(i: number) {
		rows[active]?.classList.remove("selected")
		active = i
		required(rows[i]).classList.add("selected")
		const span = required(spans[i])
		const name = el("strong", "", span.spanName)
		const title = line(name, label(ms(span.durationMs), "mono"))
		inspector.replaceChildren(title)
		if (span.statusMessage) inspector.append(warning(span.statusMessage))
		inspector.append(
			fields({
				...span.attributes,
				service: span.serviceName,
				"span.id": span.spanId,
				status: span.statusCode,
			}),
		)
		const details = el("details")
		details.append(
			el("summary", "", "Trace, resource and logs"),
			fields({
				...span.resourceAttributes,
				"trace.id": traceId,
				start: span.startTime,
				events: span.events,
			}),
		)
		for (const log of trace.logs.filter((l) => l.spanId === span.spanId))
			details.append(div("mono", clock(log.timestamp) + " " + log.body))
		inspector.append(details)
		const controls = line()
		if (actions.open) controls.append(fullSpan(actions, traceId, span.spanId, span.startTime))
		const share = actions.select
		if (share) {
			const feedback = label("", "bad")
			feedback.setAttribute("role", "status")
			const add = button(
				"Use in chat",
				() => {
					feedback.textContent = ""
					add.disabled = true
					void share(traceId, span.spanId)
						.then(() => {
							add.textContent = "Added to context"
						})
						.catch((err: unknown) => {
							add.disabled = false
							feedback.textContent = String(err)
						})
				},
				"primary",
			)
			controls.append(feedback, add)
		}
		if (controls.childElementCount > 0) inspector.append(controls)
	}
	function fold() {
		let hideBelow = Infinity
		spans.forEach((s, i) => {
			const hidden = s.depth > hideBelow
			required(rows[i]).hidden = hidden
			if (!hidden) hideBelow = collapsed.has(i) ? s.depth : Infinity
		})
	}
	spans.forEach((s, i) => {
		const row = paint(div("spanRow"), services.indexOf(s.serviceName))
		const op = div("operation")
		op.style.paddingLeft = Math.min(s.depth, 6) * 11 + "px"
		if ((spans[i + 1]?.depth ?? 0) > s.depth) {
			const toggle = button(
				"⌄",
				() => {
					if (collapsed.has(i)) collapsed.delete(i)
					else collapsed.add(i)
					toggle.textContent = collapsed.has(i) ? "›" : "⌄"
					toggle.setAttribute("aria-expanded", String(!collapsed.has(i)))
					fold()
					if (rows[active]?.hidden === true) select(i)
				},
				"toggle",
			)
			toggle.setAttribute("aria-label", "Toggle children of " + s.spanName)
			toggle.setAttribute("aria-expanded", "true")
			op.append(toggle)
		} else op.append(label("", "toggle"))
		const pick = button("", () => select(i), "name")
		pick.title = s.serviceName + " · " + s.spanName
		pick.append(label("", "mark"), label(s.spanName, "clip"))
		op.append(pick)
		const lane = button("", () => select(i), "lane")
		lane.setAttribute("aria-label", pick.title + " · " + ms(s.durationMs))
		const bar = label("", "bar")
		if (s.statusCode === "Error") row.classList.add("error")
		if (Number.isFinite(times[i])) {
			bar.style.left = (100 * (required(times[i]) - origin)) / range + "%"
			bar.style.width = (100 * s.durationMs) / range + "%"
			lane.append(bar)
		} else lane.append(label("Start unknown", "muted"))
		row.append(op, lane, label(ms(s.durationMs), "duration"))
		rows.push(row)
		timeline.append(row)
	})
	box.append(timeline, inspector)
	select(
		Math.max(
			0,
			spans.findLastIndex((s) => s.statusCode === "Error"),
		),
	)
	return box
}

export function logs(data: Output<"search_logs">, actions: Actions) {
	const box = div()
	const search = el("input")
	search.placeholder = "Filter messages or services"
	search.type = "search"
	search.setAttribute("aria-label", search.placeholder)
	const levels = el("select")
	levels.setAttribute("aria-label", "Severity")
	for (const severity of new Set(["", ...data.logs.map((l) => l.severityText)])) {
		const option = el("option", "", severity || "All levels")
		option.value = severity
		levels.append(option)
	}
	const list = div("scroll")
	const count = div("muted")
	function render() {
		const query = search.value.toLowerCase()
		list.replaceChildren()
		for (const log of data.logs) {
			if (levels.value && log.severityText !== levels.value) continue
			if (![log.serviceName, log.body].some((s) => s.toLowerCase().includes(query))) continue
			const entry = el("details", "entry")
			const summary = el("summary")
			summary.append(
				label(clock(log.timestamp), "mono muted"),
				label(log.severityText, /error|fatal/i.test(log.severityText) ? "bad" : "mono"),
				label(log.serviceName, "clip"),
				label(log.body, "clip mono"),
			)
			entry.append(summary, fields(log))
			if (actions.open && log.traceId) entry.append(viewTrace(actions, log.traceId, log.timestamp))
			list.append(entry)
		}
		count.textContent = `${list.childElementCount} of ${data.logs.length} returned · ${data.totalCount}${data.totalIsLowerBound ? "+" : ""} matched`
		if (list.childElementCount === 0) list.append(empty("No matching logs."))
	}
	search.oninput = levels.onchange = render
	render()
	box.append(
		heading("Logs", data.timeRange.start + " – " + data.timeRange.end + " UTC"),
		line(search, levels),
		count,
		list,
	)
	return box
}
