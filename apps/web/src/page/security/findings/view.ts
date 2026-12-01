import type { SecurityFindingEntry, SecurityFindingSourceSummary } from "@maple/domain/http"
import type { SecuritySeverity } from "@maple/domain/mcp-outputs"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import * as Keyed from "@maple/views/data/keyed"
import { Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription, alertTitle } from "@maple/views/ui/alert"
import { button } from "@maple/views/ui/button"
import { compactSearchInput } from "@maple/views/ui/compact-search-input"
import { badge } from "@maple/views/ui/display"
import {
	empty,
	emptyDescription,
	emptyFrameClass,
	emptyHeader,
	emptyMedia,
	emptyTitle,
} from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { icon, type IconName } from "@maple/views/ui/icon"
import { listFooter } from "@maple/views/ui/list-footer"
import { nativeOption, nativeSelect } from "@maple/views/ui/native-select"
import { panel } from "@maple/views/ui/panel"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import { vstack } from "@maple/views/ui/stack"
import { table, tableBody, tableCell, tableHead, tableHeader, tableRow } from "@maple/views/ui/table"
import { textLink } from "@maple/views/ui/text-link"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { typography, typographyClass } from "@maple/views/ui/typography"
import type { PageViewInputs } from "../../contract"
import { panelToolbar } from "../../kit/panel-toolbar"
import { relativeTime } from "../../kit/relative-time"
import { securityLayout, securityRailFlags, WIDE_COLUMN } from "../kit/layout"
import { placeholderRows, securitySeverityBadge } from "../kit/parts"
import {
	findingsOf,
	isFiltered,
	linkHref,
	nextOffsetOf,
	notSetUpOf,
	rowKeyOf,
	screenOf,
	SEVERITY_FLOOR_LABEL,
	SEVERITY_FLOORS,
	SOURCE_LABEL,
	sourceNames,
	sourceOptionLabel,
	SOURCES,
	STATUS_FILTERS,
	STATUS_LABEL,
	statusFilterLabel,
	statusOf,
	unreadOf,
} from "./derive"
import { type FindingsPage, Message, type Model, type SelectFilter } from "./model"

type H = HtmlBuilder<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** Any source's severity in the Security hub's badge; one with no score reads as "Unrated". */
const severityBadge = (h: H, severity: SecuritySeverity): Html =>
	severity === "unknown" ? badge(h, { variant: "muted" }, ["Unrated"]) : securitySeverityBadge(h, severity)

const emptyState = (h: H, iconName: IconName, title: string, description: string): Html =>
	empty(
		h,
		[
			emptyHeader(h, [
				emptyMedia(h, { variant: "icon" }, [icon(h, iconName)]),
				emptyTitle(h, [title]),
				emptyDescription(h, [description]),
			]),
		],
		emptyFrameClass("dashed"),
	)

const forbidden = (h: H): Html =>
	emptyState(
		h,
		"LockIcon",
		"Security is visible to org admins and engineers only",
		"Findings name your repositories, services, cloud resources and devices, so only admins and engineers can open Security. Ask an admin of this organization for access.",
	)

const disabled = (h: H): Html =>
	emptyState(
		h,
		"ShieldIcon",
		"All findings is not enabled for this organization",
		"Each source's findings are still on its own page in the rail.",
	)

const filterSelect = (
	h: H,
	filter: SelectFilter,
	name: string,
	value: string,
	options: ReadonlyArray<readonly [string, string]>,
): Html =>
	nativeSelect(
		h,
		{
			size: "sm",
			value,
			attributes: [
				h.AriaLabel(name),
				h.OnChange((next) => Message.ChangedFilter({ filter, value: next })),
			],
		},
		Arr.map(options, ([option, label]) => nativeOption(option, label)),
	)

const toolbar = (h: H, model: Model, sources: ReadonlyArray<SecurityFindingSourceSummary>): Html =>
	panelToolbar(h, [
		filterSelect(h, "source", "Source", model.search.source ?? "", [
			["", "All sources"],
			...Arr.map(SOURCES, (source) => [source, sourceOptionLabel(source, sources)] as const),
		]),
		filterSelect(h, "severity", "Severity", model.search.severity ?? "", [
			["", "All severities"],
			...Arr.map(SEVERITY_FLOORS, (floor) => [floor, SEVERITY_FLOOR_LABEL[floor]] as const),
		]),
		filterSelect(
			h,
			"status",
			"Status",
			statusOf(model.search),
			Arr.map(STATUS_FILTERS, (status) => [status, statusFilterLabel(status)] as const),
		),
		compactSearchInput(h, {
			value: model.searchText,
			placeholder: "Search findings",
			ariaLabel: "Search findings",
			onInput: (value) => Message.ChangedSearchText({ value }),
			onClear: Message.ClearedSearch(),
			onEnter: Message.SubmittedSearch(),
			className: "w-64",
		}),
		...(isFiltered(model.search)
			? [
					button(
						h,
						{
							variant: "ghost",
							size: "sm",
							attributes: [h.OnClick(Message.ClickedClearFilters())],
						},
						["Clear filters"],
					),
				]
			: []),
	])

const firstSeenCell = (h: H, entry: SecurityFindingEntry, clock: Clock): Html =>
	entry.firstSeenAt === null
		? typography(h, { size: "xs", tone: "muted" }, ["Not tracked"])
		: relativeTime(h, {
				value: entry.firstSeenAt,
				...clock,
				variant: "short",
				className: typographyClass({ size: "xs", tone: "muted", className: "whitespace-nowrap" }),
			})

