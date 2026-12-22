import type { Html } from "effect/ui/html"
import { cacheResultStyles, getCacheInfo } from "@maple/ui/lib/cache"
import { CLOUDFLARE_ACCENT_CLASS } from "@maple/ui/lib/cloud-platforms/accents"
import { getServiceColor, getServiceInk } from "@maple/ui/lib/colors"
import { formatDuration } from "@maple/ui/lib/format"
import { getHttpInfo, httpStatusTone } from "@maple/ui/lib/http"
import { getSpanKindLabel } from "@maple/ui/lib/span-kind"
import { spanStartMs } from "@maple/ui/lib/span-tree"
import { severityTone, TONE_COLOR, TONE_FILL, TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, DateTime, Array as Arr, Option, String as Str } from "effect"
import {
	commandEnding,
	type EffectUiSpan,
	effectUiSpan,
	phaseLabel,
	sourceMark,
} from "../../traces/effect-ui"
import type { SpanNodeData } from "../../traces/trace-data"
import { rowPlatform } from "../../traces/waterfall/platform"
import type { RowContext, RowSearch } from "../../traces/waterfall/row"
import { type Mark, serviceRuntime, spanTech } from "../../traces/waterfall/tech"
import { countDescendants, type TreeRow, treeLevel } from "../../traces/waterfall/tree"
import { typographyClass } from "../typography.helpers"
import { Badge } from "../Display"
import { HttpMethodBadge } from "../HttpMethodBadge"
import { DisclosureChevron } from "../DisclosureChevron"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { Pressable } from "../Pressable"
import { SelectableRow } from "../SelectableRow"
import { ServiceLabel } from "../ServiceLabel"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { TraceStatusBadge } from "../TraceBadges"
import { TruncatedId } from "../TruncatedId"
import { TruncatedText } from "../TruncatedText"
import { Typography } from "../Typography"

// A waterfall row and its pixel duration bar (Effect UI), as `../../traces/waterfall/row`.

export type { RowContext } from "../../traces/waterfall/row"

/** What a row tells its list: a parent's chevron, or the row itself, was clicked. */
export type WaterfallRowEvents<M> = Readonly<{
	clickedToggle: (spanId: string) => M
	clickedRow: (spanId: string) => M
}>

/** A bad outcome badge's look. */
const BAD_OUTCOME_STYLE = typographyClass({
	tone: "error",
	className: "bg-severity-error-a2 border-severity-error-a3",
})

const MAX_INDENT_DEPTH = 10
const TOTAL_BLOCKS = 27
/** One tree column: a toggle's slot, and how far each level steps in. */
const COLUMN_PX = 20
const ELBOW_RADIUS = "var(--radius-md)"
/** How far a branch stops short of a chevron's centre, and of a leaf's mark. */
const CHEVRON_REACH_PX = 8
const LEAF_REACH_PX = 5
const LINE = "absolute border-foreground/15"

/** A column's centre line, where its toggle sits and its rail runs. */
const railX = (column: number): string =>
	`${Num.sum(Num.multiply(column, COLUMN_PX), Num.divideUnsafe(COLUMN_PX, 2))}px`

