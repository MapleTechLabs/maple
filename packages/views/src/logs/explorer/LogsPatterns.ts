// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { rankCounts, severityBreakdown, splitTemplate } from "./log-patterns"
import { getSeverityColor, getSeverityInk } from "@maple/ui/lib/severity"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { hstackClass } from "../../kit/stack.helpers"
import { typographyClass } from "../../kit/typography.helpers"
import type { LogPattern } from "../log-source"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { Html } from "effect/ui/html"
import { Pressable } from "../../kit/Pressable"
import { HStack, VStack } from "../../kit/Stack"
import { Typography } from "../../kit/Typography"
import { styleText } from "../../kit/style-text"

// The Patterns mode (Effect UI), as `./view-patterns`: the matching logs clustered into Drain
// templates, largest first. A row opens the list searched by its template.

const VISIBLE_SERVICES = 2

const PatternRow = <M>(
	h: Html.H<M>,
	pattern: LogPattern,
	share: number,
	onClick: (pattern: LogPattern) => M,
) => {
	const services = rankCounts(pattern.serviceCounts)
	const dominant = rankCounts(pattern.severityCounts)[0]?.name ?? "UNKNOWN"
	const percent = Num.multiply(share, 100)
	return h.li.class("border-b").children(
		Pressable(h, {
			label: `${pattern.count} logs: ${Str.slice(0, 120)(pattern.template)}`,
			className: cn(
				hstackClass({ gap: "4" }),
				"w-full px-4 py-2 text-left hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken",
			),
		})
			.attr("title", "Show matching logs")
			.attr("style", styleText({ borderLeftWidth: "3px", borderLeftColor: getSeverityColor(dominant) }))
			.on("click", onClick(pattern))
			.children(
				VStack(h, { gap: "1", shrink: true, grow: true }).children(
					Typography(h, { size: "xs", mono: true, truncate: true })
						.attr("title", pattern.template)
						.children(
							Arr.map(splitTemplate(pattern.template), (segment) =>
								segment.variable
									? Typography(h, { tone: "faint" }).children(segment.text)
									: h.span(segment.text),
							),
						),
					HStack(h, {
						gap: "3",
						shrink: true,
						className: typographyClass({ size: "2xs", tone: "muted" }),
					}).children(
						HStack(h, { as: "span", gap: "2", className: "shrink-0" }).children(
							Arr.map(severityBreakdown(pattern.severityCounts), (entry) =>
								Typography(h, { weight: "semibold", numeric: true, className: "uppercase" })
									.attr("style", styleText({ color: getSeverityInk(entry.name) }))
									.children(entry.name, " ", entry.count.toLocaleString()),
							),
						),
						h.span
							.class("hidden shrink-0 truncate lg:inline")
							.attr(
								"title",
								Arr.join(
									Arr.map(services, (s) => `${s.name} (${s.count})`),
									", ",
								),
							)
							.children(
								Arr.join(
									Arr.map(services.slice(0, VISIBLE_SERVICES), (s) => s.name),
									", ",
								),
								services.length > VISIBLE_SERVICES
									? ` +${Num.subtract(services.length, VISIBLE_SERVICES)}`
									: "",
							),
						Typography(h, { tone: "subtle", mono: true, truncate: true, className: "min-w-0" })
							.attr("title", pattern.sample)
							.children(pattern.sample),
					),
				),
				ShareColumn(h, pattern.count, percent),
			),
	)
}

const ShareColumn = <M>(h: Html.H<M>, count: number, percent: number) =>
	VStack(h, { gap: "1", align: "end", className: "w-28 shrink-0" }).children(
		Typography(h, { size: "xs", numeric: true }).children(count.toLocaleString()),
		HStack(h, { gap: "1.5", className: "w-full" }).children(
			h.div
				.class("h-1 flex-1 overflow-hidden rounded-full bg-muted")
				.children(
					h.div
						.class("h-full rounded-full bg-primary/70")
						.attr("style", styleText({ width: `${percent}%` })),
				),
			Typography(h, {
				size: "3xs",
				tone: "muted",
				numeric: true,
				className: "w-9 text-right",
			}).children(percent < 1 ? "<1%" : `${Num.round(percent, 0)}%`),
		),
	)

export const PatternsList = <M>(
	h: Html.H<M>,
	options: Readonly<{
		patterns: ReadonlyArray<LogPattern>
		totalSampled: number
		isDimmed: boolean
		onClick: (pattern: LogPattern) => M
	}>,
) =>
	h.ul
		.class(cn("h-full overflow-auto", refreshingClass(options.isDimmed)))
		.attr("aria-label", "Log patterns")
		.children(
			Arr.map(options.patterns, (pattern) =>
				PatternRow(
					h,
					pattern,
					options.totalSampled > 0 ? Num.divideUnsafe(pattern.count, options.totalSampled) : 0,
					options.onClick,
				),
			),
		)
