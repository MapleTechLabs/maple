/** The Overview's layout controls. They sit on the cards and show on hover or focus: no edit mode. */
import { Component, Mount } from "effect/ui"
import { Array as Arr, Effect, Number as Num, Option, Schema } from "effect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon, RowIcon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { CardButton } from "@maple/views/kit/CardButton"
import { Card } from "@maple/views/kit/Card"
import { Heading } from "@maple/views/kit/Heading"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { cn } from "@maple/ui/lib/utils"
import type { NativePageContext } from "../../context"
import {
	activeDays,
	EditAction,
	neighbourOf,
	saveHeight,
	viewOf,
	type SectionId,
} from "../../data/overview-layout"
import { AppRoute, hrefOf } from "../../route"
import { OverviewMessage as Msg } from "./messages"
import type { Home, HomeModel } from "./home"

type H = Html.H<Msg>
export const sections = {
	services: ["Services", "PulseIcon", "Request rates, errors and latency"],
	cost: ["Cloud cost", "ChartLineIcon", "Daily spend and changes by provider"],
	infra: ["Infrastructure health", "ServerIcon", "Resource health and recent findings"],
	reviews: ["Code reviews", "PullRequestIcon", "Recent pull requests, findings and fixes"],
	deployments: ["Deployments", "RocketIcon", "Latest releases and affected services"],
	web: ["Web analytics", "GlobeIcon", "Visitors, sessions and bounce rate"],
	errors: ["Error groups", "CircleWarningIcon", "The most frequent open issues"],
	agents: ["Agent sessions", "SquareSparkleIcon", "Recent sessions, tokens and tool errors"],
	telemetry: ["Telemetry", "LayersIcon", "Ingest totals and detailed signal charts"],
} as const satisfies Record<SectionId, readonly [string, IconName, string]>

/** What a card can show from the data it already loads; the first is the default. */
export const CARD_VIEWS = {
	services: [
		["attention", "Needs attention"],
		["slowest", "Slowest"],
		["busiest", "Busiest"],
	],
	cost: [
		["daily", "Daily spend"],
		["provider", "By provider"],
	],
	infra: [
		["sources", "Sources"],
		["findings", "Findings"],
	],
} as const satisfies Partial<Record<SectionId, ReadonlyArray<readonly [string, string]>>>
type Viewed = keyof typeof CARD_VIEWS
const viewsOf = (id: SectionId): ReadonlyArray<readonly [string, string]> =>
	id === "services" || id === "cost" || id === "infra" ? CARD_VIEWS[id] : []
/** The stored view when the card still offers it, else its default. */
export const cardView = (home: Home, id: Viewed): string => {
	const stored = viewOf(home.state.layout, id)
	return Arr.some(viewsOf(id), ([value]) => value === stored) && stored !== null
		? stored
		: CARD_VIEWS[id][0][0]
}

/**
 * A card's control stays out of sight until the card is pointed at, holds keyboard focus or has
 * its menu open. Touch has no hover, so it always shows.
 */
export const QUIET =
	"[@media(hover:hover)_and_(pointer:fine)]:group-[:not(:hover,:has(:focus-visible),:has([aria-expanded=true]))]/card:opacity-0"
/** The header text beside the card menu sits on the card's edge until the menu shows, then steps aside at once. */
export const QUIET_SHIFT =
	"[@media(hover:hover)_and_(pointer:fine)]:group-[:not(:hover,:has(:focus-visible),:has([aria-expanded=true]))]/card:translate-x-9"

/** A card's own menu: what it shows, its place in its column and removing it. */
export const CardMenu = (h: H, home: Home, id: SectionId) => {
	const title = sections[id][0]
	const views = viewsOf(id)
	const view = id === "services" || id === "cost" || id === "infra" ? cardView(home, id) : null
	return RowActionsMenu<Msg>(h, {
		key: `card-menu-${id}`,
		id: `overview-card-menu-${id}`,
		label: `${title} options`,
		className: cn("pointer-coarse:size-11", QUIET),
		entries: [
			...(views.length === 0
				? []
				: [
						{
							_tag: "RadioGroup" as const,
							label: "Show",
							items: Arr.map(views, ([value, label]) => ({
								value,
								label,
								isChecked: value === view,
							})),
						},
						{ _tag: "Separator" as const },
					]),
			{
				_tag: "Item",
				value: "earlier",
				label: "Move earlier",
				icon: "ArrowUpIcon",
				isDisabled: neighbourOf(home.order, id, -1) === undefined,
			},
			{
				_tag: "Item",
				value: "later",
				label: "Move later",
				icon: "ArrowDownIcon",
				isDisabled: neighbourOf(home.order, id, 1) === undefined,
			},
			{ _tag: "Separator" },
			{
				_tag: "Item",
				value: "remove",
				label: "Remove card",
				icon: "XmarkIcon",
				isDisabled: home.order.length === 1,
			},
		],
		onEmit: (event) => {
			if (event._tag === "SelectedRadio") return Msg.PickedCardView({ id, view: event.value })
			if (event._tag !== "SelectedItem") return undefined
			const action = Arr.findFirst(EditAction.literals, (value) => value === event.value)
			return action._tag === "Some" ? Msg.EditedSection({ id, action: action.value }) : undefined
		},
	})
}