/** The call-path lines: ancestor rails, this row's branch off its parent, and the stem down to its first child. */
const TreeLines = <M>(h: Html.H<M>, row: TreeRow, isExpanded: boolean) => {
	const level = treeLevel(row)
	const isLeaf = row.node.children.length === 0
	const reach = Num.subtract(COLUMN_PX, isLeaf ? LEAF_REACH_PX : CHEVRON_REACH_PX)
	return [
		...Arr.flatMap(row.rails.slice(0, MAX_INDENT_DEPTH), (continues, column) =>
			continues
				? [
						h.span.attrs({
							class: `${LINE} inset-y-0 border-l`,
							style: styleText({ left: railX(column) }),
						}),
					]
				: [],
		),
		...(level > 0 && level <= MAX_INDENT_DEPTH
			? [
					h.span.attrs({
						class: `${LINE} top-0 h-1/2 border-b border-l`,
						style: styleText({
							left: railX(Num.decrement(level)),
							width: `${reach}px`,
							"border-bottom-left-radius": ELBOW_RADIUS,
						}),
					}),
					// The parent's rail goes on to the next sibling, from where the branch curves away.
					row.isLast
						? null
						: h.span.attrs({
								class: `${LINE} bottom-0 border-l`,
								style: styleText({
									left: railX(Num.decrement(level)),
									top: `calc(50% - ${ELBOW_RADIUS})`,
								}),
							}),
				]
			: []),
		!isLeaf && isExpanded && level < MAX_INDENT_DEPTH
			? h.span.attrs({
					class: `${LINE} bottom-0 border-l`,
					style: styleText({ left: railX(level), top: `calc(50% + ${CHEVRON_REACH_PX}px)` }),
				})
			: null,
	]
}

// The status column carries Ok; the tree only flags errors.
const leafMark = (statusCode: string): string =>
	statusCode === "Error"
		? `size-2 rounded-xs ${TONE_FILL.crit}`
		: "size-1.5 rounded-2xs bg-foreground-faint"

/** A parent's chevron, or a leaf's mark where its branch lands. */
const Toggle = <M>(h: Html.H<M>, span: SpanNodeData, isExpanded: boolean, events: WaterfallRowEvents<M>) =>
	HStack(h, { align: "center", justify: "center", className: "relative w-5 shrink-0" }).children(
		span.children.length > 0
			? IconButton(
					h,
					{
						label: isExpanded ? "Collapse span" : "Expand span",
						size: "icon-2xs",
						variant: "ghost-muted",
						className: "z-10 after:absolute after:size-6",
						hasTooltip: false,
					},
					[DisclosureChevron(h, { isOpen: isExpanded, className: "size-3.5" })],
				)
					.attr("aria-expanded", isExpanded ? "true" : "false")
					.on("click", events.clickedToggle(span.spanId))
			: h.span.attrs({
					class: leafMark(span.statusCode),
					title: span.statusCode === "" ? "Unset" : span.statusCode,
				}),
	)

/** A row's place in the call path: its lines and its toggle, one column per level. */
const Tree = <M>(h: Html.H<M>, row: TreeRow, isExpanded: boolean, events: WaterfallRowEvents<M>) => {
	const level = treeLevel(row)
	return [
		HStack(h, { align: "center", justify: "end", className: "relative shrink-0 self-stretch" })
			.attr(
				"style",
				styleText({
					width: `${Num.multiply(Num.increment(Num.ReducerMin.combine(level, MAX_INDENT_DEPTH)), COLUMN_PX)}px`,
				}),
			)
			.children(...TreeLines(h, row, isExpanded), Toggle(h, row.node, isExpanded, events)),
		...(level > MAX_INDENT_DEPTH
			? [
					Typography(h, { size: "3xs", tone: "muted", numeric: true, className: "shrink-0" })
						.attr("title", `Depth ${level}`)
						.children("L", String(level)),
				]
			: []),
	]
}

/** Fixed blocks, lit where the span covers them. */
const PixelBar = <M>(h: Html.H<M>, leftPercent: number, widthPercent: number, color: string) => {
	const spanEnd = Num.sum(leftPercent, widthPercent)
	return h.div.class(cn("flex items-center gap-0.5 w-48", "hidden @min-[560px]/row:flex")).children(
		Arr.map(Arr.range(0, Num.decrement(TOTAL_BLOCKS)), (i) => {
			const isActive =
				Num.multiply(Num.divideUnsafe(Num.increment(i), TOTAL_BLOCKS), 100) > leftPercent &&
				Num.multiply(Num.divideUnsafe(i, TOTAL_BLOCKS), 100) < spanEnd
			return h.div.attrs({
				class: `w-[5px] h-2.5 rounded-2xs shrink-0 ${isActive ? "" : "bg-muted"}`,
				style: isActive ? styleText({ "background-color": color }) : undefined,
			})
		}),
	)
}

