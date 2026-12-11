// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The error issue page's header: its title and badges, the time controls and overflow menu, the tabs. */
import type { AnomalyIncidentDocument, ErrorIssueDocument, ErrorIssueId } from "@maple/domain/http"
import type { V2Investigation } from "@maple/domain/http/v2"
import { AlertRuleId } from "@maple/primitives"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuEntry, MenuView } from "@maple/views/kit/MenuView"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { ERROR_SEVERITY_FLOOR } from "@maple/views/logs/explorer/severity-floor"
import { Array as Arr, Option, Schema } from "effect"
import { liveInvestigationSummary, resolveSignalState } from "../errors/model/kit/error-signal"
import { underlineTabClass } from "../../kit/underline-tabs"
import { PRESET_VALUES } from "../../kit/time-range-picker"
import { AppRoute, hrefOf } from "../../route"
import { DetailTitle } from "../../kit/DetailHeader"
import { IssueSeverityBadge, SignalStateChip } from "../../kit/IssueMarks"
import { UnderlineTabLabel, UnderlineTabStrip } from "../../kit/LinkTabStrip"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../kit/TimeRangePicker"
import { DEFAULT_PRESET, headlineOf, type Search, type Tab } from "./issue-data"
import { IssueMessage } from "./messages"
import { OpenAnomalyBadge } from "./view-anomalies"
import type { IssueView } from "./view-context"

type H = Html.H<IssueMessage>

/** At or past this, the window's tail against its average is a surge. */
export const SURGE_THRESHOLD = 2.5

/** A fixed issue's past regressions are history, not a live signal. */
const RESOLVED_STATES = new Set(["done", "cancelled"])

export const HeaderTitle = (
	h: H,
	issue: ErrorIssueDocument,
	investigation: V2Investigation | null,
	anomalies: ReadonlyArray<AnomalyIncidentDocument>,
	surge: number | null,
) => {
	const state = resolveSignalState(issue, liveInvestigationSummary(investigation))
	return DetailTitle(h, {
		kind: [issue.serviceName || "Unknown service", issue.kind === "error" ? null : issue.kind],
		title: [headlineOf(issue)],
		meta: [
			IssueSeverityBadge(h, issue.severity),
			SignalStateChip(h, state, {
				onOpenInvestigation: IssueMessage.ClickedInvestigation({
					id: state.kind === "investigation" ? state.investigationId : "",
				}),
			}),
			...(surge !== null && surge >= SURGE_THRESHOLD
				? [
						Badge(h, { variant: "crit", className: "tabular-nums" }).children(
							Icon(h, "ArrowTrendUpIcon", { size: 12 }),
							`Surging ${surge.toFixed(1)}x`,
						),
					]
				: []),
			...(issue.regressionCount > 0 && !RESOLVED_STATES.has(issue.workflowState)
				? [
						Badge(h, { variant: "warn" }).children(
							issue.regressionCount === 1
								? "1 regression"
								: `${issue.regressionCount} regressions`,
						),
					]
				: []),
			...OpenAnomalyBadge(h, anomalies),
		],
	})
}

const WindowControls = (h: H, view: IssueView) =>
	TimeControls(h, {
		search: view.search,
		defaultPreset: DEFAULT_PRESET,
		window: view.window,
		onReset: IssueMessage.ClickedResetTimeRange(),
		onReload: IssueMessage.ClickedReload(),
		isReloading: view.model.isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				key: "issue-time-range",
				props: {
					id: "issue-time-range",
					label,
					selectedPreset:
						view.search.timePreset ??
						(view.search.startTime === undefined ? DEFAULT_PRESET : undefined),
					presets: PRESET_VALUES,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => IssueMessage.PickedTimeRange({ patch }),
						RejectedRange: ({ maxRangeSeconds }) =>
							IssueMessage.RejectedTimeRange({ maxRangeSeconds }),
					}),
			}),
	})

const decodeRuleId = Schema.decodeUnknownOption(AlertRuleId)
export const ruleIdOf = (issue: ErrorIssueDocument) => Option.getOrNull(decodeRuleId(issue.sourceRef?.ruleId))