/** A used tile or Undo took the focus with it: the card that arrived takes it. */
export const TakeFocus = Mount.make("FocusOverviewControl", {}, (element: HTMLElement) =>
	Effect.sync(() => element.focus()).pipe(Effect.as(Component.noop)),
)

/** What a card holds while it has no answer worth measuring: a skeleton, a failure or an open preview. */
const UNSETTLED = "[aria-busy=true],[data-load-failed],[role=group][aria-label=Preview]"

/** A card's height with no spare room: it may stand taller than its body needs. */
const heightWithAnswer = (card: Element): number | null => {
	const body = card.querySelector("[data-card-body]")
	const content = body?.firstElementChild
	if (!body || !content || card.querySelector(UNSETTLED) !== null) return null
	const spare = Num.subtract(body.getBoundingClientRect().height, content.getBoundingClientRect().height)
	return Num.round(Num.subtract(card.getBoundingClientRect().height, spare), 0)
}

/**
 * Remembers how tall each card in the grid is with its answer, so the next visit reserves that and
 * nothing moves as the answers land.
 */
export const RememberHeights = Mount.make(
	"RememberOverviewHeights",
	{ args: { storageKey: Schema.String } },
	(element: HTMLElement, { storageKey }) =>
		Effect.gen(function* () {
			const pending = { timer: 0 }
			const measure = () => {
				for (const card of element.querySelectorAll<HTMLElement>("[data-overview-card]")) {
					const height = heightWithAnswer(card)
					if (height !== null)
						saveHeight(storageKey, card.dataset.overviewCard ?? "", height, window.innerWidth)
				}
			}
			const schedule = () => {
				window.clearTimeout(pending.timer)
				pending.timer = window.setTimeout(measure, 500)
			}
			// An answer the size of its skeleton resizes nothing, so the content is watched too.
			const resizes = new ResizeObserver(schedule)
			const changes = new MutationObserver(schedule)
			resizes.observe(element)
			changes.observe(element, { childList: true, subtree: true })
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					window.clearTimeout(pending.timer)
					resizes.disconnect()
					changes.disconnect()
				}),
			)
			return Component.noop
		}),
)

/**
 * Whether the focus was last seen in `element`. A removed element gives the focus up with no
 * blur, so by then the document cannot tell that from nothing having been focused at all.
 */
const watchFocus = (element: HTMLElement) => {
	const seen = { held: element.contains(document.activeElement) }
	element.addEventListener("focusin", () => {
		seen.held = true
	})
	element.addEventListener("focusout", () => {
		seen.held = !element.isConnected
	})
	return seen
}

/** Focus a removed element held is lost; the control named `to` takes it. */
const handFocus = (element: HTMLElement, seen: { readonly held: boolean }, to: string) => {
	if (seen.held || element.contains(document.activeElement))
		document.querySelector<HTMLElement>(`[aria-label="${to}"]`)?.focus()
}

/**
 * Undo and an open preview take the focus what they replaced gave up. When one goes while holding
 * it (the timer ran out, a read took the preview away), the page menu takes it; a restored card or
 * the preview's link takes it itself.
 */
export const HoldFocus = Mount.make("HoldOverviewUndoFocus", {}, (element: HTMLElement) =>
	Effect.gen(function* () {
		element.focus()
		const seen = watchFocus(element)
		yield* Effect.addFinalizer(() => Effect.sync(() => handFocus(element, seen, PAGE_MENU)))
		return Component.noop
	}),
)