/** A mark at the size of what it sits beside: 14px before a span's name, 12px in the service entry. */
const MarkIcon = <M>(h: Html.H<M>, mark: Mark, size: 12 | 14 = 14) =>
	HStack(h, { align: "stretch", as: "span", className: "shrink-0" })
		.attrs({ role: "img", "aria-label": mark.label, title: mark.label })
		.children(Icon(h, mark.icon, { size, className: mark.className }))

/** What the span called (Postgres, Kafka, an LLM), left of its name; nothing when unknown. */
const TechIcon = <M>(h: Html.H<M>, span: SpanNodeData) => {
	const tech = spanTech({ ...span.spanAttributes }, span.spanName)
	return tech === null ? [] : [MarkIcon(h, tech)]
}

// As on the timeline: a miss fades, a match is ringed, the one stepped to more strongly.
const SEARCH_CLASS = {
	none: "",
	dimmed: "opacity-40",
	matched: "ring-1 ring-inset ring-primary-a4",
	current: "ring-1 ring-inset ring-primary/60",
} as const satisfies Record<RowSearch, string>

const MissingRow = <M>(h: Html.H<M>, row: TreeRow, ctx: RowContext, events: WaterfallRowEvents<M>) => {
	const span = row.node
	return h.div
		.class(
			cn(
				"@container/row group flex h-7 items-stretch px-2 bg-surface-sunken",
				ctx.isSelected && "bg-primary-a1 shadow-accent-start",
				SEARCH_CLASS[ctx.search],
			),
		)
		.children(
			HStack(h, {
				gap: "2",
				align: "center",
				shrink: true,
				grow: true,
				className: "overflow-hidden",
			}).children(
				...Tree(h, row, ctx.isExpanded, events),
				Badge(h, {
					variant: "meta",
					size: "xs",
					mono: true,
					className: "shrink-0 px-1.5 border-dashed",
				}).children("missing"),
				TruncatedText(
					h,
					{
						text: `Missing span: ${span.spanId}`,
						className: "flex-1 font-mono text-xs italic text-muted-foreground",
					},
					["Missing span"],
				),
			),
			HStack(h, { gap: "2", align: "center", className: "shrink-0 ml-2" }).children(
				h.div.class("hidden w-48 @min-[560px]/row:block"),
				TruncatedId(h, {
					value: span.spanId,
					kind: "span",
					className: "w-16 text-right text-3xs text-foreground-subtle truncate",
				}),
				h.div.class("w-14"),
			),
		)
}

type HttpInfo = NonNullable<ReturnType<typeof getHttpInfo>>

/** The Cloudflare Worker mark, else the service's runtime or Effect. */
const serviceMark = (span: SpanNodeData): Mark | null => {
	// Workers report `cloud.platform` on the resource; Worker spans may carry it themselves.
	const isWorker =
		rowPlatform({ ...span.spanAttributes })?.id === "cloudflare" ||
		span.resourceAttributes["cloud.platform"] === "cloudflare.workers"
	if (isWorker)
		return { icon: "CloudflareIcon", label: "Cloudflare Worker", className: CLOUDFLARE_ACCENT_CLASS }
	return serviceRuntime({ ...span.resourceAttributes })
}

/** The service where the call path enters it, with what runs it; a child in its parent's service shows none. */
const ServiceEntry = <M>(h: Html.H<M>, row: TreeRow) => {
	const span = row.node
	if (row.parent !== null && row.parent.serviceName === span.serviceName) return []
	const mark = serviceMark(span)
	return [
		HStack(h, {
			gap: "1.5",
			align: "center",
			shrink: true,
			as: "span",
			className: "max-w-[30%] shrink text-3xs",
		}).children(
			mark === null ? null : MarkIcon(h, mark, 12),
			ServiceLabel(h, { serviceName: span.serviceName, dot: "sm" }, [
				// The kind yields first on narrow rows so the service name stays readable.
				h.span
					.class("hidden shrink-0 text-foreground-subtle @min-[720px]/row:inline")
					.children(getSpanKindLabel(span.spanKind)),
			]).attr("style", styleText({ color: getServiceInk(span.serviceName) })),
		),
	]
}

