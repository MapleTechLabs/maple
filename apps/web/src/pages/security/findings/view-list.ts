/** All findings' toolbar, rows and table (Effect UI), as `page/security/findings/view`. */
import type {
	SecurityFindingEntry,
	SecurityFindingOwnerOption,
	SecurityFindingPolicy,
	SecurityFindingLinearResponse,
	SecurityFindingSourceSummary,
} from "@maple/domain/http"
import type { SecuritySeverity } from "@maple/domain/security-findings"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr } from "effect"
import type { View } from "effect/ui"
import { severityOptionDot } from "../../../kit/IssueTriage"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityAllFindingsSearch } from "../../../route/search"
import { PanelToolbar } from "../../../kit/PanelToolbar"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SecuritySeverityBadge } from "../Parts"
import {
	dueRelative,
	isFiltered,
	isoDayOf,
	linkHref,
	ownerLabel,
	rowKeyOf,
	rowTicketOf,
	SEVERITY_FLOOR_LABEL,
	SEVERITY_FLOORS,
	SOURCE_LABEL,
	sourceOptionLabel,
	SOURCES,
	STATUS_FILTERS,
	STATUS_LABEL,
	statusFilterLabel,
	statusOf,
	triageOf,
} from "./derive"
import { FindingsMessage as Msg, type FindingsModel, type SelectFilter } from "./messages"

type H = Html.H<Msg>

/** What every part of the list reads: the Model, the side reads and the clock. */
export type FindingsView = Readonly<{
	model: FindingsModel
	search: SecurityAllFindingsSearch
	searchText: string
	owners: ReadonlyArray<SecurityFindingOwnerOption> | null
	policy: SecurityFindingPolicy | null
	linear: SecurityFindingLinearResponse | null
	nowMs: number
	timeZone: string
}>

/** Any source's severity in the Security hub's badge; one with no score reads as "Unrated". */
const SeverityBadge = (h: H, severity: SecuritySeverity) =>
	severity === "unknown"
		? Badge(h, { variant: "muted" }).children("Unrated")
		: SecuritySeverityBadge(h, severity)

const FilterSelect = (
	h: H,
	filter: SelectFilter,
	name: string,
	value: string,
	options: ReadonlyArray<readonly [string, string]>,
	optionIcon?: (value: string) => View.Content<Msg> | undefined,
) =>
	SelectControl(h, {
		id: `security-findings-filter-${filter}`,
		optionIcon,
		size: "sm",
		value,
		ariaLabel: name,
		entries: Arr.map(options, ([option, label]) => selectOption(option, label)),
		onChange: (next) => Msg.ChangedFilter({ filter, value: next }),
	})

export const Toolbar = (h: H, view: FindingsView, sources: ReadonlyArray<SecurityFindingSourceSummary>) => {
	const { search } = view
	return PanelToolbar(h).children(
		FilterSelect(h, "source", "Source", search.source ?? "", [
			["", "All sources"],
			...Arr.map(SOURCES, (source) => [source, sourceOptionLabel(source, sources)] as const),
		]),
		FilterSelect(
			h,
			"severity",
			"Severity",
			search.severity ?? "",
			[
				["", "All severities"],
				...Arr.map(SEVERITY_FLOORS, (floor) => [floor, SEVERITY_FLOOR_LABEL[floor]] as const),
			],
			(value) => severityOptionDot(h, value),
		),
		FilterSelect(
			h,
			"status",
			"Status",
			statusOf(search),
			Arr.map(STATUS_FILTERS, (status) => [status, statusFilterLabel(status)] as const),
		),
		FilterSelect(h, "owner", "Owner", search.owner ?? "", [
			["", "Any owner"],
			["mine", "Mine"],
			["unassigned", "Unassigned"],
			...Arr.map(view.owners ?? [], (owner) => [owner.userId, owner.name ?? owner.email] as const),
		]),
		FilterSelect(h, "overdue", "Due", search.overdue === "1" ? "1" : "", [
			["", "Any due date"],
			["1", "Overdue"],
		]),
		CompactSearchInput(h, {
			value: view.searchText,
			placeholder: "Search findings…",
			ariaLabel: "Search findings",
			onInput: (value) => Msg.ChangedSearchText({ value }),
			onClear: Msg.ClearedSearch(),
			onEnter: Msg.SubmittedSearch(),
			className: "w-64",
		}),
		Button(h, { variant: "ghost", size: "sm", isDisabled: view.policy === null }, [
			Icon(h, "CalendarIcon"),
			"Due dates",
		]).on("click", Msg.ClickedEditPolicy()),
		isFiltered(search)
			? Button(h, { variant: "ghost", size: "sm" }, ["Clear filters"]).on(
					"click",
					Msg.ClickedClearFilters(),
				)
			: null,
	)
}

