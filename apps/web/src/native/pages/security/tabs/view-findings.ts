// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Findings tab (Effect UI), as `page/security/tabs/view-findings`: status tabs, a filter
 * toolbar, then one dense line per finding under collapsible severity groups.
 */
import type { SecurityAuditFinding, SecurityAuditTarget } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Label } from "@maple/views/kit/Label"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { Array as Arr, Struct } from "effect"
import { countByBucket, sectionsOf } from "../../../../page/security/kit/findings"
import { FINDING_STATUS_LABEL, STATUS_TAB_LABEL } from "../../../../page/security/kit/format"
import { AppRoute, hrefOf } from "../../../../route"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { RelativeTime } from "../../../kit/RelativeTime"
import { GateState, RepositoryName } from "../kit/CodeParts"
import { FindingGroups, SeverityTabs } from "../kit/FindingsView"
import { PlaceholderRows } from "../Parts"
import {
	countForTab,
	filteredFindings,
	findingsStateOf,
	isNewFinding,
	isReopened,
	repositoryOf,
	STATUS_TABS,
	type StatusTab,
	statusTabOf,
	targetsOf,
	toolbarFindings,
} from "./derive"
import { TabsMessage as Msg, type TabsView } from "./messages"

type H = Html.H<Msg>

const item = (value: string, label: string): SelectEntry => ({ _tag: "Item", item: { value, label } })

const TargetSelect = (h: H, view: TabsView, targets: ReadonlyArray<SecurityAuditTarget>) => {
	const entries = [
		item("all", "All targets"),
		...Arr.map(targets, (target) => item(target.id, target.repository)),
	]
	const label = "Target"
	return Select(h, {
		key: "security-target",
		props: { id: "security-target", value: view.data.findingsSearch.target ?? "all", entries },
		onEmit: { ChangedValue: ({ value }) => Msg.PickedTarget({ value }) },
		view: (select) =>
			h.div.class("contents").children(
				...SelectView(h, select, {
					entries,
					size: "sm",
					ariaLabel: label,
					className: "h-7 w-auto min-w-28 text-xs",
					renderValue: (value) => [
						Typography(h, { tone: "muted" }).children(`${label} `),
						value === "all" ? "All targets" : repositoryOf(targets, value),
					],
				}),
			),
	})
}

const Toolbar = (h: H, view: TabsView, targets: ReadonlyArray<SecurityAuditTarget>) =>
	ListToolbar(h, {
		framed: true,
		leading: SearchInput(h, {
			id: "security-findings-search",
			size: "sm",
			className: "w-full sm:w-64 sm:max-w-sm",
			placeholder: "Search title, file or fingerprint…",
			value: view.model.searchDraft,
			onInput: (value) => Msg.ChangedSearchDraft({ value }),
			onClear: Msg.ChangedSearchDraft({ value: "" }),
		}),
		trailing: [
			// One repository needs no target filter.
			...(targets.length < 2 ? [] : [TargetSelect(h, view, targets)]),
			Label(h, {
				className: "flex items-center gap-2 text-xs font-normal text-muted-foreground sm:text-xs",
			})
				.id("security-show-rejected-label")
				.children(
					...SwitchControl(h, {
						id: "security-show-rejected",
						inputId: "security-show-rejected-input",
						isChecked: view.data.findingsSearch.rejected === true,
						labelledBy: "security-show-rejected-label",
						onToggle: Msg.ToggledShowRejected(),
					}),
					"Show rejected",
				),
		],
	})

/** Reopened and new lead; a triaged finding says how; an open one says nothing. */
const StatusOf = (h: H, finding: SecurityAuditFinding, nowMs: number) =>
	isReopened(finding)
		? [Badge(h, { variant: "meta" }).children("Reopened")]
		: isNewFinding(finding, nowMs)
			? [Badge(h, { variant: "done" }).children("New")]
			: finding.status === "open"
				? []
				: [
						Badge(h, { variant: finding.status === "fixed" ? "ok" : "meta" }).children(
							FINDING_STATUS_LABEL[finding.status],
						),
					]

const FindingsList = (
	h: H,
	view: TabsView,
	rows: ReadonlyArray<SecurityAuditFinding>,
	targets: ReadonlyArray<SecurityAuditTarget>,
) => {
	const showsTarget = targets.length > 1 && view.data.findingsSearch.target === undefined
	return FindingGroups(h, {
		sections: sectionsOf(rows),
		collapsed: view.model.collapsed,
		onToggle: (bucket) => Msg.ToggledSection({ bucket }),
		label: "Findings",
		row: (finding) => ({
			finding,
			open: {
				href: hrefOf(
					AppRoute.SecurityFinding({
						targetId: finding.targetId,
						fingerprint: finding.fingerprint,
					}),
				),
			},
			trailing: [
				...StatusOf(h, finding, view.model.nowMs),
				...(showsTarget
					? [
							RepositoryName(
								h,
								repositoryOf(targets, finding.targetId),
								"hidden max-w-48 text-xs lg:inline",
							),
						]
					: []),
				h.span.class("w-8 text-right font-mono text-xs text-muted-foreground").children(
					RelativeTime(h, {
						value: finding.updatedAt,
						nowMs: view.model.nowMs,
						timeZone: view.timeZone,
						variant: "short",
					}),
				),
			],
		}),
	})
}

