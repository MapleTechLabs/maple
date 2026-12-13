// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sessions table's cells (Effect UI): the session, services, model, work, tokens, cost and errors. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatCost, sessionLinkWindow, sessionRowIdParts } from "@maple/agent-sessions"
import { countLabel, EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import { vendorColor, vendorIcon, vendorLabel } from "@maple/views/lib/ai-vendor"
import { Icon } from "@maple/views/kit/Icon"
import { MiddleTruncate } from "@maple/views/kit/MiddleTruncate"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { ServicePills } from "@maple/views/kit/TraceBadges"
import { Typography } from "@maple/views/kit/Typography"
import { Measure, NIL_VALUE } from "@maple/views/kit/Values"
import { RowLink } from "@maple/views/kit/Table"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { type DetectedModel, modelTitle } from "../model/kit/detected-models"
import { sessionHeading } from "../model/kit/session-name"
import { TOKEN_BUCKETS } from "../model/kit/token-buckets"
import type { DisplayRow } from "./derive"
import { AppRoute, hrefOf } from "../../../route"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ErrorChip, ModelLabel, MoreChip } from "../Marks"

/** A lifted tooltip trigger's attributes: a plain click on it reaches the row, which opens the session. */
export const trigger = (text: string, id?: string) => ({
	"data-base-ui-tooltip-trigger": "",
	"data-slot": "tooltip-trigger",
	id,
	...tooltipTrigger(text),
})

export type RowContext = Readonly<{
	nowMs: number
	timeZone: string
	detect: (model: string) => DetectedModel
}>

export const sessionHref = (row: DisplayRow): string =>
	hrefOf(AppRoute.AgentSession({ sessionId: row.sessionId, search: sessionLinkWindow(row) }))

const hint = <M>(h: Html.H<M>, className: string, text: string) =>
	h.span.attrs({ class: className, ...trigger(text) })

const StartedAt = <M>(h: Html.H<M>, row: DisplayRow, context: RowContext, className: string) =>
	RelativeTime(h, { value: row.startTime, nowMs: context.nowMs, timeZone: context.timeZone, className })

/** The Model column's content, folded into the session cell below the column's breakpoint. */
const InlineModel = <M>(h: Html.H<M>, row: DisplayRow, context: RowContext) => {
	const [firstModel] = row.models
	return firstModel === undefined
		? null
		: // Shrink 1, not less: once the id is down to its tail the model shrinks alone.
			h.span
				.class(
					"ml-auto min-w-0 max-w-[55%] shrink self-center text-muted-foreground @min-[1110px]/page:hidden",
				)
				.children(
					ModelLabel(h, {
						detected: context.detect(firstModel),
						moreCount: Num.decrement(row.models.length),
						size: 12,
					}),
				)
}

/** The agent it ran beside the framework's mark, over the id it is cited by and, while the Model
 *  column is hidden, the model it ran on. */
const SessionCell = <M>(h: Html.H<M>, row: DisplayRow, context: RowContext) => {
	const vendor = vendorLabel(row.vendorId)
	const id = sessionRowIdParts(row.sessionId)
	const href = sessionHref(row)
	return h.div.class("min-w-0").children(
		RowLink(h, { href }).attrs({ "aria-hidden": "true", tabindex: "-1" }),
		HStack(h, { gap: "2", shrink: true }).children(
			h.span
				.attrs({
					"aria-label": vendor,
					class: hstackClass({ className: "shrink-0" }),
					...trigger(vendor),
					role: "img",
				})
				.children(
					Icon(h, vendorIcon(row.vendorId), {
						size: 16,
						style: { color: vendorColor(row.vendorId) },
					}).attr("aria-hidden", "true"),
				),
			TextLink(h, {
				href,
				tone: "inherit",
				weight: "medium",
				size: "sm",
				className: "block min-w-0 truncate focus-visible:underline",
			})
				.attrs(
					trigger(
						row.agentNames.length > 0
							? `Agents: ${Arr.join(row.agentNames, ", ")}`
							: "No agent name was reported",
					),
				)
				.children(sessionHeading(row.firstAgentName, row.vendorId)),
			StartedAt(
				h,
				row,
				context,
				"ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground @min-[400px]/page:hidden",
			),
		),
		HStack(h, { gap: "1.5", align: "baseline", shrink: true, className: "mt-0.5 text-xs" })
			.attrs(
				trigger(
					`${id.kind === "trace" ? "No session key was reported, so this session is this one trace" : "The session ID the framework reported"}\n${id.id}`,
				),
			)
			.children(
				// "Session" hides while the model shares the line; "Trace" stays, a bare hex id would read as a key.
				h.span
					.class(
						cn(
							"shrink-0 text-foreground-faint",
							row.models.length > 0 && id.kind === "session" && "@max-[1110px]/page:hidden",
						),
					)
					.children(id.kind === "trace" ? "Trace" : "Session"),
				MiddleTruncate(h, {
					text: id.short,
					tail: 6,
					mono: true,
					// Gives way first, down to its tail, before the model name shrinks.
					className: "shrink-[100] text-foreground-subtle",
				}),
				InlineModel(h, row, context),
			),
	)
}