const FirstSeenCell = (h: H, view: FindingsView, entry: SecurityFindingEntry) =>
	entry.firstSeenAt === null
		? Typography(h, { size: "xs", tone: "muted" }).children("Not tracked")
		: RelativeTime(h, {
				value: entry.firstSeenAt,
				nowMs: view.nowMs,
				timeZone: view.timeZone,
				variant: "short",
				className: typographyClass({ size: "xs", tone: "muted", className: "whitespace-nowrap" }),
			})

type Triage = ReturnType<typeof triageOf>

/** Owner, due date and issue ride under the title until the page itself has room for them. */
const TRIAGE_COLUMN = "hidden @min-[925px]/page:table-cell"

/** Source, resource and first seen give way to owner, due date and issue below 2xl. */
const XXL_COLUMN = "hidden 2xl:table-cell"

/** "Ada · 4d overdue · SEC-12": owner, due date and issue while they have no columns. */
const compactTriageLine = (view: FindingsView, entry: SecurityFindingEntry, triage: Triage): string => {
	const ticket = rowTicketOf(entry, view.model)
	return Arr.join(
		[
			triage.owner === null ? "Unassigned" : ownerLabel(triage.owner.userId, view.owners),
			triage.due === null ? "No due date" : dueRelative(triage.due.at, view.nowMs),
			...(ticket === null ? [] : [ticket.identifier]),
		],
		" · ",
	)
}

const isSaving = (view: FindingsView, entry: SecurityFindingEntry) =>
	Arr.contains(view.model.saving, rowKeyOf(entry))

const OwnerCell = (h: H, view: FindingsView, entry: SecurityFindingEntry, triage: Triage) => {
	const current = triage.owner?.userId ?? ""
	const members = view.owners ?? []
	// An owner who left the org, or whose name has not loaded, stays visible until someone reassigns the finding.
	const isUnlisted = current !== "" && !Arr.some(members, (owner) => owner.userId === current)
	return SelectControl(h, {
		id: `owner-${rowKeyOf(entry)}`,
		size: "sm",
		className: "w-28 min-w-0",
		value: current,
		isDisabled: isSaving(view, entry),
		ariaLabel: `Owner of ${entry.title}`,
		entries: [
			selectOption("", "Unassigned"),
			...(isUnlisted ? [selectOption(current, ownerLabel(current, view.owners))] : []),
			...Arr.map(members, (owner) => selectOption(owner.userId, owner.name ?? owner.email)),
		],
		onChange: (value) => Msg.ChangedOwner({ source: entry.source, findingKey: entry.findingKey, value }),
	})
}

const DueCell = (h: H, view: FindingsView, entry: SecurityFindingEntry, triage: Triage) => {
	const due = triage.due
	return VStack(h, { gap: "0.5" }).children(
		Input(h, {
			id: `due-${rowKeyOf(entry)}`,
			type: "date",
			size: "sm",
			className: "w-28",
			isDisabled: isSaving(view, entry),
		})
			.attr("aria-label", `Due date of ${entry.title}`)
			.value(view.model.dueDrafts[rowKeyOf(entry)] ?? (due === null ? "" : isoDayOf(due.at)))
			.on("change", ({ value }) =>
				Msg.ChangedDueDate({ source: entry.source, findingKey: entry.findingKey, value }),
			),
		Typography(h, {
			size: "2xs",
			tone: triage.overdue ? "destructive" : "muted",
			className: "whitespace-nowrap",
		}).children(
			due === null
				? "No due date"
				: `${dueRelative(due.at, view.nowMs)}${due.source === "manual" ? " · set by hand" : ""}`,
		),
	)
}

