// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { TraceFlow } from "@maple/views/kit/flow/TraceFlow"
import { styleText } from "@maple/views/kit/style-text"
import { Flamegraph } from "@maple/views/kit/traces/Flamegraph"
import { Number as Num, DateTime, Option, Array as Arr } from "effect"
import { BASE_TIME, SERVICES, TOTAL_DURATION_MS, TRACE_ID, WATERFALL_ROWS } from "./fixture"
import { flameProps, flowProps, type Message, type Model, type Tab, TraceExplorerMessage } from "./model"

type H = Html.H<Message>

const TABS: ReadonlyArray<readonly [Tab, string]> = [
	["flow", "Flow"],
	["waterfall", "Waterfall"],
	["flamegraph", "Flamegraph"],
]
const CHART_BG = { 1: "bg-chart-1", 2: "bg-chart-2", 3: "bg-chart-3", 4: "bg-chart-4" } as const
const CHART_TEXT = { 1: "text-chart-1", 2: "text-chart-2", 3: "text-chart-3", 4: "text-chart-4" } as const
const SERVICE_TEXT = [CHART_TEXT[1], CHART_TEXT[2], CHART_TEXT[3], CHART_TEXT[4]] as const
const STATUS_CHIP = "bg-[color:var(--severity-info)]/10 text-[color:var(--severity-info)]"
const AXIS = ["0ms", "50ms", "100ms", "150ms", "203ms"] as const

const formatMs = (ms: number): string =>
	ms < 1000 ? `${ms.toFixed(1)}ms` : `${Num.divideUnsafe(ms, 1000).toFixed(2)}s`

const summary = (h: H) =>
	h.div.class("px-4 py-3 border-b border-border bg-background").children(
		h.div.class("text-xs text-foreground font-medium mb-2").children("POST /checkout"),
		h.div.class("text-[10px] text-muted-foreground mb-3").children("8 spans across 4 services"),
		h.div.class("flex flex-wrap items-center gap-2").children(
			Arr.map(SERVICES, (service, index) =>
				h.span
					.class(`text-[9px] border border-border px-1.5 py-0.5 font-mono ${SERVICE_TEXT[index]}`)
					.children(service),
			),
			h.span
				.class("text-[9px] border border-border px-1.5 py-0.5 text-muted-foreground")
				.children("203ms"),
			h.span.class(`text-[9px] px-1.5 py-0.5 ${STATUS_CHIP}`).children("Ok"),
		),
	)

const tabBar = (h: H, current: Tab) =>
	h.div
		.attrs({
			class: "flex items-center gap-0 border-b border-border bg-background px-4",
			role: "tablist",
		})
		.children(
			Arr.map(TABS, ([tab, label]) =>
				h.button
					.attrs({
						type: "button",
						role: "tab",
						"aria-selected": tab === current ? "true" : "false",
						class: `text-[10px] px-3 py-2 border-b-2 ${
							tab === current
								? "text-foreground font-medium border-primary"
								: "text-muted-foreground border-transparent hover:text-foreground"
						}`,
					})
					.on("click", TraceExplorerMessage.ClickedTab({ tab }))
					.children(label),
			),
		)