const EdgeLabel = <M>(h: Html.H<M>, span: SpanNodeData) => {
	const platform = rowPlatform({ ...span.spanAttributes })
	return platform === null || platform.edge === null
		? []
		: [
				h.span
					.attrs({
						class: "hidden @min-[600px]:inline-flex items-center gap-1 shrink-0 font-mono text-3xs text-muted-foreground",
						title: platform.location ?? undefined,
					})
					.children(Icon(h, "GlobeIcon", { size: 10, className: "shrink-0" }), platform.edge),
			]
}

// `Receiver.method(args)`: the receiver and args recede so the called method reads first.
const CALL_NAME = /^((?:[A-Za-z_$][\w$]*\.)+)([A-Za-z_$][\w$]*)(\(.*\))?$/

/** A label that reads `lead name`: the lead recedes so the name reads first. */
const LedName = <M>(h: Html.H<M>, title: string, lead: string, name: string) =>
	Typography(h, { size: "xs", mono: true, truncate: true, className: "min-w-0" })
		.attr("title", title)
		.children(
			Typography(h, { tone: "muted" }).children(lead),
			Typography(h, { tone: "foreground", weight: "semibold" }).children(name),
		)

/**
 * `click · ClickedSave → SaveOrder → SavedOrder`: what set the Command off, then what it sent
 * back. One that was superseded, stopped or failed recedes and says so in a chip.
 */
const CommandName = <M>(h: Html.H<M>, name: string, command: Extract<EffectUiSpan, { kind: "command" }>) => {
	const ending = commandEnding(command)
	// A mount's message is already `init`, so only other sources lead.
	const trigger =
		command.source === null || command.source === "Mount"
			? null
			: sourceMark(command.source, command.sourceName).text
	const title = Arr.join(
		Arr.filter(
			[trigger, command.message, name, ending === null ? command.result : null],
			(part): part is string => part !== null,
		),
		" → ",
	)
	return HStack(h, { gap: "1.5", shrink: true, as: "span" }).children(
		Typography(h, { size: "xs", mono: true, truncate: true, className: "min-w-0" })
			.attr("title", ending === null ? title : `${title} (${ending.label})`)
			.children(
				trigger === null ? null : Typography(h, { tone: "subtle" }).children(`${trigger} · `),
				command.message === null
					? null
					: Typography(h, { tone: "muted" }).children(`${command.message} → `),
				ending === null
					? Typography(h, { tone: "foreground", weight: "semibold" }).children(name)
					: Typography(h, { tone: "muted" }).children(name),
				ending !== null || command.result === null
					? null
					: Typography(h, { tone: "muted" }).children(` → ${command.result}`),
			),
		ending === null
			? null
			: Badge(h, {
					variant: ending.tone === "error" ? "crit" : "meta",
					size: "xs",
					className: "shrink-0",
				})
					.attr("title", ending.label)
					.children(ending.short),
	)
}

/** Effect UI spans by what they are: the message that issued a Command, a navigation's route. */
const EffectUiName = <M>(h: Html.H<M>, span: SpanNodeData) => {
	const ui = effectUiSpan(span.spanName, span.spanAttributes)
	if (ui === null) return null
	switch (ui.kind) {
		case "command":
			return CommandName(h, span.spanName, ui)
		case "navigation":
			return LedName(h, `${span.spanName} (${ui.path})`, `${ui.navigation} `, ui.route)
		case "phase":
			return LedName(
				h,
				span.spanName,
				`slow ${phaseLabel(ui.phase)} `,
				ui.component ?? (ui.message === null ? "" : ui.message),
			)
		case "query":
			return null
	}
}

