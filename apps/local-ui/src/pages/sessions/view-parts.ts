/** One session's card in the Local list, and the list's filter rail. */
import type { Html } from "effect/ui/html"
import { getServiceColor } from "@maple/ui/lib/colors"
import { shortId } from "@maple/ui/lib/ids"
import { initialsFrom } from "@maple/ui/lib/initials"
import { nonZeroOr } from "@maple/ui/lib/number"
import { gradientFor, hostFromUrl, isMobileDevice } from "@maple/ui/lib/replay"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { toLoadFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ErrorCountPill } from "@maple/views/kit/ErrorCountPill"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection, SingleCheckboxFilter } from "@maple/views/kit/filters/FilterSection"
import { FilterSidebarBody, FilterSidebarHeader } from "@maple/views/kit/filters/FilterSidebar"
import type { FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, DateTime, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isLocalSessionLive, localSessionDurationMs } from "../../lib/session-liveness"
import type { SessionFilters } from "./fetch"
import type { TimeFormat } from "../../lib/local-time"
import { FilterRailFrame } from "../../kit/Placeholders"
import { type FacetParam, LocalSessionsMessage, type SessionFacets, type SessionRow } from "./def"

type H = Html.H<LocalSessionsMessage>

const Stat = (h: H, name: IconName, value: number, title: string) =>
	HStack(h, { as: "span", inline: true, gap: "1", className: "tabular-nums" })
		.attr("title", title)
		.children(Icon(h, name, { className: "size-3.5" }), String(value))

const PlayGlyph = (h: H) =>
	h.svg
		.attrs({ viewBox: "0 0 24 24", class: "size-3.5 translate-x-px fill-current", "aria-hidden": "true" })
		.children(h.path.attrs({ d: "M8 5v14l11-7z" }))

const Identity = (h: H, session: SessionRow, label: string, isActive: boolean) =>
	h.div.class("min-w-0 flex-1").children(
		HStack(h, { gap: "2" }).children(
			Typography(h, {
				size: "sm",
				weight: "medium",
				truncate: true,
				className: "max-w-[16rem]",
			}).children(label),
			StatusDot(h, { tone: isActive ? "ok" : "neutral" }).attr("title", isActive ? "active" : "ended"),
			Typography(h, { size: "xs", tone: "muted", mono: true }).children(
				shortId(session.sessionId, "session", { length: 8 }),
				" ·",
				" ",
				formatSessionDuration(localSessionDurationMs(session)),
			),
		),
		HStack(h, { gap: "3", className: "mt-1 text-xs text-muted-foreground" }).children(
			HStack(h, { as: "span", gap: "1.5", shrink: true }).children(
				Icon(h, "GlobeIcon", { className: "size-3.5 shrink-0" }),
				Typography(h, { truncate: true, className: "max-w-[18rem]" }).children(
					hostFromUrl(session.urlInitial),
				),
			),
			h.span.class("hidden items-center gap-1.5 sm:flex").children(
				Icon(h, isMobileDevice(session.deviceType) ? "MobileIcon" : "ComputerIcon", {
					className: "size-3.5 shrink-0",
				}),
				Typography(h, { truncate: true }).children(
					session.browserName || "Unknown",
					session.osName ? ` · ${session.osName}` : null,
				),
			),
		),
	)

const Counts = (h: H, session: SessionRow) =>
	HStack(h, { gap: "2.5", className: "shrink-0 text-xs text-muted-foreground" }).children(
		Stat(h, "PulseIcon", session.clickCount, "clicks"),
		Stat(h, "EyeIcon", nonZeroOr(session.pageViews, 1), "page views"),
		session.traceCount > 0 &&
			Badge(h, { pill: true, variant: "live", className: "tabular-nums" }).children(
				String(session.traceCount),
				" trace",
				session.traceCount === 1 ? "" : "s",
			),
		session.errorCount > 0 &&
			ErrorCountPill(h, {
				count: session.errorCount,
				noun: null,
				iconName: "CircleWarningIcon",
				size: "default",
			}),
	)

