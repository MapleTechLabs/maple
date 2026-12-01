import {
	SECURITY_DUE_DAYS_MAX,
	type SecurityFindingEntry,
	type SecurityFindingSourceSummary,
} from "@maple/domain/http"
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
import { input } from "@maple/views/ui/input"
import { field, fieldLabel, type FieldState } from "@maple/views/ui/field"
import { formDialog } from "@maple/views/ui/form-dialog"
import { grid } from "@maple/views/ui/grid"
import { multiSegmentedSelect } from "@maple/views/ui/segmented-select"
import { listFooter } from "@maple/views/ui/list-footer"
import { nativeOption, nativeSelect } from "@maple/views/ui/native-select"
import { panel } from "@maple/views/ui/panel"
import { filteredEmpty } from "@maple/views/ui/signal-empty-state"
import { hstack, vstack } from "@maple/views/ui/stack"
import { table, tableBody, tableCell, tableHead, tableHeader, tableRow } from "@maple/views/ui/table"
import { textLink } from "@maple/views/ui/text-link"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { AppRoute, hrefOf } from "../../../route"
import type { PageViewInputs } from "../../contract"
import { panelToolbar } from "../../kit/panel-toolbar"
import { relativeTime } from "../../kit/relative-time"
import { securityLayout, securityRailFlags, WIDE_COLUMN } from "../kit/layout"
import { placeholderRows, securitySeverityBadge } from "../kit/parts"
import {
	findingsOf,
	DUE_SEVERITIES,
	dueRelative,
	isFiltered,
	isoDayOf,
	linkHref,
	nextOffsetOf,
	notSetUpOf,
	ownerLabel,
	policyOfDraft,
	rowKeyOf,
	rowTicketOf,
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
	triageOf,
	unreadOf,
} from "./derive"
import {
	type DueSeverity,
	type FindingsPage,
	Message,
	type Model,
	type PolicyDraft,
	type SelectFilter,
} from "./model"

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
		filterSelect(h, "owner", "Owner", model.search.owner ?? "", [
			["", "Any owner"],
			["mine", "Mine"],
			["unassigned", "Unassigned"],
			...Arr.map(model.owners ?? [], (owner) => [owner.userId, owner.name ?? owner.email] as const),
		]),
		filterSelect(h, "overdue", "Due", model.search.overdue === "1" ? "1" : "", [
			["", "Any due date"],
			["1", "Overdue"],
		]),
		compactSearchInput(h, {
			value: model.searchText,
			placeholder: "Search findings",
			ariaLabel: "Search findings",
			onInput: (value) => Message.ChangedSearchText({ value }),
			onClear: Message.ClearedSearch(),
			onEnter: Message.SubmittedSearch(),
			className: "w-64",
		}),
		button(
			h,
			{
				variant: "ghost",
				size: "sm",
				isDisabled: model.policy === null,
				attributes: [h.OnClick(Message.ClickedEditPolicy())],
			},
			[icon(h, "CalendarIcon"), "Due dates"],
		),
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

type Triage = ReturnType<typeof triageOf>

/** Source, resource and first seen give way to owner, due date and issue below 2xl. */
const XXL_COLUMN = "hidden 2xl:table-cell"

/** "Ada · 4d overdue · SEC-12": owner, due date and issue for a phone, which has no columns for them. */
const phoneTriageLine = (model: Model, entry: SecurityFindingEntry, triage: Triage): string => {
	const ticket = rowTicketOf(entry, model)
	return Arr.join(
		[
			triage.owner === null ? "Unassigned" : ownerLabel(triage.owner.userId, model.owners),
			triage.due === null ? "No due date" : dueRelative(triage.due.at, model.nowMs),
			...(ticket === null ? [] : [ticket.identifier]),
		],
		" · ",
	)
}

const ownerCell = (h: H, model: Model, entry: SecurityFindingEntry, triage: Triage): Html => {
	const current = triage.owner?.userId ?? ""
	const members = model.owners ?? []
	// An owner who left the org stays visible until someone reassigns the finding.
	const isFormer = current !== "" && !Arr.some(members, (owner) => owner.userId === current)
	return nativeSelect(
		h,
		{
			size: "sm",
			className: "w-32",
			value: current,
			isDisabled: model.saving.includes(rowKeyOf(entry)),
			attributes: [
				h.AriaLabel(`Owner of ${entry.title}`),
				h.OnChange((value) =>
					Message.ChangedOwner({ source: entry.source, findingKey: entry.findingKey, value }),
				),
			],
		},
		[
			nativeOption("", "Unassigned"),
			...(isFormer ? [nativeOption(current, ownerLabel(current, members))] : []),
			...Arr.map(members, (owner) => nativeOption(owner.userId, owner.name ?? owner.email)),
		],
	)
}

