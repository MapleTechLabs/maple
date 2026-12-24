import {
	allowedTransitionsForAll,
	type ErrorIssueDocument,
	type ErrorIssueEnvironment,
	type IssueSeverity,
	type IssueSeveritySource,
	MACHINE_OWNED_WORKFLOW_STATES,
	WORKFLOW_STATE_ORDER,
	type WorkflowState,
} from "@maple/domain/http"
import { countLabel, EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { isIssueSeverity, SEVERITY_LABEL, SEVERITY_ORDER } from "../../kit/issue-severity"
import { WORKFLOW_LABEL } from "../../kit/issue-workflow"
import { GatedControl } from "../../kit/GatedControl"
import { ActorChip } from "../../kit/IssueActor"
import { clampPriority, PRIORITY_LABEL, PriorityBarsIcon } from "../../kit/IssueMarks"
import { SeverityDot } from "../../kit/IssueTriage"
import { WorkflowStateIcon } from "../../kit/WorkflowStateIcon"
import { canSnooze, SNOOZES } from "./issue-writes"
import { type Busy, IssueMessage } from "./messages"
import { AffectedUsersGroup } from "./view-affected-users"
import { canTriage as canTriageOf, type IssueView } from "./view-context"
import { LeaseHud } from "./view-lease"
import { Number as Num, Array as Arr, Option } from "effect"
import { shortIssueId } from "@maple/ui/lib/ids"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CopyIndicator } from "@maple/views/kit/CopyButton"
import { DetailRailField, DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<IssueMessage>

const GHOST_TRIGGER = cn(
	"-mr-1.5 h-7 min-h-0 w-auto min-w-0 max-w-full gap-1.5 px-1.5 text-sm font-medium",
	"border-transparent bg-transparent shadow-none before:hidden dark:bg-transparent",
	"hover:bg-surface-strong active:bg-surface-strong data-popup-open:bg-surface-strong",
)

const SEVERITY_SOURCE_HINT = {
	detector: "by detector",
	ai: "by AI triage",
	manual: "set by hand",
} satisfies Record<IssueSeveritySource, string>

const OFFERED_STATES = Arr.filter(WORKFLOW_STATE_ORDER, (state) => !MACHINE_OWNED_WORKFLOW_STATES.has(state))

const isWorkflowState = (value: string): value is WorkflowState =>
	Arr.some(WORKFLOW_STATE_ORDER, (state) => state === value)
const severityOf = (value: string): IssueSeverity | null => (isIssueSeverity(value) ? value : null)

/** Unreachable states stay listed but disabled, so the list reads the same from every state. */
const stateEntries = (current: WorkflowState): ReadonlyArray<SelectEntry> => {
	const allowed = new Set<WorkflowState>(allowedTransitionsForAll([current]))
	const states = Arr.map(OFFERED_STATES, (state) => ({
		_tag: "Item" as const,
		item: {
			value: state,
			label: WORKFLOW_LABEL[state],
			isDisabled: state !== current && !allowed.has(state),
		},
	}))
	const snoozes = Arr.map(SNOOZES, ({ value, days }) => ({
		_tag: "Item" as const,
		item: { value, label: `Snooze for ${countLabel(days, "day")}`, isDisabled: !canSnooze(current) },
	}))
	return [...states, { _tag: "Separator" }, ...snoozes]
}

const SEVERITY_ENTRIES: ReadonlyArray<SelectEntry> = [
	...Arr.map(SEVERITY_ORDER, (severity) => ({
		_tag: "Item" as const,
		item: { value: severity, label: SEVERITY_LABEL[severity] },
	})),
	{ _tag: "Item", item: { value: "none", label: "Not set" } },
]

const withIcon = (
	h: H,
	mark: View.Content<IssueMessage>,
	label: string,
): ReadonlyArray<View.Content<IssueMessage>> => [HStack(h, { gap: "2", as: "span" }).children(mark, label)]

const BUSY_PRIORITY: ReadonlyArray<Busy> = ["state", "severity", "heartbeat", "release", "claim", "unmerge"]

/** The write the rail shows as running: the first in flight by priority. */
export const sidebarBusy = (busy: ReadonlyArray<Busy>): Busy | null =>
	Option.getOrNull(Arr.findFirst(BUSY_PRIORITY, (kind) => busy.includes(kind)))

const contents = (h: H) => h.div.class("contents")

const StateSelect = (h: H, view: IssueView, current: WorkflowState) => {
	const entries = stateEntries(current)
	return Select(h, {
		key: "issue-status",
		props: { id: "issue-status", value: current, entries },
		onEmit: { ChangedValue: ({ value }) => IssueMessage.PickedState({ value }) },
		view: (select) =>
			contents(h).children(
				SelectView(h, select, {
					entries,
					ariaLabel: "Status",
					className: GHOST_TRIGGER,
					isDisabled: sidebarBusy(view.model.busy) === "state",
					renderValue: (value) =>
						isWorkflowState(value)
							? withIcon(h, WorkflowStateIcon(h, value, 12), WORKFLOW_LABEL[value])
							: ["State"],
					renderItem: (option) =>
						isWorkflowState(option.value)
							? [
									HStack(h, { gap: "2", as: "span" }).children(
										WorkflowStateIcon(h, option.value),
										option.label,
										option.value === current ? " (current)" : null,
									),
								]
							: withIcon(h, Icon(h, "ClockIcon", { size: 14 }), option.label),
				}),
			),
	})
}

const SeveritySelect = (h: H, view: IssueView, current: IssueSeverity | null) =>
	Select(h, {
		key: "issue-severity",
		props: { id: "issue-severity", value: current ?? "none", entries: SEVERITY_ENTRIES },
		onEmit: { ChangedValue: ({ value }) => IssueMessage.PickedSeverity({ value }) },
		view: (select) =>
			contents(h).children(
				SelectView(h, select, {
					entries: SEVERITY_ENTRIES,
					ariaLabel: "Severity",
					className: GHOST_TRIGGER,
					isDisabled: sidebarBusy(view.model.busy) === "severity",
					renderValue: (value) => {
						const severity = severityOf(value)
						return withIcon(
							h,
							SeverityDot(h, severity),
							severity === null ? "Not set" : SEVERITY_LABEL[severity],
						)
					},
					renderItem: (option) =>
						withIcon(h, SeverityDot(h, severityOf(option.value)), option.label),
				}),
			),
	})

/** A rail value that is read, not picked: the mark and its label, as the Priority row. */
const readValue = (h: H, mark: View.Content<IssueMessage>, label: string) =>
	HStack(h, { gap: "2", as: "span" }).children(
		mark,
		Typography(h, { size: "sm", tone: "foreground" }).children(label),
	)

const ENVIRONMENT_ROWS_SHOWN = 4

/**
 * Each environment's events in the window and its share of all of them, as a row over a thin
 * meter. The share is of the window's count: the rows leave out errors with no environment.
 */
const environmentValue = (h: H, environments: ReadonlyArray<ErrorIssueEnvironment>, windowCount: number) => {
	if (environments.length === 0) return Typography(h, { size: "xs", tone: "muted" }).children(EMPTY_VALUE)
	const named = Arr.reduce(environments, 0, (sum, env) => Num.sum(sum, env.count))
	const total = Num.ReducerMax.combine(named, windowCount)
	const showShare = environments.length > 1 || total > named
	const shown = environments.slice(0, ENVIRONMENT_ROWS_SHOWN)
	const hidden = Num.subtract(environments.length, shown.length)
	return VStack(h, { gap: "2", align: "stretch", shrink: true, as: "ul", className: "w-full" }).children(
		Arr.map(shown, (env) =>
			VStack(h, { gap: "1", align: "stretch", shrink: true, as: "li" }).children(
				HStack(h, { gap: "3", align: "baseline", justify: "between", shrink: true }).children(
					Typography(h, { size: "sm", tone: "foreground", truncate: true }).children(env.name),
					Typography(h, {
						size: "2xs",
						tone: "muted",
						numeric: true,
						className: "shrink-0",
					}).children(
						formatNumber(env.count),
						showShare && total > 0
							? [` · ${formatPercent(Num.divideUnsafe(env.count, total))}`]
							: [],
					),
				),
				showShare ? [Meter(h, { value: env.count, max: total, className: "h-1" })] : [],
			),
		),
		hidden > 0
			? [h.li.class("text-right text-2xs text-muted-foreground").children(`+${hidden} more`)]
			: [],
	)
}

const IssueIdCopy = (h: H, view: IssueView, id: string) =>
	Button(
		h,
		{
			variant: "ghost-muted",
			size: "xs",
			mono: true,
			slot: "tooltip-trigger",
			className: "group/copy -mr-1.5 px-1.5 tabular-nums",
		},
		[
			shortIssueId(id),
			CopyIndicator(h, {
				status: view.model.issueIdCopy,
				iconSize: 12,
				className:
					"opacity-0 group-hover/copy:opacity-100 data-[copy-status=copied]:opacity-100 pointer-coarse:opacity-100",
			}),
		],
	)
		.attr("data-base-ui-tooltip-trigger", "")
		.attrs(tooltipTrigger("Copy issue ID"))
		.on("click", IssueMessage.ClickedCopyIssueId())

const Gated = (h: H, view: IssueView, control: (isDisabled: boolean) => View.Content<IssueMessage>) =>
	GatedControl(h, { grants: view.grants }, "error_issues:triage", control)

/**
 * A held lease: the HUD with Extend and Release; otherwise Claim, or nothing on a closed issue.
 * A viewer who cannot triage reads the HUD and the row without their buttons.
 */
const LeaseGroup = (h: H, view: IssueView, issue: ErrorIssueDocument, canClaim: boolean) => {
	const busy = sidebarBusy(view.model.busy)
	const hud =
		issue.leaseHolder !== null && issue.leaseExpiresAt !== null
			? LeaseHud(
					h,
					{
						leaseHolder: issue.leaseHolder,
						leaseExpiresAt: issue.leaseExpiresAt,
						claimedAt: issue.claimedAt,
					},
					view.model.leaseNowMs === 0 ? view.nowMs : view.model.leaseNowMs,
				)
			: undefined
	if (hud !== undefined)
		return VStack(h, { gap: "2" }).children(
			hud,
			HStack(h, { gap: "1", align: "stretch", justify: "end" }).children(
				Gated(h, view, (isDisabled) =>
					Button(h, { size: "xs", variant: "ghost", isDisabled, isLoading: busy === "heartbeat" }, [
						"Extend",
					]).on("click", IssueMessage.ClickedExtendLease()),
				),
				Gated(h, view, (isDisabled) =>
					Button(h, { size: "xs", variant: "ghost", isDisabled, isLoading: busy === "release" }, [
						"Release",
					]).on("click", IssueMessage.ClickedReleaseLease()),
				),
			),
		)
	return DetailRailRow(h, { label: canClaim ? "Unclaimed" : "Closed" }).children(
		canClaim
			? Gated(h, view, (isDisabled) =>
					Button(
						h,
						{
							size: "xs",
							variant: "outline",
							className: "-mr-0.5",
							isDisabled,
							isLoading: busy === "claim",
						},
						["Claim"],
					).on("click", IssueMessage.ClickedClaim()),
				)
			: Typography(h, { size: "xs", tone: "muted" }).children("No lease needed"),
	)
}

export const IssueSidebar = (
	h: H,
	view: IssueView,
	issue: ErrorIssueDocument,
	environments: ReadonlyArray<ErrorIssueEnvironment>,
	windowCount: number,
) => {
	const priority = clampPriority(issue.priority)
	const isTerminal = issue.workflowState === "cancelled" || issue.workflowState === "done"
	const canClaim = issue.leaseHolder === null && !isTerminal
	const canTriage = canTriageOf(view)
	const knownBuilds = Arr.join(issue.resolvedVersions, ", ")
	const knownBuildsTitle = `Seen in these builds when it was last marked done, so errors from them do not reopen it: ${knownBuilds}`
	return VStack(h).children(
		DetailRailGroup(h, "Details").children(
			DetailRailRow(h, { label: "Status" }).children(
				canTriage
					? StateSelect(h, view, issue.workflowState)
					: readValue(
							h,
							WorkflowStateIcon(h, issue.workflowState, 12),
							WORKFLOW_LABEL[issue.workflowState],
						),
			),
			DetailRailRow(h, {
				label: "Severity",
				hint: issue.severitySource ? SEVERITY_SOURCE_HINT[issue.severitySource] : undefined,
			}).children(
				canTriage
					? SeveritySelect(h, view, issue.severity)
					: readValue(
							h,
							SeverityDot(h, issue.severity),
							issue.severity === null ? "Not set" : SEVERITY_LABEL[issue.severity],
						),
			),
			DetailRailRow(h, { label: "Priority" }).children(
				readValue(h, PriorityBarsIcon(h, priority, 12), PRIORITY_LABEL[priority]),
			),
			DetailRailRow(h, { label: "Assignee" }).children(ActorChip(h, issue.assignedActor)),
		),
		DetailRailGroup(h, "Scope").children(
			DetailRailField(h, { label: "Service", title: issue.serviceName }).children(
				ServiceLabel(h, {
					serviceName: issue.serviceName,
					dot: "sm",
					size: "sm",
					tone: "foreground",
				}),
			),
			DetailRailField(h, {
				label: "Environment",
				hint: environments.length > 0 ? "in this window" : undefined,
				title: Arr.join(
					Arr.map(environments, (env) => `${env.name} · ${env.count.toLocaleString("en-US")}`),
					"\n",
				),
			}).children(environmentValue(h, environments, windowCount)),
			issue.resolvedVersions.length > 0 &&
				DetailRailRow(h, {
					label: "Known builds",
					title: knownBuildsTitle,
				}).children(
					// Its own title too: a truncated value is otherwise titled by its text alone.
					Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true })
						.attr("title", knownBuildsTitle)
						.children(knownBuilds),
				),
			DetailRailRow(h, { label: "Issue ID" }).children(IssueIdCopy(h, view, issue.id)),
		),
		issue.kind === "error" && AffectedUsersGroup(h, view),
		DetailRailGroup(h, "Lease").children(LeaseGroup(h, view, issue, canClaim)),
	)
}