export const SessionCard = (
	h: H,
	session: SessionRow,
	href: string,
	nowMs: number,
	timeFormat: TimeFormat,
) => {
	const label = session.userName || session.userEmail || session.userId || "Anonymous"
	const isActive = isLocalSessionLive(session, nowMs)
	return SelectableRow(h, {
		isSelected: false,
		href,
		className:
			"group flex w-full items-center gap-4 rounded-md border border-border bg-card px-4 py-3 text-left transition-[translate] hover:-translate-y-px active:-translate-y-px hover:border-primary-a4 active:border-primary-a4 hover:bg-surface-sunken active:bg-surface-sunken hover:shadow-raised active:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
	}).children(
		h.div
			.class(
				`grid size-10 shrink-0 place-items-center rounded-full bg-linear-to-br ${gradientFor(session.sessionId)} text-sm font-semibold text-on-fill shadow-raised`,
			)
			.children(initialsFrom(label)),
		Identity(h, session, label, isActive),
		Counts(h, session),
		HStack(h, { gap: "3", className: "shrink-0" }).children(
			HStack(h, {
				as: "span",
				inline: true,
				gap: "1.5",
				className: "whitespace-nowrap text-sm text-muted-foreground",
			}).children(
				Icon(h, "ClockIcon", { className: "size-3.5" }),
				Timestamp(h, {
					value: DateTime.toEpochMillis(session.startTime),
					format: "relative",
					nowMs,
					timeZone: timeFormat.timeZone,
					className: "cursor-pointer",
				}),
			),
			h.span
				.class(
					"grid size-7 place-items-center rounded-full bg-primary-a2 text-primary opacity-0 transition-opacity group-hover:opacity-100",
				)
				.children(PlayGlyph(h)),
		),
	)
}

/** `placeholderData: previous ?? EMPTY_FACETS`: a first load counts zero, a failure shows nothing. */
const EMPTY_FACETS: SessionFacets = { service: [], browser: [], device: [], errorCount: 0 }

type FacetOption = SessionFacets["service"][number]

/** A selected value the server-side facet branch excluded, put back at the top. */
const withSelected = (options: ReadonlyArray<FacetOption>, selected?: string): ReadonlyArray<FacetOption> =>
	selected && !Arr.some(options, (option) => option.name === selected)
		? [{ name: selected, count: 0 }, ...options]
		: options

export const SessionsRail = (
	h: H,
	facetsResult: AsyncResult.AsyncResult<SessionFacets, LoadFailure>,
	sections: FilterSectionsModel,
	filters: SessionFilters,
	hasActiveFilters: boolean,
) => {
	const facetsFailure =
		AsyncResult.isFailure(facetsResult) && Option.isNone(AsyncResult.value(facetsResult))
			? Option.getOrElse(AsyncResult.error(facetsResult), () => toLoadFailure(facetsResult.cause))
			: null
	const facets =
		facetsFailure !== null ? null : Option.getOrElse(AsyncResult.value(facetsResult), () => EMPTY_FACETS)
	const facet = (
		title: string,
		param: FacetParam,
		selected: string | undefined,
		extra: Readonly<{ isSearchable?: boolean; colorOf?: (name: string) => string }> = {},
	) =>
		FilterSection(h, {
			title,
			options: facets ? withSelected(facets[param], selected) : [],
			selected: selected ? [selected] : [],
			isSearchable: extra.isSearchable ?? false,
			colorOf: extra.colorOf,
			sections,
			toSectionsMessage: (message) => LocalSessionsMessage.GotFilterSections({ message }),
			onToggle: (name) => LocalSessionsMessage.ToggledFacetOption({ param, name }),
		})
	return FilterRailFrame(h, { isWaiting: facetsResult.waiting }).children(
		FilterSidebarHeader(
			h,
			hasActiveFilters ? { onClear: LocalSessionsMessage.ClickedClearFilters() } : {},
		),
		...FilterSidebarBody(h, "sessions-filters", [
			SingleCheckboxFilter(h, {
				title: "Has errors",
				isChecked: filters.errorsOnly,
				onToggle: LocalSessionsMessage.ToggledErrorsOnly(),
				count: facets?.errorCount,
			}),
			...(facetsFailure !== null
				? [
						ErrorState(h, {
							failure: facetsFailure,
							title: "Couldn't load filters",
							variant: "inline",
							onRetry: LocalSessionsMessage.ClickedRefresh(),
						}),
					]
				: [
						facet("Service", "service", filters.service, {
							isSearchable: true,
							colorOf: getServiceColor,
						}),
						facet("Browser", "browser", filters.browser, { isSearchable: true }),
						facet("Device", "device", filters.device),
					]),
		]),
	)
}