const findingRow = (h: H, entry: SecurityFindingEntry, clock: Clock): Html => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	return tableRow(
		h,
		[
			tableCell(h, [severityBadge(h, entry.severity)], "w-24"),
			tableCell(
				h,
				[
					vstack(h, { shrink: true }, [
						typography(h, { weight: "medium", truncate: true, as: "div" }, [
							textLink(
								h,
								{ href: linkHref(entry), tone: "inherit", className: "block truncate" },
								[entry.title],
							),
						]),
						truncatedText(h, { text: entry.detail, tooltip: "overflow", className: small }),
						// A phone has no Source or Resource column: both ride under the title.
						truncatedText(h, {
							text: `${SOURCE_LABEL[entry.source]} · ${entry.resource}`,
							mono: true,
							className: `${small} sm:hidden`,
						}),
					]),
				],
				"max-w-44 sm:max-w-96",
			),
			tableCell(
				h,
				[typography(h, { size: "xs" }, [SOURCE_LABEL[entry.source]])],
				`w-28 ${WIDE_COLUMN}`,
			),
			tableCell(
				h,
				[
					truncatedText(h, {
						text: entry.resource,
						mono: true,
						tooltip: "overflow",
						className: typographyClass({ size: "xs" }),
					}),
				],
				`max-w-56 ${WIDE_COLUMN}`,
			),
			tableCell(h, [firstSeenCell(h, entry, clock)], `w-28 ${WIDE_COLUMN}`),
			tableCell(h, [typography(h, { size: "xs" }, [STATUS_LABEL[entry.status]])], "w-28"),
		],
		undefined,
		[h.Key(rowKeyOf(entry))],
	)
}

const findingsTable = (h: H, findings: ReadonlyArray<SecurityFindingEntry>, clock: Clock): Html =>
	table(h, { ariaLabel: "Security findings" }, [
		tableHeader(h, [
			tableRow(h, [
				tableHead(h, ["Severity"], "w-24"),
				tableHead(h, ["Finding"]),
				tableHead(h, ["Source"], `w-28 ${WIDE_COLUMN}`),
				tableHead(h, ["Resource"], WIDE_COLUMN),
				tableHead(h, ["First seen"], `w-28 ${WIDE_COLUMN}`),
				tableHead(h, ["Status"], "w-28"),
			]),
		]),
		tableBody(
			h,
			Arr.map(findings, (entry) => findingRow(h, entry, clock)),
		),
	])

const allClear = (h: H, page: FindingsPage): Html =>
	emptyState(
		h,
		"ShieldCheckIcon",
		"No open findings",
		Arr.some(page.sources, (source) => source.state === "findings" || source.state === "clear")
			? "Every source that was read is clear."
			: "No source has anything to read yet. Set one up from its page in the rail.",
	)

const listBody = (h: H, model: Model, page: FindingsPage, clock: Clock): Html => {
	const findings = findingsOf(model) ?? []
	const isRefetching = Keyed.isInFlight(model.firstPage)
	if (findings.length === 0 && isRefetching) return placeholderRows(h, 6)
	if (findings.length === 0 && isFiltered(model.search))
		return filteredEmpty(h, {
			noun: "findings",
			description: "Try another source, severity or status, or another search.",
			onClear: Message.ClickedClearFilters(),
			className: "py-8",
		})
	if (findings.length === 0) return allClear(h, page)
	const canExtend = Keyed.canExtend(model.firstPage)
	const footer = listFooter(h, {
		shown: findings.length,
		total: page.total,
		noun: "findings",
		hasMore: canExtend && nextOffsetOf(model) !== null,
		isLoading: model.laterPages.isFetching,
		isFailed: canExtend && model.laterPages.isFailed,
		onLoadMore: Message.ClickedLoadMore(),
		className: "border-t",
	})
	return vstack(h, { className: refreshingClass(isRefetching), attributes: [h.AriaBusy(isRefetching)] }, [
		findingsTable(h, findings, clock),
		...(footer === null ? [] : [footer]),
	])
}

/** A source that could not be read: its findings are missing, which is not the same as clear. */
const unreadNotice = (h: H, source: SecurityFindingSourceSummary): Html =>
	alert(h, { variant: "warn", size: "sm" }, [
		icon(h, "CircleWarningIcon"),
		alertTitle(h, [`Couldn't read ${SOURCE_LABEL[source.source]}`]),
		alertDescription(h, [`${source.summary} Its findings are missing from this list.`]),
	])

const loadedBody = (h: H, model: Model, page: FindingsPage, clock: Clock): ReadonlyArray<Html> => {
	const notSetUp = notSetUpOf(page.sources)
	return [
		...Arr.map(unreadOf(page.sources), (source) => unreadNotice(h, source)),
		panel(h, { className: "overflow-hidden" }, [
			toolbar(h, model, page.sources),
			listBody(h, model, page, clock),
		]),
		...(notSetUp.length === 0
			? []
			: [
					typography(h, { size: "xs", tone: "muted", as: "p" }, [
						`Not set up yet: ${sourceNames(notSetUp)}. Their findings join this list once they are.`,
					]),
				]),
	]
}

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const clock = { nowMs: model.nowMs, timeZone: inputs.context.timeZone }
	const frame = (children: ReadonlyArray<Html>) =>
		securityLayout(h, { source: "findings", ...securityRailFlags(inputs.context) }, children)
	const screen = screenOf(model)
	switch (screen._tag) {
		case "Loading":
			return frame([placeholderRows(h, 6)])
		case "Forbidden":
			return frame([forbidden(h)])
		case "Disabled":
			return frame([disabled(h)])
		case "Failed":
			return frame([
				errorState(h, {
					failure: screen.failure,
					title: "Couldn't load security findings",
					onRetry: Message.ClickedRetry(),
				}),
			])
		case "Loaded":
			return frame(loadedBody(h, model, screen.page, clock))
	}
})