const ModelCell = <M>(h: Html.H<M>, row: DisplayRow, context: RowContext) => {
	const [firstModel] = row.models
	return firstModel === undefined
		? null
		: hint(
				h,
				"block min-w-0 text-xs text-muted-foreground",
				// The raw ids gateways report, so two models that truncate alike are told apart.
				Arr.join(
					Arr.map(row.models, (model) => modelTitle(context.detect(model))),
					"\n",
				),
			).children(
				ModelLabel(h, {
					detected: context.detect(firstModel),
					moreCount: Num.decrement(row.models.length),
					title: null,
				}),
			)
}

/** A count with the kind's glyph, in its hue. */
const WorkCount = <M>(h: Html.H<M>, iconName: IconName, tone: string, count: number, noun: string) =>
	hint(
		h,
		cn("inline-flex items-center gap-1 text-xs tabular-nums", count > 0 ? tone : NIL_VALUE),
		countLabel(count, noun),
	).children(
		Icon(h, iconName, { size: 12, className: "shrink-0" }).attr("aria-hidden", "true"),
		formatNumber(count),
	)

/** The buckets on the sent side of the model call; the rest are what it generated. */
const INPUT_BUCKETS: ReadonlySet<string> = new Set(["input", "cacheRead", "cacheWrite"])

/** Under an "Input"/"Output" heading, the same-named bucket needs its own word. */
const subLabel = (bucket: (typeof TOKEN_BUCKETS)[number]): string =>
	bucket.key === "input" ? "Fresh" : bucket.key === "output" ? "Response" : bucket.label

const rowBuckets = (row: DisplayRow): Readonly<Record<(typeof TOKEN_BUCKETS)[number]["key"], number>> => ({
	input: row.inputTokens,
	cacheRead: row.cacheReadTokens,
	cacheWrite: row.cacheWriteTokens,
	output: row.outputTokens,
	reasoning: row.reasoningTokens,
})

/** The total, then each side carved back into the detail page's buckets. */
const tokenTooltip = (row: DisplayRow, total: number): string => {
	const buckets = rowBuckets(row)
	const drawn = Arr.filter(TOKEN_BUCKETS, (bucket) => buckets[bucket.key] > 0)
	const sideLines = (title: string, isInput: boolean): ReadonlyArray<string> => {
		const parts = Arr.filter(drawn, (bucket) => INPUT_BUCKETS.has(bucket.key) === isInput)
		const count = Arr.reduce(parts, 0, (sum, bucket) => Num.sum(sum, buckets[bucket.key]))
		return [
			`${title}: ${count.toLocaleString("en-US")}`,
			...Arr.map(
				parts,
				(bucket) => `${subLabel(bucket)}: ${buckets[bucket.key].toLocaleString("en-US")}`,
			),
		]
	}
	return Arr.join(
		[countLabel(total, "token"), ...sideLines("Input", true), ...sideLines("Output", false)],
		"\n",
	)
}

const sum = (values: ReadonlyArray<number>) => Arr.reduce(values, 0, (total, value) => Num.sum(total, value))

