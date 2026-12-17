import { traceEnvironmentArgs } from "../src/mcp/tools/trace-search-args"
import {
	required,
	button,
	clock,
	div,
	el,
	empty,
	epoch,
	heading,
	label,
	line,
	number,
	paint,
	stamp,
	warning,
	type Actions,
	type Output,
} from "./ui"

type Query = Output<"query_data">
type Point = Extract<Query["result"], { kind: "timeseries" }>["data"][number]
const suffix = {
	duration_ms: " ms",
	duration_us: " µs",
	duration_ns: " ns",
	duration_s: " s",
	percent: "%",
	percent_100: "%",
	bytes: " B",
	requests_per_sec: " req/s",
	number: "",
}

function svg(tag: string, attrs: Record<string, string | number>) {
	const node = document.createElementNS("http://www.w3.org/2000/svg", tag)
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
	return node
}

export function series(
	points: readonly Point[],
	format: (v: number) => string,
	drill?: (time: number, next?: number) => (() => void) | undefined,
) {
	const box = div()
	const data = points.map((p) => ({ ...p, time: epoch(p.bucket) })).sort((a, b) => a.time - b.time)
	if (data.length === 0) return empty("No data points returned.")
	if (data.some((p) => !Number.isFinite(p.time)))
		return warning("Unknown time format. See the tool result for values.")
	const names = [...new Set(data.flatMap((p) => Object.keys(p.series)))]
	if (names.length === 0) return empty("No series returned.")
	const shown = new Set(names.slice(0, 8))
	const legend = div("legend")
	const graph = div("graph")
	box.append(legend, graph)
	let left = 0,
		right = data.length - 1
	for (const [i, name] of names.entries()) {
		const key = paint(
			button(
				"",
				() => {
					if (shown.has(name)) {
						if (shown.size === 1) return
						shown.delete(name)
					} else shown.add(name)
					key.setAttribute("aria-pressed", String(shown.has(name)))
					draw()
				},
				"key",
			),
			i,
		)
		key.setAttribute("aria-pressed", String(shown.has(name)))
		key.append(label("", "mark"), label(name || "Value", "clip"))
		legend.append(key)
	}
	function appendReset(target: HTMLElement) {
		if (left !== 0 || right !== data.length - 1)
			target.append(
				button("Reset zoom", () => {
					left = 0
					right = data.length - 1
					draw()
				}),
			)
	}
	function draw() {
		const slice = data.slice(left, right + 1)
		const start = required(slice[0]).time,
			end = required(slice.at(-1)).time
		const active = [...shown]
		let high = -Infinity,
			low = Infinity
		for (const p of slice)
			for (const key of active) {
				const value = p.series[key]
				if (value !== undefined && Number.isFinite(value)) {
					high = Math.max(value, high)
					low = Math.min(value, low)
				}
			}
		if (!Number.isFinite(high)) {
			graph.replaceChildren(empty("No values for these series."))
			appendReset(graph)
			return
		}
		low = Math.min(0, low)
		high = Math.max(0, high)
		if (high === low) high = 1
		const panel = div("plot")
		const chart = svg("svg", { viewBox: "0 0 1000 180", preserveAspectRatio: "none" })
		const x = (t: number) => (end === start ? 500 : (1000 * (t - start)) / (end - start))
		const y = (v: number) => 176 - (172 * (v - low)) / (high - low)
		for (let i = 0; i < 5; i++) {
			const v = high - ((high - low) * i) / 4
			const tick = div("tick mono", format(v))
			tick.style.top = y(v) / 1.8 + "%"
			panel.append(tick)
		}
		active.forEach((name) => {
			let d = ""
			let linked = false
			const color = paint(div(), names.indexOf(name)).style.getPropertyValue("--ink")
			for (const [i, p] of slice.entries()) {
				const v = p.series[name]
				if (v === undefined || !Number.isFinite(v)) {
					linked = false
					continue
				}
				if (!linked && !Number.isFinite(slice[i + 1]?.series[name]))
					chart.append(svg("circle", { cx: x(p.time), cy: y(v), r: 3, fill: color }))
				d += (linked ? "L" : "M") + x(p.time) + " " + y(v)
				linked = true
			}
			chart.append(
				svg("path", {
					d,
					stroke: color,
					fill: "none",
					"stroke-width": 2,
					"stroke-linejoin": "round",
					"vector-effect": "non-scaling-stroke",
				}),
			)
		})
		const cursor = div("cursor"),
			brush = div("brush")
		panel.append(chart, brush, cursor)
		const readout = div("readout mono")
		const slider = el("input")
		slider.type = "range"
		slider.setAttribute("aria-label", "Inspect time bucket")
		slider.min = "0"
		slider.max = String(slice.length - 1)
		// The inclusive timeline can end with a point exactly at the range end.
		// Keep its value visible, but start on the last bucket we can actually query.
		const lookups = drill && slice.map((p, i) => drill(p.time, data[left + i + 1]?.time))
		let pinned = lookups?.findLastIndex(Boolean) ?? -1
		if (pinned < 0) pinned = slice.length - 1
		const lookup = button("Traces in bucket →", () => lookups?.[slider.valueAsNumber]?.(), "primary")
		function inspect(i: number) {
			lookup.disabled = !lookups?.[i]
			const point = required(slice[i])
			slider.value = String(i)
			cursor.style.left = x(point.time) / 10 + "%"
			readout.replaceChildren(label(point.bucket + " UTC", "muted"))
			for (const name of active) {
				const v = point.series[name]
				const item = paint(label("", "value"), names.indexOf(name))
				item.append(label("", "mark"), (name || "Value") + " " + (v === undefined ? "—" : format(v)))
				readout.append(item)
			}
		}
		slider.oninput = () => {
			pinned = slider.valueAsNumber
			inspect(pinned)
		}
		inspect(pinned)
		let anchor: number | undefined
		const index = (ev: PointerEvent) => {
			const rect = panel.getBoundingClientRect()
			const target = start + ((ev.clientX - rect.left) / rect.width) * (end - start)
			return slice.reduce(
				(best, p, i) =>
					Math.abs(p.time - target) < Math.abs(required(slice[best]).time - target) ? i : best,
				0,
			)
		}
		panel.onpointerdown = (e) => {
			panel.setPointerCapture(e.pointerId)
			anchor = index(e)
			inspect(anchor)
		}
		panel.onpointermove = (e) => {
			const i = index(e)
			inspect(i)
			if (anchor === undefined) return
			const a = x(required(slice[anchor]).time),
				b = x(required(slice[i]).time)
			brush.style.left = Math.min(a, b) / 10 + "%"
			brush.style.width = Math.abs(a - b) / 10 + "%"
		}
		panel.onpointerleave = () => {
			if (anchor === undefined) inspect(pinned)
		}
		panel.onpointercancel = () => {
			anchor = undefined
			brush.style.width = "0"
		}
		panel.onpointerup = (e) => {
			const i = index(e)
			if (anchor === i) {
				pinned = i
				inspect(i)
			}
			if (anchor !== undefined && i !== anchor) {
				right = left + Math.max(i, anchor)
				left += Math.min(i, anchor)
				draw()
			}
			anchor = undefined
		}
		const controls = line(label(drill ? "Click to select · Drag to zoom" : "Drag to zoom", "muted"))
		appendReset(controls)
		if (lookups) controls.append(lookup)
		graph.replaceChildren(
			panel,
			line(
				label(clock(required(slice[0]).bucket), "mono"),
				slider,
				label(clock(required(slice.at(-1)).bucket), "mono"),
			),
			readout,
			controls,
		)
	}
	draw()
	return box
}

