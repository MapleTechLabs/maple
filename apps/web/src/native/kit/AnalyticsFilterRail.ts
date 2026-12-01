// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { WEB_ANALYTICS_UNSET } from "@maple/domain/query-engine"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import {
	type FilterOption,
	FilterSection,
	SingleCheckboxFilter,
} from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarDivider,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarGroupLabel,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncData } from "foldkit"
import {
	type AnalyticsFilterKey,
	type AnalyticsFilters,
	FILTER_SECTION_LABEL,
	hasActiveFilters,
	trafficIncludes,
} from "../../page/analytics/filters"
import { countryLabel, languageLabel, referrerLabel, utmLabel } from "../../page/analytics/labels"
import { type Breakdowns, isHostLike } from "../../page/kit/analytics-filter-rail"
import { browserIconFor, deviceIconFor } from "../../page/replays/kit/sessions-parts"

// The session-dimension filter rail (Effect UI), as `page/kit/analytics-filter-rail`: its options
// from `getWebAnalyticsBreakdowns`, every filter one value in the page's URL.

export { Breakdowns } from "../../page/kit/analytics-filter-rail"

const ICON_BOX = "size-4 shrink-0"

const faviconUrl = (host: string): string => `https://favicon.maple.dev/?url=${encodeURIComponent(host)}`

/** The site's icon, or its reserved box once the image failed. */
export const Favicon = <M>(
	h: Html.H<M>,
	options: Readonly<{ failed: ReadonlyArray<string>; onFailed: (host: string) => M }>,
	host: string,
	className?: string,
) =>
	Arr.contains(options.failed, host)
		? h.span.attrs({ class: cn(ICON_BOX, className), "aria-hidden": "true" })
		: h.img
				.attrs({
					src: faviconUrl(host),
					alt: "",
					"aria-hidden": "true",
					loading: "lazy",
					decoding: "async",
					referrerpolicy: "no-referrer",
					class: cn(ICON_BOX, "rounded-xs object-contain", className),
				})
				.on("error", options.onFailed(host))

export type AnalyticsFilterRailOptions<M> = Readonly<{
	/** The sidebar body's scroll slot, unique per page. */
	id: string
	breakdowns: AsyncData.AsyncData<Breakdowns, LoadFailure>
	filters: AnalyticsFilters
	/** The Event section's options; without them the section is left out. */
	events?: ReadonlyArray<FilterOption> | undefined
	/** The Humans/Bots group; product events have no bot split, so that page leaves it out. */
	traffic?: Readonly<{ onToggle: (which: "humans" | "bots", isOn: boolean) => M }> | undefined
	/** The page already shows this read's failure in full; the rail only points at it. */
	showsFailureElsewhere: boolean
	sections: FilterSectionsModel
	failedFavicons: ReadonlyArray<string>
	onSections: (message: FilterSectionsMessage) => M
	onToggle: (key: AnalyticsFilterKey, value: string) => M
	onChange: (key: AnalyticsFilterKey, value: string | undefined) => M
	onClear: M
	onFaviconFailed: (host: string) => M
}>

type SectionExtra<M> = Readonly<{
	isSearchable?: boolean
	getOptionLabel?: (name: string) => string
	getOptionIcon?: (name: string) => IconName
	renderOptionIcon?: (name: string) => View.Content<M> | undefined
}>

