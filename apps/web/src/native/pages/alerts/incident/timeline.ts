// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The incident's timeline: when it opened, who was told and paged, acknowledgements and the investigation. */
import type { Html } from "@effect/ui/html"
import { formatDateInTimezone, formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { TONE_BORDER } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { IncidentTimelineEntry } from "@maple/web-data/alerts/incident-timeline"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../../../route"

const sameDay = (a: number, b: number, timeZone: string): boolean =>
	formatDateInTimezone(a, { timeZone }) === formatDateInTimezone(b, { timeZone })

const EntryRow = <M>(
	h: Html.H<M>,
	entry: IncidentTimelineEntry,
	firstAt: number,
	timeZone: string,
	nowMs: number,
) =>
	h.li
		.key(entry.key)
		.class("grid grid-cols-[4.5rem_1rem_minmax(0,1fr)] gap-x-3 py-3")
		.children(
			Timestamp(h, {
				value: entry.at,
				timeZone,
				nowMs,
				label: sameDay(entry.at, firstAt, timeZone)
					? formatTimeInTimezone(entry.at, { timeZone })
					: `${formatDateInTimezone(entry.at, { timeZone })} ${formatTimeInTimezone(entry.at, { timeZone })}`,
				mono: true,
				className: "pt-px text-muted-foreground text-xs",
			}),
			HStack(h, { align: "stretch", justify: "center", as: "span", className: "pt-1.5" }).children(
				entry.pending
					? StatusDot(h, {
							tone: "custom",
							size: "lg",
							className: cn("border", TONE_BORDER[entry.tone]),
						})
					: StatusDot(h, { tone: entry.tone, size: "lg" }),
			),
			h.div.class("min-w-0 space-y-0.5").children(
				h.p.class(cn("text-sm", entry.pending && "text-muted-foreground")).children(entry.title),
				entry.detail && Typography(h, { size: "xs", tone: "muted", as: "p" }).children(entry.detail),
				entry.investigation &&
					h.div.class("mt-2 space-y-2 rounded-md border bg-surface-sunken p-3").children(
						entry.investigation.headline &&
							Typography(h, { size: "sm", as: "p", className: "leading-relaxed" }).children(
								entry.investigation.headline,
							),
						h.a
							.attrs({
								href: hrefOf(
									AppRoute.Investigation({
										id: String(entry.investigation.id),
										search: {},
									}),
								),
								class: typographyClass({
									size: "xs",
									tone: "primary",
									className: "hover:underline active:underline",
								}),
							})
							.children("Open investigation"),
					),
			),
		)

export const IncidentTimeline = <M>(
	h: Html.H<M>,
	options: Readonly<{
		entries: ReadonlyArray<IncidentTimelineEntry>
		timeZone: string
		nowMs: number
		isLoading: boolean
		isFailed: boolean
	}>,
) => {
	const { timeZone, nowMs } = options
	const firstAt = Arr.head(options.entries).pipe((first) => (first._tag === "Some" ? first.value.at : 0))
	return h.section.class("space-y-3").children(
		Eyebrow(h, { as: "h2" }, ["Timeline"]),
		DividedList(h, {
			as: "ol",
			bordered: false,
			className: "divide-border-subtle border-t border-border-subtle",
		}).children(
			Arr.map(options.entries, (entry) => EntryRow(h, entry, firstAt, timeZone, nowMs)),
			options.isLoading && h.li.class("py-3").children(Skeleton(h, { className: "h-4 w-2/3" })),
		),
		options.isFailed &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Couldn't load the whole history, so some notifications or acknowledgements are missing.",
			),
	)
}