/** Open, Fixed, Dismissed, Accepted risk and All as tabs with their counts. */
const StatusStrip = (h: H, view: TabsView, findings: ReadonlyArray<SecurityAuditFinding>) => {
	const active = statusTabOf(view.data.findingsSearch)
	// The href serves new tabs from the URL's filters; a click also keeps a search still in its debounce.
	const { status: _status, ...rest } = view.data.findingsSearch
	return LinkTabStrip<Msg>(
		h,
		"Finding status",
		Arr.map(STATUS_TABS, (tab) => ({
			key: tab,
			label: STATUS_TAB_LABEL[tab],
			count: countForTab(findings, tab),
			href: hrefOf(
				AppRoute.SecurityCodeFindings({ search: tab === "open" ? rest : { ...rest, status: tab } }),
			),
			onClick: Msg.PickedStatus({ status: tab }),
			isCurrent: tab === active,
			isRouteActive: tab === active,
		})),
		{ className: "border-border-subtle px-3" },
	)
}

/** What an empty status means, and how a finding gets there. */
const STATUS_EMPTY = {
	open: ["No open findings", "Every finding is fixed, dismissed or accepted."],
	fixed: [
		"Nothing fixed yet",
		"A later full run marks a finding fixed when it no longer finds it and the finding's files changed.",
	],
	dismissed: ["Nothing dismissed", "Dismiss a finding from its page when it is not a real issue."],
	accepted_risk: ["No accepted risks", "Accept the risk from a finding's page to close it with a reason."],
	all: ["No findings", "No audit has reported a finding yet."],
} satisfies Record<StatusTab, readonly [string, string]>

/** An empty status's copy; disproved findings hidden by the toggle say so instead. */
const emptyCopyOf = (
	tab: StatusTab,
	findings: ReadonlyArray<SecurityAuditFinding>,
): readonly [string, string] =>
	Arr.some(
		findings,
		(finding) => finding.verdict === "rejected" && (tab === "all" || finding.status === tab),
	)
		? ["Only disproved findings here", "Turn on Show rejected to see them."]
		: STATUS_EMPTY[tab]

const EmptyStatus = (h: H, [title, description]: readonly [string, string]) =>
	Empty(h, emptyFrameClass("dashed")).children(
		EmptyHeader(h).children(EmptyTitle(h).children(title), EmptyDescription(h).children(description)),
	)

/** The tab's one-line explanation above the list; the gate and the failure card go without it. */
const FindingsIntro = (h: H) =>
	h.p
		.class("-mb-3 font-prose text-xs text-muted-foreground")
		.children("Each finding is tracked by its fingerprint from run to run.")

export const FindingsBody = (h: H, view: TabsView) => {
	const { data } = view
	const state = findingsStateOf(data)
	if (state._tag === "Gated") return [GateState(h, state.gate)]
	if (state._tag === "Failed")
		return [
			ErrorState(h, {
				failure: state.failure,
				title: "Couldn't load findings",
				onRetry: Msg.ClickedRetry(),
			}),
		]
	const targets = targetsOf(data)
	const all = state._tag === "Ready" ? state.findings : []
	const query = data.findingsSearch.q ?? ""
	const rows = filteredFindings(all, data.findingsSearch, query)
	const content =
		state._tag === "Loading"
			? PlaceholderRows(h, 6)
			: targets.length === 0 || all.length === 0
				? Empty(h, emptyFrameClass("dashed")).children(
						EmptyHeader(h).children(
							EmptyTitle(h).children("No findings yet"),
							EmptyDescription(h).children(
								targets.length === 0
									? "Findings appear here after the first audit run of a target finishes."
									: "No audit has reported a finding yet.",
							),
						),
					)
				: rows.length === 0
					? h.div.class("p-4").children(
							// Clearing keeps the status, so the status alone is not a filter.
							Arr.some(Struct.keys(data.findingsSearch), (key) => key !== "status")
								? FilteredEmpty(h, {
										noun: "findings",
										className: emptyFrameClass("dashed"),
										description: "Clearing the filters keeps this status tab.",
										onClear: Msg.ClickedClearFilters(),
									})
								: EmptyStatus(h, emptyCopyOf(statusTabOf(data.findingsSearch), all)),
						)
					: FindingsList(h, view, rows, targets)
	const shown = Arr.filter(rows, (finding) => finding.verdict !== "rejected").length
	return [
		FindingsIntro(h),
		BorderedBox(h, { as: "section", overflow: "hidden", card: true })
			.attr("aria-label", "Findings")
			.children(
				// Nothing to filter until there is a target, as the errors hub hides its toolbar when empty.
				...(targets.length === 0 || state._tag !== "Ready"
					? []
					: [
							StatusStrip(h, view, all),
							ListToolbar(h, {
								framed: true,
								leading: SeverityTabs(h, {
									counts: countByBucket(toolbarFindings(all, data.findingsSearch, query)),
									active: data.findingsSearch.severity ?? null,
									onPick: (bucket) => Msg.PickedSeverity({ bucket }),
									label: "Severity",
								}),
								trailing: [ToolbarCount(h).children(countLabel(shown, "finding"))],
							}),
							Toolbar(h, view, targets),
						]),
				content,
			),
	]
}
