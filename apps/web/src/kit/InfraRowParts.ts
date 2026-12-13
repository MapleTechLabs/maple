// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An infra row's parts (Effect UI), as `page/infra/kit/status`, `meta-line`, `meter-rows` and
 * `page/kit/platform-label`: the status dot and badge, the platform marks, the mono meta line and
 * the CPU, memory and disk meters.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass, vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import { deriveHostStatus, type HostStatus, severityLevel } from "../pages/infra/kit/format"
import { type PlatformKind, platformMark } from "./platform-label"
import { BAR_FILL, BAR_VALUE_TONE, STATUS_DOT, STATUS_RING, statusLabel } from "./severity-tokens"

export const SeverityDot = <M>(
	h: Html.H<M>,
	options: Readonly<{
		status: HostStatus
		size?: "sm" | "md" | undefined
		label?: string | undefined
		className?: string | undefined
	}>,
) => {
	const isSmall = (options.size ?? "sm") === "sm"
	return h.span
		.class(
			cn(
				"relative inline-flex items-center justify-center rounded-full ring-1 ring-inset",
				isSmall ? "size-2.5" : "size-3",
				STATUS_RING[options.status],
				options.className,
			),
		)
		.children(
			h.span.class(
				cn("relative rounded-full", isSmall ? "size-1.5" : "size-2", STATUS_DOT[options.status]),
			),
			options.label !== undefined &&
				options.label !== "" &&
				h.span.class("sr-only").children(options.label),
		)
}

const STATUS_TEXT = {
	active: TONE_TEXT.ok,
	idle: "text-muted-foreground",
	ended: "text-muted-foreground",
} satisfies Readonly<Record<HostStatus, string>>

/** `quiet` draws nothing while active. `referenceMs` replaces `Date.now()`. */
export const HostStatusBadge = <M>(
	h: Html.H<M>,
	options: Readonly<{
		lastSeen: string
		referenceMs: number | string
		quiet?: boolean | undefined
		className?: string | undefined
	}>,
) => {
	const status = deriveHostStatus(options.lastSeen, options.referenceMs)
	if (options.quiet === true && status === "active") return null
	return h.span
		.class(
			cn(
				"inline-flex items-center gap-1.5 text-2xs font-medium",
				STATUS_TEXT[status],
				options.className,
			),
		)
		.children(SeverityDot(h, { status }), statusLabel(status))
}

/** An operating system, CPU architecture or cloud as its mark beside its name. */
export const PlatformLabel = <M>(h: Html.H<M>, kind: PlatformKind, value: string) => {
	const known = platformMark(kind, value)
	return h.span.class(hstackClass({ gap: "1", inline: true })).children(
		known.icon !== undefined &&
			(known.color === undefined
				? Icon(h, known.icon, { size: 12, className: "shrink-0 text-foreground-soft" })
				: Icon(h, known.icon, {
						size: 12,
						className: "shrink-0",
						style: { color: known.color },
					})),
		known.label,
	)
}

/** An item: plain text (capped and titled) or a node. Absent items are dropped. */
export type MetaItem<M> = View.Content<M> | string | null | undefined | false

/** A mono line of facts under a row's name, dot-separated, ending in an ellipsis when it overflows. */
export const MetaLine = <M>(
	h: Html.H<M>,
	items: ReadonlyArray<MetaItem<M>>,
	options: Readonly<{ title?: string | undefined; className?: string | undefined }> = {},
) => {
	const present = Arr.filter(
		items,
		(item): item is View.Content<M> | string =>
			item !== null && item !== undefined && item !== false && item !== "",
	)
	if (present.length === 0) return null
	const texts = Arr.filter(present, (item): item is string => typeof item === "string")
	const title = options.title ?? (texts.length === present.length ? Arr.join(texts, " · ") : undefined)
	return h.div
		.attrs({
			class: cn(
				"mt-1 flex min-w-0 items-center gap-x-2 truncate font-mono text-xs text-foreground-subtle",
				options.className,
			),
			title,
		})
		.children(
			Arr.map(present, (item, index) =>
				// The last item shrinks so an overflowing line ends in an ellipsis, not a clipped word.
				h.span
					.class(
						cn(
							"flex items-center gap-x-2",
							index === Num.decrement(present.length) ? "min-w-0" : "shrink-0",
						),
					)
					.children(
						index > 0 && Typography(h, { tone: "faint" }).children("·"),
						typeof item === "string"
							? h.span.class("max-w-[28ch] truncate").children(item)
							: item,
					),
			),
		)
}

export type MeterRow = Readonly<{
	label: string
	fraction: number
	/**
	 * The absolute figure beside the percent ("12.9 GB / 35.4 GB"), for a reader who should not have to
	 * multiply; left out where none was collected.
	 */
	detail?: string | undefined
}>

const hasDetail = (row: MeterRow) => row.detail !== undefined && row.detail !== ""

/**
 * `figureSlot`: every row gets the same figure lane, empty where a row has none, so the bars keep one
 * length and the percents one column.
 */
const MeterLine = <M>(h: Html.H<M>, row: MeterRow, hideLabel: boolean, figureSlot: boolean) => {
	const finite = Number.isFinite(row.fraction)
	const clamped = finite ? Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, row.fraction)) : 0
	const level = severityLevel(clamped)
	const detail = hasDetail(row) ? row.detail : undefined
	return HStack(h, { gap: "2", align: "center", className: "leading-none" })
		.key(row.label)
		.children(
			!hideLabel &&
				h.span
					.class(cn("w-8", "shrink-0 font-mono text-3xs tracking-caption text-foreground-subtle"))
					.children(row.label),
			Meter(h, {
				value: clamped,
				corners: "hairline",
				className: "h-[3px] flex-1",
				fillClassName: BAR_FILL[level],
			}),
			h.span
				.class(cn("w-9", "shrink-0 text-right text-2xs tabular-nums", BAR_VALUE_TONE[level]))
				.children(finite ? formatPercent(row.fraction) : EMPTY_VALUE),
			figureSlot &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					numeric: true,
					truncate: true,
					align: "right",
					className: "w-28 shrink-0",
				})
					.attrs({ "data-slot": "meter-figure", title: detail })
					.children(detail),
		)
}

/** CPU, memory and disk as labelled hairline meters, toned by how busy each is, each with its figure. */
export const MeterRows = <M>(
	h: Html.H<M>,
	meters: ReadonlyArray<MeterRow>,
	options: Readonly<{
		hideLabels?: boolean | undefined
		className?: string | undefined
		/**
		 * Keep the figure lane even when no row has a figure: a list whose other entries carry figures (a
		 * host table, a node grid) then draws every entry's bars on one length.
		 */
		figureLane?: boolean | undefined
	}> = {},
) => {
	const figureSlot = options.figureLane === true || Arr.some(meters, hasDetail)
	return h.div
		.class(cn(vstackClass({ gap: "1" }), options.className))
		.children(Arr.map(meters, (row) => MeterLine(h, row, options.hideLabels === true, figureSlot)))
}

/** One unlabelled meter with its figure as a caption under it ("1.9 / 2 cores"); no caption without one. */
export const CaptionedMeter = <M>(h: Html.H<M>, fraction: number, caption: string | undefined) =>
	h.div.class("space-y-1").children(
		MeterRows(h, [{ label: "usage", fraction }], { hideLabels: true }),
		caption !== undefined &&
			caption !== "" &&
			Typography(h, {
				size: "2xs",
				tone: "muted",
				numeric: true,
				truncate: true,
				as: "div",
			}).children(caption),
	)