const waterfallRow = (h: H, row: (typeof WATERFALL_ROWS)[number], selected: string | null) => {
	const { span, color } = row
	const startPct = Num.multiply(
		Num.divideUnsafe(
			Num.subtract(
				Option.getOrUndefined(DateTime.make(span.startTime))?.epochMilliseconds ?? Number.NaN,
				Option.getOrUndefined(DateTime.make(BASE_TIME))?.epochMilliseconds ?? Number.NaN,
			),
			TOTAL_DURATION_MS,
		),
		100,
	)
	const widthPct = Num.multiply(Num.divideUnsafe(span.durationMs, TOTAL_DURATION_MS), 100)
	const isSelected = selected === span.spanId
	// Row fill only: selection is carried by tone, never a coloured left stripe (DESIGN.md §6).
	const tone = isSelected ? "bg-primary/10" : "hover:bg-muted/20"
	const click = TraceExplorerMessage.ClickedWaterfallRow({ spanId: span.spanId })
	return h.div
		.key(span.spanId)
		.attrs({
			class: `flex items-center px-4 py-1.5 text-[10px] cursor-pointer ${tone}`,
			role: "button",
			tabindex: "0",
			"aria-pressed": isSelected ? "true" : "false",
		})
		.on("click", click)
		.on("keydown", ({ key }) => (key === "Enter" || key === " " ? click : undefined), {
			preventDefault: true,
		})
		.children(
			h.div
				.attrs({
					class: "w-28 md:w-36 shrink-0 flex items-center gap-1",
					style: styleText({ "padding-left": `${Num.multiply(span.depth, 12)}px` }),
				})
				.children(
					span.depth > 0 && h.span.class("text-muted-foreground/30").children("└"),
					h.span.class(`w-1.5 h-1.5 shrink-0 ${CHART_BG[color]}`),
					h.span
						.class(`font-mono text-[9px] truncate ${CHART_TEXT[color]}`)
						.children(span.serviceName),
				),
			h.span
				.class(
					"w-20 md:w-28 shrink-0 text-muted-foreground font-mono text-[9px] truncate hidden sm:block",
				)
				.children(span.spanName),
			h.div.class("flex-1 relative h-4 mx-2 hidden sm:block").children(
				h.div
					.attrs({
						class: `absolute top-0.5 h-3 ${CHART_BG[color]}`,
						style: styleText({ left: `${startPct}%`, width: `${widthPct}%` }),
					})
					.children(
						h.span
							.class("text-[8px] text-background px-1 leading-3 truncate block font-medium")
							.children(span.spanName),
					),
			),
			h.span
				.class("w-14 text-right shrink-0 text-muted-foreground font-mono text-[9px]")
				.children(formatMs(span.durationMs)),
			h.span
				.class("w-12 text-right shrink-0")
				.children(h.span.class(`text-[8px] px-1 py-0.5 ${STATUS_CHIP}`).children(span.statusCode)),
		)
}

const waterfall = (h: H, selected: string | null) =>
	h.div.children(
		h.div
			.class(
				"hidden sm:flex items-center text-[9px] text-muted-foreground border-b border-border bg-muted/30 px-4 py-1.5",
			)
			.children(
				h.span.class("w-28 md:w-36 shrink-0").children("Service"),
				h.span.class("w-20 md:w-28 shrink-0").children("Span"),
				h.span.class("flex-1").children("Timeline"),
				h.span.class("w-14 text-right shrink-0").children("Duration"),
				h.span.class("w-12 text-right shrink-0").children("Status"),
			),
		h.div
			.class("divide-y divide-border")
			.children(Arr.map(WATERFALL_ROWS, (row) => waterfallRow(h, row, selected))),
		h.div
			.class(
				"hidden sm:flex items-center justify-between px-4 py-2 border-t border-border bg-background",
			)
			.children(
				Arr.map(AXIS, (tick) => h.span.class("text-[8px] text-muted-foreground").children(tick)),
			),
	)

const selectSpan = (event: { readonly spanId: string }) =>
	TraceExplorerMessage.SelectedSpan({ spanId: event.spanId })

// Each tab's component is keyed by the tab: it mounts afresh on return, fitted again, zoomed out.
const visualization = (h: H, model: Model) => {
	switch (model.tab) {
		case "flow":
			return h.div
				.class("h-[500px]")
				.children(
					TraceFlow(h, { key: "flow", props: flowProps(model.selectedSpanId), onEmit: selectSpan }),
				)
		case "waterfall":
			return h.div.children(waterfall(h, model.selectedSpanId))
		case "flamegraph":
			return h.div.children(
				Flamegraph(h, {
					key: "flamegraph",
					props: flameProps(model.selectedSpanId),
					onEmit: selectSpan,
				}),
			)
	}
}

/** `.live-frame`, like every other artifact on the site: its head states the route and the trace id. */
export const TraceExplorerView = (h: H, model: Model) =>
	h.div
		.class("live-frame")
		.children(
			h.div
				.class("live-frame__head")
				.children(
					h.span.children("/traces"),
					h.span.class("text-fg normal-case tracking-normal").children(TRACE_ID),
				),
			summary(h),
			tabBar(h, model.tab),
			visualization(h, model),
		)
