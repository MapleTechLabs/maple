/** `/security/cloud` and `/security/cloud/finding` (Effect UI) as one page: the findings list and one finding. */
import { CLOUD_FINDING_SOURCES, cloudFindingProvider } from "@maple/domain/cloud-security"
import type { View } from "effect/ui"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SecurityCloudFindingSearch, SecurityCloudSearch } from "../../../route/search"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { appRequestsLayer, CloseRailSheet, Navigate } from "../../../app-requests"
import { reportBreadcrumbs, reportRails } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { railSheetsOf } from "../../../kit/DashboardPage"
import {
	CloudOverview,
	GetCloudFinding,
	ListCloudFindings,
	ReadCloudClock,
} from "../../../queries/security-cloud"
import { PlaceholderRows } from "../Parts"
import { SECURITY_RAIL, SecurityLayout } from "../SecurityLayout"
import { breadcrumbsOf as securityCrumbs, securityRailFlags } from "../sources"
import {
	deliveryOf,
	detailQueryOf,
	isFiltered,
	isReady,
	isTelemetryMatched,
	listHref,
	type Overview,
	PROVIDER_LABEL,
	SEARCH_MAX_LENGTH,
	type Search,
	serviceNoticesOf,
	setupOf,
	sourceTitle,
} from "./derive"
import { CloudMessage as Msg, RetryCloud, type SelectFilter } from "./messages"
import { detailBody } from "./view-detail"
import { type Clock, FindingsTable, SeverityRail, Toolbar } from "./view-list"
import { allClear, awaitingFirstRead, pendingSetupNotices, serviceNotices, setupState } from "./view-setup"

export const CloudProps = nativePageProps({
	screen: Schema.Literals(["list", "finding"]),
	search: SecurityCloudSearch,
	findingSearch: SecurityCloudFindingSearch,
})
type CloudProps = typeof CloudProps.Type

export const CloudModel = Schema.Struct({
	/** The search box as typed, against the applied search it was typed over; null shows the applied one. */
	searchDraft: Schema.NullOr(Schema.Struct({ text: Schema.String, over: Schema.String })),
})
export type CloudModel = typeof CloudModel.Type

const CloudDef = Html.component({
	name: "SecurityCloudPage",
	props: CloudProps,
	model: CloudModel,
	message: Msg,
	queries: {
		clock: { query: ReadCloudClock, args: ({ props }) => ({ orgId: props.context.orgId }) },
		overview: { query: CloudOverview, args: ({ props }) => ({ orgId: props.context.orgId }) },
		findings: {
			query: ListCloudFindings,
			args: ({ props }) =>
				props.screen === "list" ? { orgId: props.context.orgId, search: props.search } : undefined,
		},
		detail: {
			query: GetCloudFinding,
			args: ({ props }) => {
				const query = props.screen === "finding" ? detailQueryOf(props.findingSearch) : null
				return query === null ? undefined : { orgId: props.context.orgId, query }
			},
		},
	},
})

type Impl = Parameters<typeof CloudDef.make>[0]
type Queries = Parameters<Parameters<typeof CloudDef.view>[0]>[0]["queries"]

/** A draft survives only while the applied search is the one it was typed over. */
const searchTextOf = (model: CloudModel, search: Search): string =>
	model.searchDraft !== null && model.searchDraft.over === (search.q ?? "")
		? model.searchDraft.text
		: (search.q ?? "")

const navigate = (search: Search) => Navigate.make({ url: listHref(search), isReplace: false })

/** `search` with one filter set, or dropped when the value is empty. */
const withFilter = (search: Search, filter: keyof Search, value: string): Search => {
	const { [filter]: _dropped, ...rest } = search
	return value === "" ? rest : { ...rest, [filter]: value }
}

/** A source, account or region belongs to one cloud, so picking a cloud starts those over. */
const withPickedFilter = (search: Search, filter: SelectFilter, value: string): Search => {
	const next = withFilter(search, FILTER_KEY[filter], value)
	if (filter !== "provider" || value === "") return next
	const { source: _source, account: _account, region: _region, ...rest } = next
	return rest
}