/** When its element goes while holding the focus, the control labelled `to` takes it. */
export const HandFocus = Mount.make(
	"HandOverviewFocus",
	{ args: { to: Schema.String } },
	(element: HTMLElement, { to }) =>
		Effect.gen(function* () {
			const seen = watchFocus(element)
			yield* Effect.addFinalizer(() => Effect.sync(() => handFocus(element, seen, to)))
			return Component.noop
		}),
)
const PAGE_MENU = "Overview options"

/** Tells the page its open preview stopped applying; rendered only while that holds. */
export const DropPreview = Mount.make("DropOverviewPreview", {}, () => Effect.succeed(Msg.LostPreview()))

/** Stays where the card was, so Undo is under the pointer that removed it. */
export const UndoSlot = (h: H, id: SectionId | null) =>
	HStack(h, {
		gap: "3",
		justify: "center",
		className: "h-full min-h-16 rounded-lg border border-dashed px-4 py-3",
	})
		.attr("role", "status")
		.children(
			Typography(h, { size: "ui", tone: "muted" }).children(
				id === null ? "Back to the suggested layout" : `Removed ${sections[id][0]}`,
			),
			Button(h, { size: "sm", variant: "outline", className: "pointer-coarse:h-11" }, [
				Icon(h, "UndoIcon", { size: 14 }).attr("data-icon", "inline-start"),
				"Undo",
			])
				.onMount(HoldFocus({}))
				.on("click", Msg.UndidRemove()),
		)

const tiles = "grid grid-cols-1 gap-3 @2xl/page:grid-cols-2 @5xl/page:grid-cols-3"

/** Sections this viewer can show but does not: one click adds the card at the end. */
export const MoreCards = (h: H, home: Home, removed: SectionId | null) => {
	// While Undo stands in for a removed card, that is its one way back.
	const addable = Arr.filter(home.addable, (id) => id !== removed)
	return addable.length === 0
		? null
		: h.section.class("space-y-3").children(
				Heading(h, { level: 2, variant: "subsection" }).children("More for your Overview"),
				h.div.class(tiles).children(
					Arr.map(addable, (id) => {
						const [title, icon, description] = sections[id]
						return (
							CardButton(h, {
								className:
									"flex items-center gap-3 border-dashed bg-transparent p-3 text-left",
							})
								.key(id)
								.attr("aria-label", `Add ${title}`)
								// The label replaces the tile's text as its name, so the description is tied on.
								.attr("aria-describedby", `overview-add-${id}-about`)
								.on("click", Msg.EditedSection({ id, action: "add" }))
								.children(
									RowIcon(h, icon),
									VStack(h, { gap: "0.5", grow: true }).children(
										Typography(h, { size: "ui", weight: "medium" }).children(title),
										Typography(h, { size: "xs", tone: "muted" })
											.attr("id", `overview-add-${id}-about`)
											.children(description),
									),
									RowIcon(h, "PlusIcon"),
								)
						)
					}),
				),
			)
}

const setup = {
	cost: [
		"See daily spend by provider and what changed since the previous period.",
		"Connect a billing source",
		hrefOf(AppRoute.Cost({ search: {} })),
	],
	infra: [
		"Watch hosts, clusters and cloud resources, and get findings when one degrades.",
		"Connect infrastructure",
		hrefOf(AppRoute.Infra({ search: {} })),
	],
	reviews: [
		"Review pull requests against your telemetry and track which findings get fixed.",
		"Set up code reviews",
		hrefOf(AppRoute.CodeReviewSettings()),
	],
	web: [
		"Follow visitors, sessions and bounce rate from the browser SDK.",
		"Set up web analytics",
		hrefOf(AppRoute.Analytics({ search: {} })),
	],
} as const

/** Sections whose source is not connected: what each would show and where to set it up. */
export const NotSetUp = (h: H, home: Home, context: NativePageContext) => {
	const missing = Arr.filter(
		home.missing,
		(id): id is keyof typeof setup =>
			id in setup && (id !== "reviews" || context.overviewViewer?.reviews === true),
	)
	return missing.length === 0
		? null
		: h.section.class("space-y-3").children(
				Heading(h, { level: 2, variant: "subsection" }).children("Not set up yet"),
				h.div.class(tiles).children(
					Arr.map(missing, (id) => {
						const [title, icon] = sections[id]
						const [pitch, action, href] = setup[id]
						return Card(h, "gap-2 p-4")
							.key(id)
							.children(
								HStack(h, { gap: "2" }).children(
									Icon(h, icon, { size: 16, className: "shrink-0 text-muted-foreground" }),
									Typography(h, { size: "ui", weight: "medium" }).children(title),
								),
								Typography(h, { as: "p", size: "xs", tone: "muted" }).children(pitch),
								TextLink(h, {
									href,
									size: "xs",
									tone: "primary",
									className: "mt-auto",
								}).children(action, " →"),
							)
					}),
				),
			)
}