const LoadedRail = <M>(h: Html.H<M>, options: AnalyticsFilterRailOptions<M>, breakdowns: Breakdowns) => {
	const { filters } = options
	const canClear = hasActiveFilters(filters)
	const isEmpty = Arr.every(Rec.values(breakdowns), (rows) => rows.length === 0)
	if (!canClear && isEmpty) return FilterSidebarEmpty(h)
	const icons = { failed: options.failedFavicons, onFailed: options.onFaviconFailed }
	const hostIcon = (name: string) => Favicon(h, icons, name, "size-3.5")
	const section = (
		key: AnalyticsFilterKey,
		items: ReadonlyArray<FilterOption>,
		extra: SectionExtra<M> = {},
	) => {
		const value = filters[key]
		return FilterSection(h, {
			title: FILTER_SECTION_LABEL[key],
			options: items,
			selected: value === undefined ? [] : [value],
			isSearchable: extra.isSearchable ?? true,
			getOptionLabel: extra.getOptionLabel,
			getOptionIcon: extra.getOptionIcon,
			renderOptionIcon: extra.renderOptionIcon,
			sections: options.sections,
			toSectionsMessage: options.onSections,
			onToggle: (name) => options.onToggle(key, name),
		})
	}
	const checkboxGroup = <const C extends View.Children<M>>(title: string, children: C) =>
		h.div.class("pb-3").children(FilterSidebarGroupLabel(h, title), children)
	const visitorType = (value: "new" | "returning", title: string) =>
		SingleCheckboxFilter(h, {
			title,
			isChecked: filters.visitorType === value,
			onToggle: options.onChange("visitorType", filters.visitorType === value ? undefined : value),
		})
	const trafficToggle = (
		onToggle: (which: "humans" | "bots", isOn: boolean) => M,
		which: "humans" | "bots",
		title: string,
	) =>
		SingleCheckboxFilter(h, {
			title,
			isChecked: trafficIncludes(filters.traffic, which),
			onToggle: onToggle(which, !trafficIncludes(filters.traffic, which)),
		})
	const { events, traffic } = options
	return FilterSidebarFrame(h, { isWaiting: AsyncData.isRefreshing(options.breakdowns) }).children(
		FilterSidebarHeader(h, canClear ? { onClear: options.onClear } : {}),
		FilterSidebarBody(h, options.id, [
			traffic !== undefined &&
				checkboxGroup(FILTER_SECTION_LABEL.traffic, [
					trafficToggle(traffic.onToggle, "humans", "Humans"),
					trafficToggle(traffic.onToggle, "bots", "Bots"),
				]),
			traffic !== undefined && FilterSidebarDivider(h),
			section("host", breakdowns.hosts, { renderOptionIcon: hostIcon }),
			section("pagePath", breakdowns.entryPaths),
			events !== undefined &&
				(events.length > 0 || filters.eventName !== undefined) &&
				section("eventName", events),
			FilterSidebarDivider(h),
			section("referrerHost", breakdowns.referrerHosts, {
				getOptionLabel: referrerLabel,
				renderOptionIcon: (name) =>
					name === WEB_ANALYTICS_UNSET
						? Icon(h, "ArrowThroughLineRightIcon", {
								className: "size-3.5 shrink-0 text-foreground",
							})
						: hostIcon(name),
			}),
			section("utmSource", breakdowns.utmSources, {
				getOptionLabel: utmLabel,
				renderOptionIcon: (name) => (isHostLike(name) ? hostIcon(name) : undefined),
			}),
			section("utmMedium", breakdowns.utmMediums, { isSearchable: false, getOptionLabel: utmLabel }),
			section("utmCampaign", breakdowns.utmCampaigns, { getOptionLabel: utmLabel }),
			FilterSidebarDivider(h),
			checkboxGroup(FILTER_SECTION_LABEL.visitorType, [
				visitorType("new", "New"),
				visitorType("returning", "Returning"),
			]),
			section("country", breakdowns.countries, { getOptionLabel: countryLabel }),
			section("language", breakdowns.languages, { getOptionLabel: languageLabel }),
			FilterSidebarDivider(h),
			section("deviceType", breakdowns.deviceTypes, {
				isSearchable: false,
				getOptionIcon: deviceIconFor,
			}),
			section("browserName", breakdowns.browsers, {
				isSearchable: false,
				getOptionIcon: browserIconFor,
			}),
			section("osName", breakdowns.operatingSystems, { isSearchable: false }),
		]),
	)
}

/** Loading rows, the read's failure, or a section per session dimension. */
export const AnalyticsFilterRail = <M>(h: Html.H<M>, options: AnalyticsFilterRailOptions<M>) =>
	AsyncData.matchData(options.breakdowns, {
		onEmpty: () => FilterSidebarLoading(h, 6),
		onFailure: (failure) =>
			FilterSidebarError(h, failure, undefined, options.showsFailureElsewhere ? failure : undefined),
		onData: (breakdowns) => LoadedRail(h, options, breakdowns),
	})
