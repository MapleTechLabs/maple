// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { activeFilterChips, FILTER_SECTION_LABEL } from "../../../page/analytics/filters"
import { Option, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { presenceOf } from "@maple/views/data/signal-presence"
import { AnalyticsFilterRail } from "../../kit/AnalyticsFilterRail"
import { AnalyticsMessage as Message } from "./messages"
import type { Model } from "./Parts"
import { filtersOf, searchSiteOf, tabOf } from "./reads"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"

// The page's filter rail: the kit's, with the Traffic group and the Event section.

type H = Html.H<Message>

/** The overview's breakdown cards render (not the AI tab, not the no-sessions setup state). */
export const showsBreakdownCards = (model: Model): boolean =>
	tabOf(model.search) === "overview" &&
	!(
		presenceOf(model.presence, "sessions").status === "absent" &&
		activeFilterChips(filtersOf(model.search)).length === 0
	)

// The breakdown cards show this same read's failure in full; when they are not drawn, the rail explains it.
export const filtersRail = (h: H, model: Model) =>
	AnalyticsFilterRail(h, {
		id: "analytics-filters",
		breakdowns: model.breakdowns.data,
		filters: filtersOf(model.search),
		events: Arr.map(
			Option.getOrElse(AsyncData.getData(model.events.data), () => []),
			(event) => ({ name: event.name, count: event.sessions }),
		),
		showsFailureElsewhere: showsBreakdownCards(model),
		sections: model.filterSections,
		failedFavicons: model.failedFavicons,
		onSections: (message) => Message.GotFilterSections({ message }),
		onToggle: (key, value) => Message.ToggledFilter({ key, value }),
		onChange: (key, value) => Message.ChangedFilter({ key, value }),
		traffic: { onToggle: (which, isOn) => Message.ToggledTraffic({ which, isOn }) },
		onClear: Message.ClickedClearFilters(),
		onFaviconFailed: (host) => Message.FailedFavicon({ host }),
	})

/**
 * The Search tab's rail: only the event filter applies there, as the Pages table's conversion.
 * It arrives with the tables, once the status names an imported property: until then there is
 * nothing to filter, and a rail that flashes in and out moves the whole page.
 */
export const searchEventRail = (h: H, model: Model): View.Content<Message> | undefined => {
	const status = Option.getOrUndefined(AsyncData.getData(model.searchStatus.data))
	const site = searchSiteOf(model.search, status)
	if (site === undefined || site.watermarkDate === null) return undefined
	const eventName = filtersOf(model.search).eventName
	// No Search panel shows this read, so the rail carries its failure and the retry.
	if (AsyncData.isFailure(model.events.data))
		return Option.match(AsyncData.getError(model.events.data), {
			onNone: () => FilterSidebarEmpty(h),
			onSome: (failure) => FilterSidebarError(h, failure, Message.ClickedRetryEvents()),
		})
	const events = Option.getOrElse(AsyncData.getData(model.events.data), () => [])
	if (events.length === 0 && eventName === undefined)
		return AsyncData.isLoading(model.events.data) ? FilterSidebarLoading(h, 1) : FilterSidebarEmpty(h)
	return FilterSidebarFrame(h, { isWaiting: AsyncData.isRefreshing(model.events.data) }).children(
		FilterSidebarHeader(
			h,
			eventName === undefined
				? {}
				: { onClear: Message.ChangedFilter({ key: "eventName", value: undefined }) },
		),
		FilterSidebarBody(h, "analytics-search-filters", [
			FilterSection(h, {
				title: FILTER_SECTION_LABEL.eventName,
				options: Arr.map(events, (event) => ({ name: event.name, count: event.sessions })),
				selected: eventName === undefined ? [] : [eventName],
				isSearchable: true,
				sections: model.filterSections,
				toSectionsMessage: (message) => Message.GotFilterSections({ message }),
				onToggle: (name) => Message.ToggledFilter({ key: "eventName", value: name }),
			}),
		]),
	)
}
