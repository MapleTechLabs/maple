/** Small pieces both pages draw: the shell, the window toggle, stats, the reach bar and sparkline. */
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Option } from "effect"
import { WINDOWS, type WindowDays } from "../model"
import type { Child, H } from "./document"
import { windowLabel } from "./format"

/** The page frame: a thin product line, then the page's own content. */
export const Shell = (h: H, children: ReadonlyArray<Child>) =>
	h.div.class("mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 pt-4 pb-10 sm:px-6").children(
		h.div.class("flex items-center gap-2 text-xs text-muted-foreground").children(
			h.a
				.attrs({
					href: "/",
					class: "font-semibold text-foreground hover:text-foreground-soft",
				})
				.children("Maple"),
			h.span.class("text-foreground-faint").children("/"),
			h.span.children("Internal"),
		),
		...children,
	)

export const Title = (h: H, text: string) =>
	h.h1.class("font-display text-2xl font-semibold leading-8 tracking-tight").children(text)

/** 7d / 30d / 90d as links: each keeps the page, only the window changes. */
export const WindowToggle = (h: H, options: Readonly<{ path: string; current: WindowDays }>) =>
	h.nav
		.attrs({
			"aria-label": "Window",
			class: "inline-flex shrink-0 items-center rounded-lg border border-border bg-background p-0.5",
		})
		.children(
			Arr.map(WINDOWS, (window) => {
				const isCurrent = window === options.current
				return h.a
					.attrs({
						href: `${options.path}?window=${window}`,
						"aria-current": isCurrent ? "page" : undefined,
						class: cn(
							"inline-flex h-7 items-center rounded-md px-2.5 text-ui font-medium tabular-nums",
							isCurrent
								? "bg-muted text-foreground"
								: "text-muted-foreground hover:text-foreground active:text-foreground",
						),
					})
					.children(windowLabel(window))
			}),
		)

/** One figure in the compact stat row: value over a muted label. */
export const Stat = (
	h: H,
	options: Readonly<{ value: string; label: string; detail?: string | undefined }>,
) =>
	h.div
		.class("flex min-w-32 flex-col gap-1 px-4 py-3")
		.children(
			Typography(h, { size: "xs", tone: "muted" }).children(options.label),
			h.div
				.class("flex items-baseline gap-2")
				.children(
					h.span.class("text-lg font-semibold leading-6 tabular-nums").children(options.value),
					options.detail !== undefined &&
						Typography(h, { size: "xs", tone: "subtle" })
							.class("tabular-nums")
							.children(options.detail),
				),
		)

export const StatRow = (h: H, stats: ReadonlyArray<Child>) =>
	h.div
		.class(
			"flex flex-wrap rounded-md border border-border bg-card [&>*]:border-border-subtle [&>*:not(:last-child)]:border-r",
		)
		.children(stats)

/** A quiet one-line notice above the content; `warning` tones the dot and keeps the text plain. */
export const Notice = (
	h: H,
	options: Readonly<{ tone: "warning" | "muted"; children: ReadonlyArray<Child> }>,
) =>
	h.div
		.attrs({
			role: options.tone === "warning" ? "status" : undefined,
			class: cn(
				"flex items-start gap-2 rounded-md border px-3 py-2 text-xs",
				options.tone === "warning"
					? "border-severity-warn-a4 bg-severity-warn-a2 text-foreground"
					: "border-border-subtle text-muted-foreground",
			),
		})
		.children(
			h.span.attrs({
				"aria-hidden": "true",
				class: cn(
					"mt-1 size-1.5 shrink-0 rounded-full",
					options.tone === "warning" ? "bg-severity-warn" : "bg-foreground-faint",
				),
			}),
			h.div.class("min-w-0 break-words").children(options.children),
		)

const ratioOf = (part: number, whole: number): number =>
	Num.clamp(
		Option.getOrElse(Num.divide(part, whole), () => 0),
		{ minimum: 0, maximum: 1 },
	)

/** Reach as a share of active orgs: a hairline-thin bar and its percent. */
export const ReachBar = (h: H, options: Readonly<{ orgs: number; activeOrgs: number }>) => {
	const ratio = ratioOf(options.orgs, options.activeOrgs)
	const percent = Num.round(Num.multiply(ratio, 100), 0)
	return h.div.class("flex w-28 items-center gap-2").children(
		h.div
			.attrs({ class: "h-1.5 flex-1 overflow-hidden rounded-full bg-muted", "aria-hidden": "true" })
			.children(
				h.div.attrs({
					class: "h-full rounded-full bg-muted-foreground",
					style: `width: ${Num.round(Num.multiply(ratio, 100), 1)}%`,
				}),
			),
		h.span.class("w-8 text-right text-xs tabular-nums text-muted-foreground").children(`${percent}%`),
	)
}

const SPARK_WIDTH = 96
const SPARK_HEIGHT = 24
const SPARK_PAD = 2

/** Orgs per week as a static line; the last week gets a dot. */
export const Sparkline = (h: H, weekly: ReadonlyArray<number>, label: string) => {
	const count = weekly.length
	const max = Num.ReducerMax.combineAll(Arr.prepend(weekly, 0))
	const step = count > 1 ? Num.divideUnsafe(SPARK_WIDTH, Num.decrement(count)) : 0
	const span = Num.subtract(SPARK_HEIGHT, Num.multiply(SPARK_PAD, 2))
	const yOf = (value: number) =>
		Num.round(
			Num.subtract(Num.subtract(SPARK_HEIGHT, SPARK_PAD), Num.multiply(ratioOf(value, max), span)),
			2,
		)
	const points = Arr.map(weekly, (value, index) => ({
		x: Num.round(Num.multiply(index, step), 2),
		y: yOf(value),
	}))
	const last = Arr.last(points)
	return h.svg
		.attrs({
			viewBox: `-2 0 ${Num.sum(SPARK_WIDTH, 4)} ${SPARK_HEIGHT}`,
			width: String(Num.sum(SPARK_WIDTH, 4)),
			height: String(SPARK_HEIGHT),
			role: "img",
			"aria-label": label,
			class: "block text-muted-foreground",
		})
		.children(
			h.polyline.attrs({
				points: Arr.join(
					Arr.map(points, (point) => `${point.x},${point.y}`),
					" ",
				),
				fill: "none",
				stroke: "currentColor",
				"stroke-width": "1.25",
				"stroke-linejoin": "round",
				"stroke-linecap": "round",
			}),
			Option.match(last, {
				onNone: () => null,
				onSome: (point) =>
					h.circle.attrs({
						cx: String(point.x),
						cy: String(point.y),
						r: "1.75",
						fill: "currentColor",
					}),
			}),
		)
}

/** A missing value in a figure column. */
export const Dash = (h: H) =>
	h.span
		.class("text-foreground-faint")
		.children(h.span.attr("aria-hidden", "true").children("-"), h.span.class("sr-only").children("none"))