const dueCell = (h: H, model: Model, entry: SecurityFindingEntry, triage: Triage): Html => {
	const due = triage.due
	return vstack(h, { gap: "0.5" }, [
		input(h, {
			id: `due-${rowKeyOf(entry)}`,
			type: "date",
			size: "sm",
			className: "w-28",
			isDisabled: model.saving.includes(rowKeyOf(entry)),
			attributes: [
				h.AriaLabel(`Due date of ${entry.title}`),
				h.Value(due === null ? "" : isoDayOf(due.at)),
				h.OnChange((value) =>
					Message.ChangedDueDate({ source: entry.source, findingKey: entry.findingKey, value }),
				),
			],
		}),
		typography(
			h,
			{ size: "2xs", tone: triage.overdue ? "destructive" : "muted", className: "whitespace-nowrap" },
			[
				due === null
					? "No due date"
					: `${dueRelative(due.at, model.nowMs)}${due.source === "manual" ? " · set by hand" : ""}`,
			],
		),
	])
}

/** The finding's Linear issue and its state, or the way to file one. */
const ticketCell = (h: H, model: Model, entry: SecurityFindingEntry): Html => {
	const ticket = rowTicketOf(entry, model)
	if (ticket !== null)
		return vstack(h, { gap: "0.5" }, [
			textLink(
				h,
				{
					href: ticket.url,
					className: "whitespace-nowrap",
					attributes: [h.Target("_blank"), h.Rel("noopener noreferrer")],
				},
				[ticket.identifier],
			),
			hstack(h, { gap: "1", align: "center" }, [
				typography(h, { size: "2xs", tone: "muted", truncate: true }, [
					ticket.state ?? "Linear issue",
				]),
				button(
					h,
					{
						variant: "ghost",
						size: "2xs",
						isLoading: model.unlinkingKey === rowKeyOf(entry),
						attributes: [
							h.AriaLabel(`Unlink ${ticket.identifier} from ${entry.title}`),
							h.OnClick(
								Message.ClickedUnlinkIssue({
									source: entry.source,
									findingKey: entry.findingKey,
								}),
							),
						],
					},
					["Unlink"],
				),
			]),
		])
	const linear = model.linear
	if (linear === null) return h.empty
	if (!linear.connected)
		return textLink(
			h,
			{
				href: hrefOf(AppRoute.Integrations({ search: { integration: "linear" } })),
				className: "whitespace-nowrap",
			},
			["Connect Linear"],
		)
	return button(
		h,
		{
			variant: "ghost",
			size: "sm",
			attributes: [
				h.AriaLabel(`Create a Linear issue for ${entry.title}`),
				h.OnClick(
					Message.ClickedCreateIssue({
						source: entry.source,
						findingKey: entry.findingKey,
						title: entry.title,
					}),
				),
			],
		},
		["Create issue"],
	)
}

const findingRow = (h: H, model: Model, entry: SecurityFindingEntry, clock: Clock): Html => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	const triage = triageOf(entry, model)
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
						// Without the Source and Resource columns, both ride under the title; a phone also
						// loses the Owner and Due columns.
						truncatedText(h, {
							text: `${SOURCE_LABEL[entry.source]} · ${entry.resource}`,
							mono: true,
							className: `${small} 2xl:hidden`,
						}),
						typography(
							h,
							{
								size: "2xs",
								tone: triage.overdue ? "destructive" : "muted",
								className: "sm:hidden",
							},
							[phoneTriageLine(model, entry, triage)],
						),
					]),
				],
				"max-w-44 sm:max-w-96",
			),
			tableCell(h, [typography(h, { size: "xs" }, [SOURCE_LABEL[entry.source]])], `w-28 ${XXL_COLUMN}`),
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
				`max-w-56 ${XXL_COLUMN}`,
			),
			tableCell(h, [firstSeenCell(h, entry, clock)], `w-24 ${XXL_COLUMN}`),
			tableCell(h, [ownerCell(h, model, entry, triage)], `w-36 ${WIDE_COLUMN}`),
			tableCell(h, [dueCell(h, model, entry, triage)], `w-32 ${WIDE_COLUMN}`),
			tableCell(h, [ticketCell(h, model, entry)], `w-24 ${WIDE_COLUMN}`),
			tableCell(h, [typography(h, { size: "xs" }, [STATUS_LABEL[entry.status]])], "w-28"),
		],
		undefined,
		[h.Key(rowKeyOf(entry))],
	)
}