export function chart(q: Query, actions: Actions) {
	const box = div()
	const ctx = q.queryContext
	const unit = q.unit === "bytes" && q.metric === "rate" ? " B/s" : suffix[q.unit]
	const format = (n: number) => number(q.unit === "percent" ? n * 100 : n) + unit
	box.append(
		heading(
			[ctx.serviceName, ctx.metricName || q.metric.replaceAll("_", " ")].filter(Boolean).join(" · "),
			q.timeRange.start + " – " + q.timeRange.end + " UTC",
		),
	)
	for (const w of q.warnings ?? []) box.append(warning(w))
	if (q.result.kind === "timeseries") {
		const data = q.result.data
		const rangeStart = epoch(q.timeRange.start)
		const rangeEnd = epoch(q.timeRange.end)
		const drill =
			ctx.source === "traces" && actions.open
				? (t: number, next?: number) => {
						const end =
							ctx.bucketSeconds !== undefined
								? t + ctx.bucketSeconds * 1000
								: (next ?? rangeEnd)
						const start_time = stamp(Math.max(t, rangeStart))
						const end_time = stamp(Math.min(end, rangeEnd))
						if (start_time >= end_time) return undefined
						const args = {
							service: ctx.serviceName,
							...traceEnvironmentArgs(ctx.environments),
							start_time,
							end_time,
						}
						return () =>
							actions.open?.("search_traces", {
								...args,
								span_name: ctx.spanName,
								...(ctx.rootSpansOnly ? { root_only: true } : { span_level: true }),
							})
					}
				: undefined
		box.append(series(data, format, drill))
		if (drill)
			box.append(
				div(
					"muted",
					"Trace lookup uses the time bucket, span scope, service, environments and span name when available. Other filters are omitted.",
				),
			)
	} else box.append(breakdown(q.result.data, format))
	return box
}

export function breakdown(data: readonly { name: string; value: number }[], format: (v: number) => string) {
	const list = div("scroll")
	const max = data.reduce((m, p) => Math.max(m, Math.abs(p.value)), 0)
	for (const { name, value } of data) {
		const bar = paint(div("measure"), value < 0 ? 4 : 0)
		bar.style.width = (max === 0 ? 0 : (100 * Math.abs(value)) / max) + "%"
		const row = div("rank")
		row.append(line(label(name || "(empty)", "clip"), label(format(value), "mono")), bar)
		list.append(row)
	}
	return data.length > 0 ? list : empty("No values returned.")
}
