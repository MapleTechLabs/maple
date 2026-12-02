// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { Dialog } from "@maple/views/kit/Dialog"
import { AnalyticsMessage as Message } from "./messages"
import type { Model } from "./Parts"
import { filtersOf } from "./reads"
import { EXPAND_DIALOG_ID, panelOf } from "./Parts"
import { crawledPagesCard, aiDialogTable } from "./AiTab"
import { breakdownTable, dimensionTabs, panelFilterInput, panelView } from "./Breakdown"
import { overviewCards } from "./OverviewTab"
import { isSearchPanel, searchDialogTable } from "./SearchTab"
import { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { HStack, VStack } from "@maple/views/kit/Stack"

// One expand dialog for the breakdown, AI and Search cards, whichever card opened it.

type H = Html.H<Message>

/** The Search tables carry up to seven figure columns beside the name, so their dialog is wider. */
const dialogClass = (isWide: boolean): string =>
	cn("max-w-[92vw] gap-0 p-0 max-sm:w-full", isWide ? "w-[1080px]" : "w-[900px]")

const cardsOf = (model: Model) => {
	const crawlers = Option.getOrUndefined(AsyncData.getData(model.aiCrawlers.data))
	return [...overviewCards(model), ...(crawlers === undefined ? [] : [crawledPagesCard(model, crawlers)])]
}

const breakdownContent = (
	h: H,
	model: Model,
	panelId: string,
): ReadonlyArray<View.Content<Message>> | null => {
	const found = Arr.findFirst(cardsOf(model), (candidate) => candidate.id === panelId)
	if (Option.isNone(found)) return null
	const card = found.value
	const state = panelOf(model, card.id)
	const view = panelView(state, card.dimensions)
	if (view === null) return null
	const { dimension, hasViews } = view
	const id = EXPAND_DIALOG_ID
	const ranking = hasViews
		? dimension.viewsLabel === undefined
			? "page views"
			: Str.toLowerCase(dimension.viewsLabel)
		: dimension.countLabel === undefined
			? "sessions"
			: Str.toLowerCase(dimension.countLabel)
	return [
		DialogHeader(h, "dialog", "gap-3 pb-3").children(
			VStack(h, { gap: "1", className: "pe-8" }).children(
				DialogTitle(h, "dialog", id, "text-base").children(dimension.tab),
				DialogDescription(h, "dialog", id).children(
					"Ranked by",
					" ",
					ranking,
					" ",
					"over this window. Pick a row to filter the page.",
				),
			),
			HStack(h, { justify: "between", wrap: true, className: "gap-x-3 gap-y-2" }).children(
				dimensionTabs(h, card.id, card.dimensions, view.activeTab),
				panelFilterInput(h, card.id, state.query, dimension.nounPlural, "w-56", "-dialog", true),
			),
		),
		breakdownTable(h, model, card.id, view, {
			maxHeight: "min(62vh, 640px)",
			surfaceClass: "bg-popover",
			isRanked: true,
			selected: filtersOf(model.search)[dimension.filterKey],
			isWaiting: false,
		}),
	]
}

/** An AI or Search card's table: its title and hint, a filter when the card has one, then the table. */
const cardContent = (
	h: H,
	model: Model,
	panelId: string,
	timeZone: string,
): ReadonlyArray<View.Content<Message>> | null => {
	const table: Readonly<{
		title: string
		hint: string
		table: View.Content<Message>
		filter?: View.Content<Message>
	}> | null = aiDialogTable(h, model, panelId, timeZone) ?? searchDialogTable(h, model, panelId)
	if (table === null) return null
	const id = EXPAND_DIALOG_ID
	return [
		DialogHeader(h, "dialog", table.filter === undefined ? "pb-3" : "gap-3 pb-3").children(
			VStack(h, { gap: "1", className: "pe-8" }).children(
				DialogTitle(h, "dialog", id, "text-base").children(table.title),
				DialogDescription(h, "dialog", id).children(table.hint),
			),
			table.filter === undefined ? [] : [HStack(h, { justify: "end" }).children(table.filter)],
		),
		h.div.class("@container/panel").children(table.table),
	]
}

const contentOf = (h: H, model: Model, timeZone: string): ReadonlyArray<View.Content<Message>> => {
	const panelId = model.expandedPanel
	if (panelId === null) return []
	return breakdownContent(h, model, panelId) ?? cardContent(h, model, panelId, timeZone) ?? []
}

/** The dialog, open while a card is expanded; its portal draws while open or closing. */
export const ExpandDialog = (h: H, model: Model, timeZone: string) =>
	Dialog(h, {
		key: EXPAND_DIALOG_ID,
		props: {
			id: EXPAND_DIALOG_ID,
			kind: "dialog",
			open: model.expandedPanel !== null,
			hasTrigger: false,
		},
		onEmit: {
			RequestedClose: () => Message.ClosedExpandDialog(),
			RequestedOpen: () => undefined,
		},
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: dialogClass(isSearchPanel(model.expandedPanel)),
				hasDescription: true,
			})?.children(...contentOf(h, model, timeZone)) ?? View.text(""),
	})