/** Page-wide layout options, beside Reload. */
export const PageMenu = (h: H, home: Home) => {
	const { suggestions, dismissed } = home.state.layout
	return RowActionsMenu<Msg>(h, {
		key: "overview-options",
		id: "overview-options",
		label: PAGE_MENU,
		contentClassName: "min-w-60",
		entries: [
			{ _tag: "Checkbox", value: "suggestions", label: "Feature suggestions", isChecked: suggestions },
			{
				_tag: "Item",
				value: "restore",
				label: "Restore dismissed suggestions",
				isDisabled: !suggestions || dismissed.length === 0,
			},
			{ _tag: "Separator" },
			{
				_tag: "Item",
				value: "reset",
				label: "Go back to suggested layout",
				icon: "ArrowRotateAnticlockwiseIcon",
				// One rule with the caption: over the suggested cards a reset would only drop an
				// order kept for when access returns.
				isDisabled: !home.isArranged,
			},
		],
		onEmit: (event) =>
			event._tag === "ToggledCheckbox"
				? Msg.ToggledSuggestions()
				: event._tag !== "SelectedItem"
					? undefined
					: event.value === "reset"
						? Msg.RestoredDefaults()
						: Msg.RestoredSuggestions(),
	})
}

export const OverviewDescription = (h: H, model: HomeModel, home: Home, hasFilters: boolean) => {
	const hint = hasFilters ? "Filters apply to services and telemetry charts." : undefined
	// Unseen for the frame the stored layout takes to read, so its line is already there.
	return HStack(h, {
		as: "span",
		wrap: true,
		className: cn("gap-x-3 gap-y-1", !home.ready && "invisible"),
	}).children(
		hint,
		home.isArranged
			? HStack(h, { as: "span", wrap: true, className: "gap-x-1.5" }).children(
					model.isUnsaved
						? "Your layout, for this visit only: this browser could not save it."
						: "Your layout.",
					TextLinkButton(h, { tone: "muted", size: "ui" })
						.children("Go back to suggested")
						.on("click", Msg.RestoredDefaults()),
				)
			: TextLinkButton(h, { tone: "muted", size: "ui", className: "gap-1.5" })
					.children(Icon(h, "CircleInfoIcon", { size: 14 }), "Why these sections?")
					.attr("aria-expanded", model.explaining ? "true" : "false")
					.on("click", Msg.ToggledExplanation()),
	)
}

const reason = (home: Home, id: SectionId) => {
	const days = activeDays(home.state, id)
	if (days > 0) return `Used on ${days} of the last 14 days`
	if (!home.available.includes(id)) return sections[id][2]
	switch (id) {
		case "cost":
			return "Cloud spend has synced"
		case "infra":
			return "Infrastructure sources are reporting"
		case "reviews":
			return "Pull request reviews are enabled"
		case "web":
			return "Web sessions are reporting"
		default:
			return sections[id][2]
	}
}

/** Why the automatic layout shows these sections; a layout the user arranged needs no reason. */
export const Explanation = (h: H, model: HomeModel, home: Home) =>
	home.ready && model.explaining && !home.isArranged
		? Card(h, "gap-2 p-4").children(
				Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
					home.state.visits.length === 0
						? "Starting with your connected sources and available telemetry."
						: "The areas you used on the most days in the last 14 days appear first. Visits count once per day on this device.",
				),
				Arr.map(home.order, (id) =>
					HStack(h, { wrap: true, justify: "between", className: "gap-x-4" })
						.key(id)
						.children(
							h.span.children(sections[id][0]),
							Typography(h, { tone: "muted", size: "xs" }).children(reason(home, id)),
						),
				),
				Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
					"Drag a card by its header to reorder its column, or use its menu to move or remove it.",
				),
			)
		: null

/** A drop lands before the card in the top half of its box, and after it in the bottom half. */
export const dropsAfter = (box: { y: number; height: number }) =>
	Option.getOrElse(Num.divide(box.y, box.height), () => 0) >= 0.5

/** In the middle of the gap between cards, or on the rail's hairline, which has no gap. */
export const dragBar = (after: boolean, isRail: boolean) =>
	cn(
		"pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-primary",
		isRail ? (after ? "-bottom-px" : "-top-px") : after ? "-bottom-[7px]" : "-top-[7px]",
	)