const FILTER_KEY = {
	status: "status",
	severity: "severity",
	provider: "provider",
	source: "source",
	account: "account",
	region: "region",
} as const satisfies Record<SelectFilter, keyof Search>

const canLoadMore = (findings: Queries["findings"]): boolean =>
	AsyncResult.isSuccess(findings) &&
	!findings.waiting &&
	(findings.value.more._tag === "Available" || findings.value.more._tag === "Failed")

/** `Security › Cloud`, then the finding's title on its detail. */
const breadcrumbs = (props: CloudProps, queries: Queries): ReadonlyArray<BreadcrumbEntry> => {
	if (props.screen === "list") return securityCrumbs("cloud")
	const [security] = securityCrumbs("cloud")
	const title = AsyncResult.isSuccess(queries.detail) ? queries.detail.value.finding.title : "Finding"
	return [
		...(security === undefined ? [] : [security]),
		{ label: "Cloud", href: listHref() },
		{ label: title },
	]
}

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryCloud.make({})),
	ClickedLoadMore: ($) => (canLoadMore($.queries.findings) ? $.loadMore("findings") : $.model),
	// A filter applies what the URL holds; an unsubmitted draft goes back to the applied search.
	ChangedFilter: ($, { filter, value }) =>
		$.evolve({ searchDraft: null }).run(navigate(withPickedFilter($.props.search, filter, value))),
	ChangedSearchText: ($, { value }) =>
		$.evolve({ searchDraft: { text: value, over: $.props.search.q ?? "" } }),
	SubmittedSearch: ($) =>
		$.run(
			navigate(
				withFilter(
					$.props.search,
					"q",
					Str.slice(0, SEARCH_MAX_LENGTH)(Str.trim(searchTextOf($.model, $.props.search))),
				),
			),
		),
	ClearedSearch: ($) =>
		$.props.search.q === undefined
			? $.evolve({ searchDraft: null })
			: $.evolve({ searchDraft: null }).run(navigate(withFilter($.props.search, "q", ""))),
	ClickedClearFilters: ($) => $.evolve({ searchDraft: null }).run(navigate({})),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}

const ListBody = (
	h: Html.H<Msg>,
	search: Search,
	findings: Queries["findings"],
	overview: Overview,
	clock: Clock,
) => {
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load cloud findings",
			onRetry: Msg.ClickedRetry(),
			className: "border-0",
		})
	return AsyncResult.matchWithError(findings, {
		onInitial: () => PlaceholderRows(h, 6),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value, waiting }) => {
			const rows = value.items
			if (rows.length === 0 && waiting) return PlaceholderRows(h, 6)
			// No service read yet: an empty list is neither an all clear nor a filter that matched nothing.
			if (rows.length === 0 && overview.services.length === 0) return awaitingFirstRead(h)
			if (rows.length === 0 && isFiltered(search))
				return FilteredEmpty(h, {
					noun: "findings",
					description: "Try another severity, source or region, or another search.",
					onClear: Msg.ClickedClearFilters(),
					className: "py-8",
				})
			if (rows.length === 0) {
				const setup = setupOf(overview)
				return allClear(
					h,
					Arr.some(serviceNoticesOf(overview), (notice) => notice.state !== "not_enabled"),
					Arr.filter(
						CLOUD_FINDING_SOURCES,
						(source) => setup[cloudFindingProvider(source)] === "Ready",
					),
				)
			}
			const footer = ListFooter(h, {
				shown: rows.length,
				noun: "findings",
				hasMore: !waiting && value.more._tag !== "End",
				isLoading: value.more._tag === "Loading",
				isFailed: !waiting && value.more._tag === "Failed",
				onLoadMore: Msg.ClickedLoadMore(),
				className: "border-t",
			})
			const isMatched = isTelemetryMatched(value.pages)
			return VStack(h, { className: refreshingClass(waiting) })
				.attr("aria-busy", waiting ? "true" : "false")
				.children(
					FindingsTable(h, rows, clock, isMatched),
					...(footer === null ? [] : [footer]),
					...(isMatched
						? []
						: [
								Typography(h, {
									size: "xs",
									tone: "muted",
									as: "p",
									className: "border-t px-4 py-2",
								}).children(
									"Telemetry could not be fully read just now, so affected services may be missing.",
								),
							]),
				)
		},
	})
}

