// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The transcript's row frame: nesting lanes, the speaker slot, the body column, clocks and asides. */
import { HStack } from "@maple/views/kit/Stack"
import * as Num from "effect/Number"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Separator } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import type { SessionMessage as Msg } from "./messages"

type H = Html.H<Msg>

const AVATAR_SLOT = "w-6 shrink-0"
export const BODY = "min-w-0 max-w-[900px] grow pl-3"
export const SPEAKER = "shrink-0 font-semibold text-ui text-foreground"
export const CLOCK = typographyClass({ size: "2xs", tone: "muted", mono: true, className: "shrink-0" })
export const ON_HOVER =
	"opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100"
export const LABEL = typographyClass({ size: "xs", weight: "medium", className: "shrink-0" })
export const META = { truncate: true, mono: true, size: "2xs", tone: "muted" } as const
const MAX_INDENT_DEPTH = 6
export const COLUMN = "mx-auto w-full max-w-[1052px]"

/** `14:21:58` in the reader's timezone. */
export const clockOf = (epochMs: number, timeZone: string): string =>
	formatClockInTimezone(epochMs, { timeZone })

/** A block's clock, with the timezone card on hover. */
export const Clock = (h: H, epochMs: number, timeZone: string, nowMs: number) =>
	Timestamp(h, { value: epochMs, timeZone, nowMs, label: clockOf(epochMs, timeZone), className: CLOCK })

/** The nesting hairlines, one lane each. */
export const IndentLanes = (h: H, depth: number) =>
	Array.from(
		{ length: Num.ReducerMin.combine(Num.ReducerMax.combine(depth, 0), MAX_INDENT_DEPTH) },
		(_, index) =>
			HStack(h, {
				as: "span",
				justify: "center",
				align: "stretch",
				className: cn(AVATAR_SLOT, "self-stretch"),
			})
				.key(String(index))
				.attrs({ "aria-hidden": "true" })
				.children(Separator(h, "vertical", undefined)),
	)

export const Avatar = (h: H, name: IconName, className: string) =>
	HStack(h, { as: "span", justify: "center", className: cn("size-6 rounded-full", className) })
		.attrs({ "aria-hidden": "true" })
		.children(Icon(h, name, { size: 12 }))

export type RowOptions = Readonly<{
	depth: number
	avatar?: View.Content<Msg> | undefined
	isHang?: boolean | undefined
	isFlush?: boolean | undefined
	className?: string | undefined
}>

/** Indent lanes, the speaker slot (unless `flush`), and the body. */
export const Row = (h: H, options: RowOptions, children: View.Children<Msg, never>) => {
	const isHang = options.isHang ?? false
	const isFlush = options.isFlush ?? false
	return HStack(h, { align: "stretch", className: cn("group/row px-2", options.className) }).children(
		...IndentLanes(h, isHang ? Num.decrement(options.depth) : options.depth),
		!isFlush &&
			HStack(h, {
				as: "span",
				justify: "center",
				align: "stretch",
				className: cn(AVATAR_SLOT, isHang && "self-stretch"),
			}).children(options.avatar === undefined ? [] : [options.avatar]),
		h.div.class(isFlush ? "min-w-0 max-w-[924px] grow" : BODY).children(children),
	)
}

/** A dashed aside with a question mark. */
export const InlineNote = (h: H, children: View.Children<Msg, never>, className?: string) =>
	HStack(h, {
		align: "start",
		gap: "2.5",
		className: cn("rounded-md border border-input border-dashed bg-surface-faint px-3 py-2", className),
	}).children(
		Icon(h, "CircleQuestionIcon", {
			size: 14,
			className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
		}),
		Typography(h, {
			size: "xs",
			tone: "muted",
			as: "p",
			className: "min-w-0 leading-relaxed",
		}).children(children),
	)
