// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { TONE_FILL, TONE_SOFT, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Record as Rec } from "effect"
import { iconButtonTooltipStyles } from "../ui/icon-button.styles"
import { ICON_TREES, type IconName } from "../ui/icons.generated"
import { isLeaving, isMounted } from "../ui/overlay/transition"
import { getBrowserTimeZone } from "@maple/ui/lib/timezone"
import { timestampDistance, timestampZoneRows } from "../ui/timestamp"
import type { Model as HostModel } from "../ui/tooltip-host"
import { tooltipPopupStyles, tooltipPositionerStyles, tooltipViewportStyles } from "../ui/tooltip.styles"
import { popupId, portalId } from "../ui/overlay/popup-state"
import { Icon } from "./Icon"
import { PersonCard } from "./PersonAvatar"
import { HStack, VStack } from "./Stack"
import { styleText } from "./style-text"
import { Typography } from "./Typography"

// The app's delegated tooltip (Effect UI), as `../ui/tooltip-host`'s `view`: the one popup every
// `tooltipTrigger` opens, with its text, a timestamp's zone card, a person card or a titled card.
// The host's state stays in that module's Model; the caller runs its Mount (placement, Escape).

type Shown = HostModel["shown"][string]

const ICON_NAMES: ReadonlySet<string> = new Set(Rec.keys(ICON_TREES))
const TONES: ReadonlySet<string> = new Set(Rec.keys(TONE_SOFT))
const isIconName = (name: string): name is IconName => ICON_NAMES.has(name)
const isTone = (tone: string): tone is Tone => TONES.has(tone)

/** The instant in each zone, then how long ago it was. */
const TimestampCard = <M>(
	h: Html.H<M>,
	instant: Readonly<{ epochMs: number; timeZone: string; nowMs: number }>,
) =>
	h.div
		.attrs({ class: "flex flex-col gap-1.5 py-1", "data-slot": "timestamp-card" })
		.children(
			h.div
				.class("grid grid-cols-[auto_auto_auto] items-baseline gap-x-3 gap-y-1")
				.children(
					...Arr.flatMap(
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

const toneOf = (shown: Readonly<{ tone?: string | undefined }>): Tone =>
	shown.tone !== undefined && isTone(shown.tone) ? shown.tone : "neutral"

/** A titled tooltip's tinted icon tile, in its tone; none without a known icon. */
const Tile = <M>(h: Html.H<M>, shown: Shown) =>
	shown.icon !== undefined && isIconName(shown.icon)
		? HStack(h, {
				align: "center",
				justify: "center",
				className: cn("size-6 shrink-0 rounded-md", TONE_SOFT[toneOf(shown)]),
			})
				.attrs({ "aria-hidden": "true" })
				.children(Icon(h, shown.icon, { size: 14 }))
		: null

const RowsCard = <M>(h: Html.H<M>, shown: Shown, title: string, rows: NonNullable<Shown["rows"]>) =>
	h.div
		.attrs({
			class: "flex w-52 flex-col gap-2.5 pt-1.5 pb-1 text-left whitespace-normal",
			"data-slot": "tooltip-card",
		})
		.children(
			HStack(h, { gap: "2", align: "center" }).children(
				Tile(h, shown),
				Typography(h, { size: "xs", weight: "medium", truncate: true, as: "div" }).children(title),
			),
			h.div.class("grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1.5 pl-1").children(
				...Arr.flatMap(rows, (row) => {
					const tone = toneOf(row)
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
				HStack(h, {
					gap: "1.5",
					align: "center",
					className: "-mx-2 border-t border-border-subtle px-2 pt-2",
				}).children(
					Icon(h, "CursorPointerIcon", { size: 12, className: "text-foreground-subtle" }),
					Typography(h, { size: "2xs", tone: "subtle", as: "span" }).children(shown.footer),
				),
		)

/** A titled tooltip: an optional tinted icon tile, the title, its description muted below. */
const TitledCard = <M>(h: Html.H<M>, shown: Shown, title: string) =>
	shown.rows !== undefined && shown.rows.length > 0
		? RowsCard(h, shown, title, shown.rows)
		: HStack(h, { gap: "2.5", align: "start", className: "max-w-72 px-0.5 py-1.5 text-left text-pretty" })
				.attrs({ "data-slot": "tooltip-card" })
				.children(
					Tile(h, shown),
					VStack(h, { gap: "0.5", className: "min-w-0" }).children(
						Typography(h, { size: "xs", weight: "medium", as: "div" }).children(title),
						shown.text !== "" &&
							Typography(h, { size: "xs", tone: "muted", as: "div" }).children(shown.text),
					),
				)

const contentOf = <M>(h: Html.H<M>, shown: Shown | undefined) => {
	if (shown?.instant !== undefined) return TimestampCard(h, shown.instant)
	if (shown?.person !== undefined) return PersonCard(h, shown.person)
	if (shown?.title !== undefined) return TitledCard(h, shown, shown.title)
	return shown?.text ?? ""
}

/**
 * The host's portal while its tooltip is open or closing, else `null`; `mount` places it against the
 * trigger (keyed by the trigger, so moving to another re-runs it). Place it before page content.
 */
export const TooltipHostPortal = <M>(
	h: Html.H<M>,
	model: HostModel,
	mount: Mount.Issued<M, never, Element, never>,
	onEscape: M,
) => {
	const tooltip = model.tooltip
	if (!isMounted(tooltip.isOpen, tooltip.animation)) return null
	const shown = model.shown[tooltip.triggerId]
	const placement = {
		"data-align": tooltip.align,
		"data-open": tooltip.isOpen ? "" : undefined,
		"data-closed": tooltip.isOpen ? undefined : "",
		"data-starting-style": tooltip.animation.transitionState === "EnterStart" ? "" : undefined,
		"data-ending-style": isLeaving(tooltip.animation) ? "" : undefined,
		"data-side": tooltip.side,
	}
	return h.div
		.key(`${portalId(tooltip.id)}-${tooltip.triggerId}`)
		.attrs({ "data-base-ui-portal": "", id: portalId(tooltip.id) })
		.onMount(mount)
		.children(
			h.div
				.attrs({
					class: tooltipPositionerStyles,
					...placement,
					"data-slot": "tooltip-positioner",
					role: "presentation",
				})
				.children(
					h.div
						.attrs({
							class: cn(
								tooltipPopupStyles,
								shown?.isIconButton === true && iconButtonTooltipStyles,
								// A description's lines (a legend) stay lines.
								"whitespace-pre-line",
							),
							...placement,
							"data-base-ui-focusable": "",
							"data-slot": "tooltip-popup",
							id: popupId(tooltip.id),
							style: styleText({ "--popup-width": "auto", "--popup-height": "auto" }),
							tabindex: "-1",
						})
						.on("keydown", ({ key }) => (key === "Escape" ? onEscape : undefined), {
							preventDefault: true,
						})
						.children(
							h.div
								.attrs({ class: tooltipViewportStyles, "data-slot": "tooltip-viewport" })
								.children(h.div.attr("data-current", "true").children(contentOf(h, shown))),
						),
				),
		)
}