/** The finding's Linear issue and its state, or the way to file one. */
const TicketCell = (h: H, view: FindingsView, entry: SecurityFindingEntry) => {
	const ticket = rowTicketOf(entry, view.model)
	if (ticket !== null)
		return VStack(h, { gap: "0.5" }).children(
			TextLink(h, { href: ticket.url, className: "whitespace-nowrap" })
				.attrs({ target: "_blank", rel: "noopener noreferrer" })
				.children(ticket.identifier),
			HStack(h, { gap: "1", align: "center" }).children(
				Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
					ticket.state ?? "Linear issue",
				),
				Button(
					h,
					{
						variant: "ghost",
						size: "2xs",
						isLoading: view.model.unlinkingKey === rowKeyOf(entry),
					},
					["Unlink"],
				)
					.attr("aria-label", `Unlink ${ticket.identifier} from ${entry.title}`)
					.on(
						"click",
						Msg.ClickedUnlinkIssue({ source: entry.source, findingKey: entry.findingKey }),
					),
			),
		)
	const linear = view.linear
	if (linear === null) return null
	if (!linear.connected)
		return TextLink(h, {
			href: hrefOf(AppRoute.Integrations({ search: { integration: "linear" } })),
			className: "whitespace-nowrap",
		}).children("Connect Linear")
	return Button(h, { variant: "ghost", size: "sm" }, ["Create issue"])
		.attr("aria-label", `Create a Linear issue for ${entry.title}`)
		.on(
			"click",
			Msg.ClickedCreateIssue({
				source: entry.source,
				findingKey: entry.findingKey,
				title: entry.title,
			}),
		)
}

const FindingRow = (h: H, view: FindingsView, entry: SecurityFindingEntry) => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	const triage = triageOf(entry, view.model, view.policy, view.nowMs)
	return TableRow(h)
		.key(rowKeyOf(entry))
		.children(
			TableCell(h, "w-24").children(SeverityBadge(h, entry.severity)),
			TableCell(h, "max-w-44 sm:max-w-88").children(
				VStack(h, { shrink: true }).children(
					Typography(h, { weight: "medium", truncate: true, as: "div" }).children(
						TextLink(h, {
							href: linkHref(entry),
							tone: "inherit",
							className: "block truncate",
						}).children(entry.title),
					),
					TruncatedText(h, { text: entry.detail, tooltip: "overflow", className: small }),
					// What has no column at this width rides under the title.
					TruncatedText(h, {
						text: `${SOURCE_LABEL[entry.source]} · ${entry.resource}`,
						mono: true,
						className: `${small} 2xl:hidden`,
					}),
					Typography(h, {
						size: "2xs",
						tone: triage.overdue ? "destructive" : "muted",
						className: "@min-[925px]/page:hidden",
					}).children(compactTriageLine(view, entry, triage)),
				),
			),
			TableCell(h, `w-28 ${XXL_COLUMN}`).children(
				Typography(h, { size: "xs" }).children(SOURCE_LABEL[entry.source]),
			),
			TableCell(h, `max-w-56 ${XXL_COLUMN}`).children(
				TruncatedText(h, {
					text: entry.resource,
					mono: true,
					tooltip: "overflow",
					className: typographyClass({ size: "xs" }),
				}),
			),
			TableCell(h, `w-24 ${XXL_COLUMN}`).children(FirstSeenCell(h, view, entry)),
			TableCell(h, `w-32 ${TRIAGE_COLUMN}`).children(OwnerCell(h, view, entry, triage)),
			TableCell(h, `w-32 ${TRIAGE_COLUMN}`).children(DueCell(h, view, entry, triage)),
			TableCell(h, `w-24 ${TRIAGE_COLUMN}`).children(TicketCell(h, view, entry)),
			TableCell(h, "w-24").children(Typography(h, { size: "xs" }).children(STATUS_LABEL[entry.status])),
		)
}

export const FindingsTable = (h: H, view: FindingsView, findings: ReadonlyArray<SecurityFindingEntry>) =>
	Table(h, { ariaLabel: "Security findings" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Severity"], "w-24"),
				TableHead(h, ["Finding"]),
				TableHead(h, ["Source"], `w-28 ${XXL_COLUMN}`),
				TableHead(h, ["Resource"], XXL_COLUMN),
				TableHead(h, ["First seen"], `w-24 ${XXL_COLUMN}`),
				TableHead(h, ["Owner"], `w-32 ${TRIAGE_COLUMN}`),
				TableHead(h, ["Due"], `w-32 ${TRIAGE_COLUMN}`),
				TableHead(h, ["Issue"], `w-24 ${TRIAGE_COLUMN}`),
				TableHead(h, ["Status"], "w-24"),
			),
		),
		TableBody(h).children(...Arr.map(findings, (entry) => FindingRow(h, view, entry))),
	)