/** How findings reach Maple, under the list: live for the services whose events arrive, polled otherwise. */
const deliveryNote = (
	h: Html.H<Msg>,
	delivery: ReturnType<typeof deliveryOf>,
): ReadonlyArray<View.Content<Msg>> => {
	if (delivery === null) return []
	const clouds = Arr.join(
		Arr.map(delivery.providers, (provider) => PROVIDER_LABEL[provider]),
		" or ",
	)
	const hasAws = Arr.contains(delivery.providers, "aws")
	const text =
		delivery.live.length === 0
			? `Checked every five minutes, and live once ${clouds} sends a finding event.${hasAws ? " A connection set up before live updates needs its AWS setup script run again." : ""}`
			: delivery.allLive
				? `Live: findings arrive as ${clouds} reports them.`
				: `Live for ${Arr.join(Arr.map(delivery.live, sourceTitle), ", ")}: their findings arrive as they are reported. The other enabled services are checked every five minutes.`
	return [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(text)]
}

const listScreen = (
	h: Html.H<Msg>,
	model: CloudModel,
	props: CloudProps,
	queries: Queries,
	overview: Overview,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> => {
	const setup = setupOf(overview)
	if (!isReady(setup)) return [setupState(h, setup)]
	return [
		...pendingSetupNotices(h, setup),
		...serviceNotices(h, serviceNoticesOf(overview)),
		SeverityRail(h, props.search, overview),
		Panel(h, { className: "overflow-hidden" }).children(
			Toolbar(h, props.search, searchTextOf(model, props.search), overview),
			ListBody(h, props.search, queries.findings, overview, clock),
		),
		...deliveryNote(h, deliveryOf(overview, clock.nowMs)),
	]
}

const view: Impl["view"] = (h, model) => {
	const { props, queries } = h
	const clock: Clock = {
		nowMs: AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0,
		timeZone: props.context.timeZone,
	}
	const frame = (children: ReadonlyArray<View.Content<Msg>>) =>
		SecurityLayout(
			h,
			{
				...securityRailFlags(props.context),
				source: "cloud",
				rails: railSheetsOf(props, Msg.ClosedRailSheet()),
			},
			children,
		)
	const failure = AsyncResult.matchWithError(queries.overview, {
		onInitial: () => null,
		onSuccess: () => null,
		onError: (error): LoadFailure | null => error,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
	})
	if (failure !== null)
		return frame([
			ErrorState(h, { failure, title: "Couldn't load cloud security", onRetry: Msg.ClickedRetry() }),
		])
	if (!AsyncResult.isSuccess(queries.overview)) return frame([PlaceholderRows(h, 6)])
	const overview = queries.overview.value
	return frame(
		props.screen === "list"
			? listScreen(h, model, props, queries, overview, clock)
			: detailBody(h, props.findingSearch, queries.detail, clock),
	)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs(breadcrumbs($.props, $.queries)),
	reportRails(SECURITY_RAIL),
]

/** The page entered with `seed` over its entry Model. */
export const seededCloudPage = (seed: Partial<CloudModel> = {}) =>
	CloudDef.make({ init: ($) => $.set({ searchDraft: null, ...seed }), update, subscriptions, view })

export const CloudPageNoDeps = seededCloudPage()

/** The page with its reads. */
export const CloudPage = CloudPageNoDeps.pipe(
	Component.provide([
		ReadCloudClock.layer,
		CloudOverview.layer,
		ListCloudFindings.layer,
		GetCloudFinding.layer,
		RetryCloud.layer,
		...appRequestsLayer,
	]),
)
