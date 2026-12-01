// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Effect, Option, Schema, Stream, String as Str } from "effect"
import { hoverCardContentStyles } from "../../ui/hover-card.styles"
import { place } from "../../ui/logs/chip-card"
import type { LogChip } from "../../ui/logs/log-row-view"
import { CHIP_FILTER_ACTION_CLASS } from "../../ui/logs/styles"
import { CopyButtonView } from "../CopyButton"
import { Eyebrow } from "../Eyebrow"
import { Icon } from "../Icon"
import { liftToTopLayer } from "../../ui/overlay/top-layer"
import { styleText } from "../style-text"

// The hover card a log's attribute chip opens (Effect UI), as `../../ui/logs/chip-card`: the full
// value and filter actions. It stays where it is drawn and lifts into the top layer, kept under
// its chip while anything scrolls.

const findChip = (index: number, key: string): HTMLElement | undefined =>
	Arr.findFirst(
		document.querySelectorAll<HTMLElement>(`[role='log'] > [data-index="${index}"] button[aria-label]`),
		(button) => {
			const label = button.getAttribute("aria-label")
			return label !== null && Str.startsWith(`Copy ${key}=`)(label)
		},
	).pipe(Option.getOrUndefined)

/** Lifts the card into the top layer and keeps it under its chip while anything scrolls. */
export const PlaceChipCard = Mount.makeStream(
	"PlaceChipCard",
	{ args: { index: Schema.Number, key: Schema.String } },
	(element: HTMLElement, { index, key }) =>
		Stream.callback<never>(() =>
			Effect.gen(function* () {
				yield* liftToTopLayer(element)
				yield* Effect.acquireRelease(
					Effect.sync(() => {
						const positioner = element.firstElementChild
						const popup = positioner?.firstElementChild
						const update = () => {
							const anchor = findChip(index, key)
							if (
								anchor !== undefined &&
								positioner instanceof HTMLElement &&
								popup instanceof HTMLElement
							)
								place(positioner, popup, anchor.getBoundingClientRect())
						}
						update()
						const listenerOptions = { capture: true, passive: true }
						window.addEventListener("scroll", update, listenerOptions)
						window.addEventListener("resize", update)
						return () => {
							window.removeEventListener("scroll", update, listenerOptions)
							window.removeEventListener("resize", update)
						}
					}),
					(cleanup) => Effect.sync(cleanup),
				)
			}),
		),
)

export type ChipCardEvents<M> = Readonly<{
	enteredCard: M
	leftCard: M
	clickedCopyKey: M
	clickedCopyValue: M
	clickedFilter: (negated: boolean) => M
}>

const VALUE_COPY_CLASS =
	"-my-1 ml-1 size-5 shrink-0 align-middle opacity-0 transition-opacity group-hover/sel:opacity-100 group-hover/attr:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 sm:size-5"

const CardEyebrow = <M>(h: Html.H<M>, text: string) => Eyebrow(h, { as: "div", className: "mb-0.5" }, [text])

const FilterAction = <M>(
	h: Html.H<M>,
	label: string,
	onClick: M,
	iconName: "PlusIcon" | "MinusIcon",
	text: string,
) =>
	h.button
		.attrs({ type: "button", "aria-label": label, class: CHIP_FILTER_ACTION_CLASS })
		.on("click", onClick)
		.children(Icon(h, iconName, { size: 10 }), text)

/** The open attribute card for one chip of row `index`. */
export const ChipCardView = <M>(
	h: Html.H<M>,
	index: number,
	chip: LogChip,
	canFilter: boolean,
	events: ChipCardEvents<M>,
) =>
	h.div
		.key(`chip-card-${index}-${chip.key}`)
		.attrs({ "data-base-ui-portal": "", "data-slot": "hover-card-portal" })
		.onMount(PlaceChipCard({ index, key: chip.key }))
		.children(
			h.div
				.attrs({
					"data-open": "",
					role: "presentation",
					class: "isolate z-55",
					style: styleText({ position: "absolute", top: "0px", left: "0px" }),
				})
				.children(
					h.div
						.attrs({
							"data-open": "",
							tabindex: "-1",
							"data-base-ui-focusable": "",
							"data-slot": "hover-card-content",
							class: cn(hoverCardContentStyles, "max-h-[60vh] w-80 overflow-auto p-0"),
						})
						.on("pointerenter", events.enteredCard)
						.on("pointerleave", events.leftCard)
						.children(
							h.div.class("px-3 py-2 border-b").children(
								CardEyebrow(h, "Attribute"),
								h.div.class("font-mono text-xs break-all").children(
									h.button
										.attrs({
											type: "button",
											"aria-label": "Copy key",
											class: "-mx-0.5 cursor-pointer rounded-sm px-0.5 text-left hover:bg-surface-sunken active:bg-surface-sunken",
											title: "Click to copy",
										})
										.on("click", events.clickedCopyKey)
										.children(chip.key),
								),
							),
							h.div.class("px-3 py-2").children(
								CardEyebrow(h, "Value"),
								h.div.class("font-mono text-xs break-all").children(
									h.span.class("group/sel").children(
										h.span.class("select-text").children(chip.value),
										CopyButtonView(h, {
											label: `${chip.key} value`,
											status: "idle",
											iconSize: 10,
											className: VALUE_COPY_CLASS,
										}).on("click", events.clickedCopyValue),
									),
								),
							),
							canFilter &&
								!chip.isJson &&
								h.div
									.class("flex items-center gap-1 border-t px-2 py-1.5")
									.children(
										FilterAction(
											h,
											`Filter in ${chip.key} = ${chip.value}`,
											events.clickedFilter(false),
											"PlusIcon",
											"Filter in",
										),
										FilterAction(
											h,
											`Filter out ${chip.key} = ${chip.value}`,
											events.clickedFilter(true),
											"MinusIcon",
											"Filter out",
										),
									),
						),
				),
		)