const NameLabel = <M>(h: Html.H<M>, span: SpanNodeData, httpInfo: HttpInfo | null) => {
	const uiName = EffectUiName(h, span)
	if (uiName !== null) return uiName
	if (httpInfo === null) {
		const call = CALL_NAME.exec(span.spanName)
		if (call === null)
			return TruncatedText(h, { text: span.spanName, mono: true, className: "min-w-0 text-xs" })
		const [, receiver = "", method = "", args = ""] = call
		return Typography(h, { size: "xs", mono: true, truncate: true, className: "min-w-0" })
			.attr("title", span.spanName)
			.children(
				Typography(h, { tone: "muted" }).children(receiver),
				Typography(h, { tone: "foreground", weight: "semibold" }).children(method),
				args === "" ? null : Typography(h, { tone: "muted" }).children(args),
			)
	}
	const route = httpInfo.route === null || httpInfo.route === "" ? span.spanName : httpInfo.route
	return HStack(h, {
		gap: "1.5",
		align: "center",
		shrink: true,
		as: "span",
		className: typographyClass({ mono: true, size: "xs" }),
	})
		.attr("title", route)
		.children(
			HttpMethodBadge(h, { method: httpInfo.method, className: "hidden @min-[500px]:inline-flex" }),
			Typography(h, { truncate: true }).children(route),
		)
}

type CodeLocation = Readonly<{ file: string; path: string; line: string }>

/** `code.file.path` / `code.line.number`, or their pre-1.30 `code.filepath` / `code.lineno`. */
const codeLocation = (span: SpanNodeData): CodeLocation | null => {
	const attrs = span.spanAttributes
	const path = attrs["code.file.path"] ?? attrs["code.filepath"] ?? ""
	if (path === "") return null
	return {
		file: Str.slice(
			Option.match(Str.lastIndexOf("/")(path), {
				onNone: () => 0,
				onSome: (slash) => Num.increment(slash),
			}),
		)(path),
		path,
		line: attrs["code.line.number"] ?? attrs["code.lineno"] ?? "",
	}
}

/** `file.ts:120`, or just `:120` under a parent in the same file. */
const LocationLabel = <M>(h: Html.H<M>, row: TreeRow) => {
	const location = codeLocation(row.node)
	if (location === null) return []
	const parentPath = row.parent === null ? null : codeLocation(row.parent)?.path
	const isSameFile = parentPath === location.path && location.line !== ""
	return [
		h.span
			.attrs({
				class: "ml-auto hidden shrink-0 pl-2 font-mono text-3xs @min-[640px]/row:inline",
				title: location.line === "" ? location.path : `${location.path}:${location.line}`,
			})
			.children(
				isSameFile ? null : Typography(h, { tone: "soft" }).children(location.file),
				location.line === "" ? null : Typography(h, { tone: "muted" }).children(":", location.line),
			),
	]
}

const STATUS_CELL = "w-14 justify-center"

/** The status cell: cache result, else the HTTP code, else the span status; soft badges as in the traces list. */
const StatusCell = <M>(h: Html.H<M>, span: SpanNodeData, httpInfo: HttpInfo | null) => {
	const cacheInfo = getCacheInfo({ ...span.spanAttributes })
	if (cacheInfo?.result === "hit" || cacheInfo?.result === "miss") {
		return Badge(h, {
			variant: "outline",
			className: cn(STATUS_CELL, cacheResultStyles[cacheInfo.result]),
		}).children(cacheInfo.result === "hit" ? "HIT" : "MISS")
	}
	const code = httpInfo?.statusCode ?? null
	if (code !== null && code !== 0) {
		return TraceStatusBadge(h, {
			hasError: span.statusCode === "Error",
			httpStatusCode: code,
			className: STATUS_CELL,
		})
	}
	return Badge(h, {
		variant: "secondary",
		className: cn(STATUS_CELL, TONE_SOFT[severityTone(span.statusCode)]),
	}).children(span.statusCode === "" ? "Unset" : span.statusCode)
}

