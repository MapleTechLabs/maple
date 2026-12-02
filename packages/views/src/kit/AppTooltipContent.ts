// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the app tooltip (`./AppTooltip`) draws for a trigger, as `../ui/tooltip-host` draws it. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { TONE_FILL, TONE_SOFT, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { getBrowserTimeZone } from "@maple/ui/lib/timezone"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { timestampDistance, timestampZoneRows } from "../ui/timestamp.helpers"
import { isIconName, isTone, type Shown } from "../ui/tooltip-host.helpers"
import { Icon } from "./Icon"
import { PersonCard } from "./PersonAvatar"
import { Typography } from "./Typography"

const toneOf = (tone: string | undefined): Tone => (tone !== undefined && isTone(tone) ? tone : "neutral")

/** A titled tooltip's tinted icon tile, in its tone; none without a known icon. */
const Tile = <M>(h: Html.H<M>, shown: Shown) =>
	shown.icon !== undefined &&
	isIconName(shown.icon) &&
	h.span
		.attrs({
			class: cn(
				"flex size-6 shrink-0 items-center justify-center rounded-md",
				TONE_SOFT[toneOf(shown.tone)],
			),
			"aria-hidden": "true",
		})
		.children(Icon(h, shown.icon, { size: 14 }))

/** A titled tooltip of figures: tile and title, the rows, then the footer under a full-width rule. */
const RowsCard = <M>(h: Html.H<M>, shown: Shown, title: string, rows: NonNullable<Shown["rows"]>) =>
	h.div
		.attrs({
			class: "flex w-52 flex-col gap-2.5 pt-1.5 pb-1 text-left whitespace-normal",
			"data-slot": "tooltip-card",
		})
		.children(
			h.div
				.class("flex items-center gap-2")
				.children(
					Tile(h, shown),
					Typography(h, { size: "xs", weight: "medium", truncate: true, as: "div" }).children(
						title,
					),
				),
			h.div.class("grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1.5 pl-1").children(
				Arr.flatMap(rows, (row) => {
					const tone = toneOf(row.tone)
					return [
						h.span.attrs({
							class: cn("size-1.5 rounded-full", TONE_FILL[tone]),
							"aria-hidden": "true",
						}),
						Typography(h, { size: "xs", tone: "muted", as: "span" }).children(row.label),
						Typography(h, {
							size: "xs",
							weight: "medium",
							numeric: true,
							align: "right",
							as: "span",
							className: tone === "crit" ? TONE_TEXT.crit : undefined,
						}).children(row.value),
					]
				}),
			),
			shown.footer !== undefined &&
				// Out to the popup's edges: the card's own inset and the viewport's padding.
				h.div
					.class("-mx-2 flex items-center gap-1.5 border-t border-border-subtle px-2 pt-2")
					.children(
						Icon(h, "CursorPointerIcon", { size: 12, className: "text-foreground-subtle" }),
						Typography(h, { size: "2xs", tone: "subtle", as: "span" }).children(shown.footer),
					),
		)

/** A titled tooltip: an optional tinted icon tile, the title, its description muted below. */
const TitledCard = <M>(h: Html.H<M>, shown: Shown, title: string) =>
	shown.rows !== undefined && shown.rows.length > 0
		? RowsCard(h, shown, title, shown.rows)
		: h.div
				.attrs({
					class: "flex max-w-72 items-start gap-2.5 px-0.5 py-1.5 text-left text-pretty",
					"data-slot": "tooltip-card",
				})
				.children(
					Tile(h, shown),
					h.div
						.class("flex min-w-0 flex-col gap-0.5")
						.children(
							Typography(h, { size: "xs", weight: "medium", as: "div" }).children(title),
							shown.text !== "" &&
								Typography(h, { size: "xs", tone: "muted", as: "div" }).children(shown.text),
						),
				)

/** The hover card's body for an instant: it in each zone, then how long ago it was. */
const TimestampCard = <M>(h: Html.H<M>, instant: NonNullable<Shown["instant"]>) =>
	h.div
		.attrs({ class: "flex flex-col gap-1.5 py-1", "data-slot": "timestamp-card" })
		.children(
			h.div
				.class("grid grid-cols-[auto_auto_auto] items-baseline gap-x-3 gap-y-1")
				.children(
					Arr.flatMap(
						timestampZoneRows(instant.epochMs, instant.timeZone, getBrowserTimeZone()),
						(row) => [
							Typography(h, { size: "xs", tone: "muted", as: "span" }).children(row.label),
							Typography(h, { size: "xs", mono: true, as: "span" }).children(row.time),
							Typography(h, { size: "2xs", tone: "muted", mono: true, as: "span" }).children(
								row.offset,
							),
						],
					),
				),
			Typography(h, { size: "xs", tone: "muted", as: "div" }).children(
				timestampDistance(instant.epochMs, instant.nowMs),
			),
		)

/** The popup's content for the trigger's `shown`. */
export const AppTooltipContent = <M>(h: Html.H<M>, shown: Shown | undefined): View.Content<M> | string => {
	if (shown === undefined) return ""
	if (shown.instant !== undefined) return TimestampCard(h, shown.instant)
	if (shown.person !== undefined) return PersonCard(h, shown.person)
	if (shown.title !== undefined) return TitledCard(h, shown, shown.title)
	return shown.text
}
