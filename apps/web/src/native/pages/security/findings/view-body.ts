// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** All findings' screens and list body (Effect UI), as `page/security/findings/view`. */
import type { SecurityFindingEntry, SecurityFindingSourceSummary, SecurityFindingsListResponse } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty"
import type { IconName } from "@maple/views/ui/icon"
import { Array as Arr } from "effect"
import { PlaceholderRows } from "../Parts"
import { isFiltered, notSetUpOf, SOURCE_LABEL, sourceNames, unreadOf } from "./derive"
import { FindingsMessage as Msg } from "./messages"
import { FindingsTable, type FindingsView, Toolbar } from "./view-list"

type H = Html.H<Msg>

const EmptyState = (h: H, iconName: IconName, title: string, description: string) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, iconName)),
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(description),
		),
	)

export const Forbidden = (h: H) =>
	EmptyState(
		h,
		"LockIcon",
		"Security is visible to org admins and engineers only",
		"Findings name your repositories, services, cloud resources and devices, so only admins and engineers can open Security. Ask an admin of this organization for access.",
	)

export const Disabled = (h: H) =>
	EmptyState(
		h,
		"ShieldIcon",
		"All findings is not enabled for this organization",
		"Each source's findings are still on its own page in the rail.",
	)

const AllClear = (h: H, page: SecurityFindingsListResponse) =>
	EmptyState(
		h,
		"ShieldCheckIcon",
		"No open findings",
		Arr.some(page.sources, (source) => source.state === "findings" || source.state === "clear")
			? "Every source that was read is clear."
			: "No source has anything to read yet. Set one up from its page in the rail.",
	)

/** The list as the infinite query holds it: its rows, whether it is reading again, and its next page. */
export type ListState = Readonly<{
	findings: ReadonlyArray<SecurityFindingEntry>
	isRefetching: boolean
	more: "Available" | "Loading" | "Failed" | "End"
}>

const ListBody = (h: H, view: FindingsView, page: SecurityFindingsListResponse, list: ListState) => {
	const { findings, isRefetching } = list
	if (findings.length === 0 && isRefetching) return PlaceholderRows(h, 6)
	if (findings.length === 0 && isFiltered(view.search))
		return FilteredEmpty(h, {
			noun: "findings",
			description: "Try another source, severity or status, or another search.",
			onClear: Msg.ClickedClearFilters(),
			className: "py-8",
		})
	if (findings.length === 0) return AllClear(h, page)
	const footer = ListFooter(h, {
		shown: findings.length,
		total: page.total,
		noun: "findings",
		hasMore: !isRefetching && list.more !== "End",
		isLoading: list.more === "Loading",
		isFailed: !isRefetching && list.more === "Failed",
		onLoadMore: Msg.ClickedLoadMore(),
		className: "border-t",
	})
	return VStack(h, { className: refreshingClass(isRefetching) })
		.attr("aria-busy", isRefetching ? "true" : "false")
		.children(FindingsTable(h, view, findings), footer)
}

/** A source that could not be read: its findings are missing, which is not the same as clear. */
const UnreadNotice = (h: H, source: SecurityFindingSourceSummary) =>
	Alert(h, { variant: "warn", size: "sm" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children(`Couldn't read ${SOURCE_LABEL[source.source]}`),
		AlertDescription(h).children(`${source.summary} Its findings are missing from this list.`),
	)

export const LoadedBody = (
	h: H,
	view: FindingsView,
	page: SecurityFindingsListResponse,
	list: ListState,
): ReadonlyArray<View.Content<Msg>> => {
	const notSetUp = notSetUpOf(page.sources)
	return [
		...Arr.map(unreadOf(page.sources), (source) => UnreadNotice(h, source)),
		Panel(h, { className: "overflow-hidden" }).children(
			Toolbar(h, view, page.sources),
			ListBody(h, view, page, list),
		),
		notSetUp.length === 0
			? null
			: Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					`Not set up yet: ${sourceNames(notSetUp)}. Their findings join this list once they are.`,
				),
	]
}