const findingsTable = (
	h: H,
	model: Model,
	findings: ReadonlyArray<SecurityFindingEntry>,
	clock: Clock,
): Html =>
	table(h, { ariaLabel: "Security findings" }, [
		tableHeader(h, [
			tableRow(h, [
				tableHead(h, ["Severity"], "w-24"),
				tableHead(h, ["Finding"]),
				tableHead(h, ["Source"], `w-28 ${XXL_COLUMN}`),
				tableHead(h, ["Resource"], XXL_COLUMN),
				tableHead(h, ["First seen"], `w-24 ${XXL_COLUMN}`),
				tableHead(h, ["Owner"], `w-36 ${WIDE_COLUMN}`),
				tableHead(h, ["Due"], `w-32 ${WIDE_COLUMN}`),
				tableHead(h, ["Issue"], `w-24 ${WIDE_COLUMN}`),
				tableHead(h, ["Status"], "w-28"),
			]),
		]),
		tableBody(
			h,
			Arr.map(findings, (entry) => findingRow(h, model, entry, clock)),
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
		findingsTable(h, model, findings, clock),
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

const DUE_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } satisfies Record<
	DueSeverity,
	string
>

const NO_STATE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: true,
	isFocused: false,
	isTouched: false,
}

const daysField = (h: H, severity: DueSeverity, value: string): Html => {
	const ids = {
		control: `due-days-${severity}`,
		label: `due-days-${severity}-label`,
		error: `due-days-${severity}-error`,
	}
	return field(h, { state: NO_STATE }, [
		fieldLabel(h, { ids, state: NO_STATE }, `${DUE_LABEL[severity]} (days)`),
		input(h, {
			id: ids.control,
			type: "number",
			size: "sm",
			attributes: [
				h.Min("1"),
				h.Max(`${SECURITY_DUE_DAYS_MAX}`),
				h.Step("1"),
				h.Value(value),
				h.AriaLabelledBy(ids.label),
				h.OnInput((next) => Message.ChangedPolicyDays({ severity, value: next })),
			],
		}),
	])
}

const destinationsField = (h: H, model: Model, draft: PolicyDraft): Html => {
	const destinations = model.destinations
	return vstack(h, { gap: "1.5" }, [
		typography(h, { size: "xs", weight: "medium" }, ["Tell when a finding becomes overdue"]),
		destinations === null
			? typography(h, { size: "xs", tone: "muted" }, ["Loading destinations…"])
			: destinations.length === 0
				? typography(h, { size: "xs", tone: "muted" }, [
						"No alert destinations yet. Add one under Alerts to get overdue notices.",
					])
				: multiSegmentedSelect(h, {
						options: Arr.map(destinations, (destination) => ({
							value: destination.id,
							label: destination.name,
							ariaLabel: destination.name,
						})),
						value: draft.destinationIds,
						onToggle: (destinationId) => Message.ToggledOverdueDestination({ destinationId }),
						ariaLabel: "Overdue notice destinations",
						size: "sm",
					}),
	])
}

/** The org's due-date policy: days per severity, and where overdue notices go. */
const policyDialog = (h: H, model: Model): Html => {
	const draft = model.policyDraft
	return formDialog(h, {
		slotId: "security-finding-policy",
		model: model.policyDialog,
		toParentMessage: (message) => Message.GotPolicyDialogMessage({ message }),
		title: "Due dates",
		description:
			"A finding is due this many days after it was first seen. Findings with no first sighting are due only when someone sets a date.",
		onSubmit: Message.SubmittedPolicy(),
		submitLabel: "Save",
		isPending: model.isSavingPolicy,
		isSubmitDisabled: draft === null || policyOfDraft(draft) === null,
		fields:
			draft === null
				? []
				: [
						grid(
							h,
							{ cols: 2, gap: "3" },
							Arr.map(DUE_SEVERITIES, (severity) => daysField(h, severity, draft[severity])),
						),
						destinationsField(h, model, draft),
					],
	})
}

/** Files a Linear issue for one finding, in the team picked here. */
const ticketDialog = (h: H, model: Model): Html => {
	const teams = model.linear?.teams ?? []
	const ids = { control: "ticket-team", label: "ticket-team-label", error: "ticket-team-error" }
	return formDialog(h, {
		slotId: "security-finding-ticket",
		model: model.ticketDialog,
		toParentMessage: (message) => Message.GotTicketDialogMessage({ message }),
		title: "Create Linear issue",
		description: model.ticketTarget?.title ?? "",
		onSubmit: Message.SubmittedTicket(),
		submitLabel: "Create issue",
		isPending: model.isCreatingTicket,
		isSubmitDisabled: model.ticketTeamId === "",
		fields: [
			field(h, { state: NO_STATE }, [
				fieldLabel(h, { ids, state: NO_STATE }, "Team"),
				nativeSelect(
					h,
					{
						value: model.ticketTeamId,
						attributes: [
							h.Id(ids.control),
							h.AriaLabelledBy(ids.label),
							h.OnChange((teamId) => Message.ChangedTicketTeam({ teamId })),
						],
					},
					Arr.map(teams, (team) => nativeOption(team.id, `${team.name} (${team.key})`)),
				),
			]),
			typography(h, { size: "xs", tone: "muted", as: "p" }, [
				"The issue gets the finding's severity as its priority, its due date, and a link back here.",
			]),
		],
	})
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
			return frame([
				...loadedBody(h, model, screen.page, clock),
				policyDialog(h, model),
				ticketDialog(h, model),
			])
	}
})