const RightSection = <M>(h: Html.H<M>, span: SpanNodeData, ctx: RowContext, httpInfo: HttpInfo | null) => {
	const traceStartMs =
		Option.getOrUndefined(DateTime.make(ctx.traceStartTime))?.epochMilliseconds ?? Number.NaN
	const leftPercent =
		ctx.totalDurationMs > 0
			? Num.multiply(
					Num.divideUnsafe(Num.subtract(spanStartMs(span), traceStartMs), ctx.totalDurationMs),
					100,
				)
			: 0
	const widthPercent =
		ctx.totalDurationMs > 0
			? Num.multiply(Num.divideUnsafe(span.durationMs, ctx.totalDurationMs), 100)
			: 0
	const httpTone = httpStatusTone(httpInfo?.statusCode)
	// Errors and HTTP warnings keep their tone; everything else takes the service colour, as on the Timeline tab.
	const barColor =
		httpTone === "crit" || span.statusCode === "Error"
			? TONE_COLOR.crit
			: httpTone === "warn"
				? TONE_COLOR.warn
				: getServiceColor(span.serviceName)
	const platform = rowPlatform({ ...span.spanAttributes })
	const outcome = Option.fromNullishOr(platform?.outcome).pipe(Option.filter((o) => o.bad))
	// The outcome leads, so the bar, duration and status stay in their columns on every row.
	return HStack(h, { gap: "2", align: "center", className: "relative shrink-0 ml-2" }).children(
		Option.match(outcome, {
			onNone: () => null,
			onSome: (bad) =>
				Badge(h, {
					variant: "outline",
					size: "xs",
					className: cn("justify-center px-1.5 shrink-0", BAD_OUTCOME_STYLE),
				})
					.attr("title", `${platform?.label ?? ""} outcome`)
					.children(bad.value),
		}),
		PixelBar(h, leftPercent, Num.ReducerMax.combine(widthPercent, 1), barColor),
		Typography(h, {
			size: "xs",
			tone: "muted",
			numeric: true,
			align: "right",
			className: "w-16",
		}).children(formatDuration(span.durationMs)),
		StatusCell(h, span, httpInfo),
	)
}

/** One waterfall row: tree guides, toggle, what the span called, its name, service and bar. */
export const WaterfallRow = <M>(
	h: Html.H<M>,
	row: TreeRow,
	ctx: RowContext,
	events: WaterfallRowEvents<M>,
) => {
	const span = row.node
	if (span.isMissing === true) return MissingRow(h, row, ctx, events)
	const httpInfo = getHttpInfo({
		spanName: span.spanName,
		spanAttributes: { ...span.spanAttributes },
		spanKind: span.spanKind,
	})
	const hasChildren = span.children.length > 0
	// The stretched button is for keyboards; the columns sit above it so their tooltips show, and
	// a click on them reaches the row.
	return SelectableRow(h, {
		isSelected: false,
		className: cn(
			"@container/row group relative flex h-7 items-stretch hover:bg-surface-sunken active:bg-surface-sunken px-2",
			span.statusCode === "Error" && "bg-severity-error-a1",
			ctx.isSelected && "bg-primary-a1 shadow-accent-start",
			SEARCH_CLASS[ctx.search],
		),
	})
		.on("click", events.clickedRow(span.spanId))
		.children(
			Pressable(h, { label: span.spanName, stretched: true, isSelected: ctx.isSelected }).on(
				"click",
				events.clickedRow(span.spanId),
			),
			HStack(h, {
				gap: "2",
				align: "center",
				shrink: true,
				grow: true,
				className: "@container relative overflow-hidden",
			}).children(
				...Tree(h, row, ctx.isExpanded, events),
				...TechIcon(h, span),
				NameLabel(h, span, httpInfo),
				...ServiceEntry(h, row),
				...EdgeLabel(h, span),
				hasChildren && !ctx.isExpanded
					? Typography(h, { size: "3xs", tone: "muted", className: "shrink-0" }).children(
							"+",
							String(countDescendants(span)),
						)
					: null,
				...LocationLabel(h, row),
			),
			RightSection(h, span, ctx, httpInfo),
		)
}