/** The issue's service on /logs at ERROR and above, over the window the page shows. */
export const issueLogsHref = (serviceName: string, search: Search): string =>
	hrefOf(
		AppRoute.Logs({
			search: {
				services: [serviceName],
				minSeverity: ERROR_SEVERITY_FLOOR,
				startTime: search.startTime,
				endTime: search.endTime,
				timePreset:
					search.timePreset ?? (search.startTime === undefined ? DEFAULT_PRESET : undefined),
			},
		}),
	)

export const overflowEntries = (issue: ErrorIssueDocument): ReadonlyArray<MenuEntry<IssueMessage>> => [
	...(issue.kind === "error"
		? [{ _tag: "Item" as const, value: "prompt", label: "Copy agent prompt", icon: "CopyIcon" as const }]
		: []),
	...(issue.fingerprintHash
		? [
				{
					_tag: "Item" as const,
					value: "fingerprint",
					label: "Copy fingerprint",
					icon: "CopyIcon" as const,
				},
			]
		: []),
	{ _tag: "Item", value: "link", label: "Copy link to issue", icon: "LinkIcon" },
	...(issue.serviceName === ""
		? []
		: [{ _tag: "Item" as const, value: "logs", label: "View logs", icon: "FileIcon" as const }]),
	...(ruleIdOf(issue) === null
		? []
		: [{ _tag: "Item" as const, value: "rule", label: "View alert rule", icon: "PulseIcon" as const }]),
]

const OverflowMenu = (h: H, issue: ErrorIssueDocument) =>
	Menu(h, {
		key: "issue-overflow",
		props: { id: "issue-overflow", align: "end" },
		onEmit: (event) =>
			event._tag === "SelectedItem"
				? IssueMessage.PickedOverflowItem({ value: event.value })
				: undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: overflowEntries(issue),
				toView: ({ trigger, withTrigger }) =>
					h.span.class("contents").children(
						withTrigger(
							trigger(
								Button(
									h,
									{
										variant: "outline",
										size: "icon-sm",
										slot: "dropdown-menu-trigger",
									},
									[Icon(h, "DotsVerticalIcon")],
								).attr("aria-label", "More issue actions"),
							),
						),
					),
			}),
	})

export const HeaderActions = (h: H, view: IssueView, issue: ErrorIssueDocument | null) =>
	HStack(h, { gap: "2" }).children(WindowControls(h, view), issue === null ? null : OverflowMenu(h, issue))

const TABS: ReadonlyArray<{ readonly value: Tab; readonly label: string }> = [
	{ value: "overview", label: "Overview" },
	{ value: "occurrences", label: "Occurrences" },
	{ value: "activity", label: "Activity" },
	{ value: "grouping", label: "Grouping" },
]

export const IssueTabs = (
	h: H,
	issueId: ErrorIssueId,
	search: Search,
	options: Readonly<{
		active: Tab
		/** Occurrences and Grouping read exceptions; an alert-fed issue has neither. */
		showOccurrences: boolean
		occurrenceCount?: number
		activityCount?: number
	}>,
) =>
	UnderlineTabStrip(h, "Issue sections").children(
		Arr.map(
			Arr.filter(
				TABS,
				(tab) => (tab.value !== "occurrences" && tab.value !== "grouping") || options.showOccurrences,
			),
			(tab) => {
				const isActive = tab.value === options.active
				const count =
					tab.value === "occurrences"
						? options.occurrenceCount
						: tab.value === "activity"
							? options.activityCount
							: undefined
				return h.a
					.attrs({
						"aria-current": isActive ? "page" : undefined,
						"aria-selected": isActive ? "true" : "false",
						class: cn(underlineTabClass(isActive), isActive && "active"),
						"data-status": isActive ? "active" : undefined,
						href: hrefOf(
							AppRoute.ErrorIssue({
								issueId,
								search: { ...search, tab: tab.value === "overview" ? undefined : tab.value },
							}),
						),
						role: "tab",
					})
					.children(
						UnderlineTabLabel(h, tab.label),
						count === undefined || count === 0
							? null
							: Typography(h, {
									size: "xs",
									weight: "normal",
									tone: "muted",
									numeric: true,
								}).children(String(count)),
					)
			},
		),
	)