/** In then out on one line, each in its side's colour; the exact counts ride on the tooltip. */
const TokenBar = <M>(h: Html.H<M>, row: DisplayRow) => {
	const inputs = Arr.filter(
		[row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens],
		(value) => value > 0,
	)
	const outputs = Arr.filter([row.outputTokens, row.reasoningTokens], (value) => value > 0)
	const total = sum([...inputs, ...outputs])
	if (total === 0) return null
	const side = (count: number, tone: string) =>
		h.span.class(count > 0 ? tone : NIL_VALUE).children(count > 0 ? formatNumber(count) : EMPTY_VALUE)
	return HStack(h, {
		gap: "1",
		align: "baseline",
		inline: true,
		as: "span",
		className: "whitespace-nowrap text-xs tabular-nums",
	})
		.attrs(trigger(tokenTooltip(row, total)))
		.children(
			side(sum(inputs), "text-chart-tok-input"),
			Typography(h, { tone: "muted" }).children("→"),
			side(sum(outputs), "text-chart-tok-reasoning"),
		)
}

/** Tool failures apart from turn failures; an unclassified failure only when it is all there is. */
const ErrorChips = <M>(h: Html.H<M>, row: DisplayRow) => {
	// A measured zero reads "0"; the dash is kept for a value that does not apply.
	if (row.errorSpanCount === 0)
		return h.span.class(cn(typographyClass({ size: "xs", numeric: true }), NIL_VALUE)).children("0")
	const classified = Num.sum(row.toolErrorCount, row.turnErrorCount)
	const other = Num.subtract(row.errorSpanCount, classified)
	return VStack(h, { gap: "1", align: "start" }).children(
		row.turnErrorCount > 0 &&
			ErrorChip(h, {
				iconName: "FaceRobotIcon",
				count: row.turnErrorCount,
				noun: "turn",
				tone: "crit",
				trigger: trigger(
					`${countLabel(row.turnErrorCount, "failed turn")}: a model call or agent turn errored`,
				),
			}),
		row.toolErrorCount > 0 &&
			ErrorChip(h, {
				iconName: "GearIcon",
				count: row.toolErrorCount,
				noun: "tool",
				tone: "warn",
				trigger: trigger(
					`${countLabel(row.toolErrorCount, "failed tool call")}: the agent may have recovered`,
				),
			}),
		classified === 0 &&
			other > 0 &&
			ErrorChip(h, {
				count: other,
				noun: "span",
				tone: "crit",
				trigger: trigger(`${countLabel(other, "errored span")} outside the agent's turns and tools`),
			}),
	)
}

/** The first service and a "+N" for the rest, like the Model column, so rows keep one height. */
const ServicesCell = <M>(h: Html.H<M>, services: ReadonlyArray<string>) => {
	const first = ServicePills(h, services.slice(0, 1), services)
	return first === null
		? null
		: HStack(h, {
				gap: "1.5",
				shrink: true,
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				first,
				services.length > 1 &&
					MoreChip(h, { count: Num.decrement(services.length), names: services.slice(1) }),
			)
}

/** The row's cells in column order; `null` is a cell with nothing to report. */
export const cellsOf = <M>(
	h: Html.H<M>,
	row: DisplayRow,
	context: RowContext,
): ReadonlyArray<View.Content<M> | null> => [
	SessionCell(h, row, context),
	ServicesCell(h, row.serviceNames),
	ModelCell(h, row, context),
	// Traces and spans describe ingestion, so they live in the tooltip.
	hint(
		h,
		typographyClass({ size: "xs", numeric: true }),
		`Across ${countLabel(row.traceCount, "trace")} · ${countLabel(row.spanCount, "span")}`,
	).children(Measure(h, formatSessionDuration(row.durationMs))),
	WorkCount(h, "PixelSparkleIcon", "text-chart-ai-inference", row.llmCalls, "LLM call"),
	WorkCount(h, "GearIcon", "text-chart-ai-tool", row.toolCalls, "tool call"),
	TokenBar(h, row),
	row.cost > 0
		? hint(
				h,
				typographyClass({ size: "xs", numeric: true }),
				"As priced by the instrumentation",
			).children(formatCost(row.cost))
		: null,
	ErrorChips(h, row),
	StartedAt(h, row, context, "block truncate text-xs text-muted-foreground"),
]
