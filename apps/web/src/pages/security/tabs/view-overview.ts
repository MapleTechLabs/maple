/** The Overview tab (Effect UI), as `page/security/tabs/view-overview`: totals, targets, open leads, recent runs. */
import type { SecurityAuditFinding, SecurityAuditTarget } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { SkeletonSlowNote } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isUnverified } from "../kit/findings"
import {
	formatElapsed,
	formatUsd,
	isLive,
	locationOf,
	PROFILE_LABEL,
	RUN_KIND_LABEL,
	runTotalUsd,
} from "../kit/format"
import { stopSummaryOf } from "../kit/outcome"
import { liveLineOf } from "../kit/progress"
import { AppRoute, hrefOf } from "../../../route"
import { GatedControl } from "../../../kit/GatedControl"
import { GateState, RepositoryName, RunStatusBadge } from "../kit/CodeParts"
import { EstimatedSeverityBadge, UnverifiedChip } from "../kit/FindingsView"
import { Placeholder, PlaceholderRows, SecuritySeverityBadge } from "../Parts"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import {
	coverageAcross,
	findingsStateOf,
	fixedByRun,
	latestDetailOf,
	openLeads,
	runsOf,
	settingsOf,
} from "./derive"
import { TabsMessage as Msg, type TabsView } from "./messages"
import { AuditSteps, EmptyOnRamp } from "./view-empty"
import { Kpis, repositoryNameOf, runHref, SeverityLegend, TargetRow } from "./view-overview-kpis"

type H = Html.H<Msg>

const TargetsPanel = (h: H, view: TabsView, targets: ReadonlyArray<SecurityAuditTarget>) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Targets",
			action: HStack(h, {
				gap: "4",
				align: "center",
				as: "span",
				className: typographyClass({ size: "xs", tone: "muted" }),
			}).children(
				SeverityLegend(h),
				h.span.class("max-sm:hidden").children("One audit runs per target at a time"),
			),
		}),
		Table(h, { ariaLabel: "Audit targets" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Repository"]),
					TableHead(h, ["Last run"], WIDE_COLUMN),
					TableHead(h, ["Open leads"], WIDE_COLUMN),
					TableHead(h, ["Coverage"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Cost"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, [h.span.class("sr-only").children("Open")], cn("w-8", ROOMY_COLUMN)),
				),
			),
			TableBody(h).children(...Arr.map(targets, (target) => TargetRow(h, view, target))),
		),
	)

const findingHref = (finding: SecurityAuditFinding) =>
	hrefOf(AppRoute.SecurityFinding({ targetId: finding.targetId, fingerprint: finding.fingerprint }))

const ListLink = (h: H, href: string, children: View.Children<Msg>, key: string) =>
	h.li.key(key).children(
		SelectableRow(h, {
			href,
			isSelected: false,
			className: "flex items-center gap-4 px-4 py-3 hover:bg-surface-sunken active:bg-surface-sunken",
		}).children(...children),
	)

const FindingItem = (h: H, finding: SecurityAuditFinding, repository: string) =>
	ListLink(
		h,
		findingHref(finding),
		[
			h.span
				.class("w-16 shrink-0")
				.children(
					isUnverified(finding)
						? EstimatedSeverityBadge(h, finding)
						: finding.verdict === "needs_validation"
							? h.span
									.class("text-xs text-muted-foreground normal-case")
									.children("To validate")
							: finding.overallSeverity === null
								? ""
								: SecuritySeverityBadge(h, finding.overallSeverity),
				),
			VStack(h, { shrink: true, grow: true, as: "span" }).children(
				Typography(h, { size: "sm", truncate: true }).children(finding.record.title),
				Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
					Arr.join(
						Arr.filter([repository, locationOf(finding.record) ?? ""], (part) => part !== ""),
						" · ",
					),
				),
			),
			...(isUnverified(finding) ? [h.span.class("shrink-0").children(UnverifiedChip(h))] : []),
		],
		`${finding.targetId}/${finding.fingerprint}`,
	)

const TopFindingsList = (
	h: H,
	view: TabsView,
	findings: ReadonlyArray<SecurityAuditFinding>,
	targets: ReadonlyArray<SecurityAuditTarget>,
) => {
	const rows = openLeads(findings).slice(0, 5)
	const coverage = coverageAcross(view.data)
	return rows.length === 0
		? EmptyMessage(h).children(
				coverage === null
					? "No open leads yet"
					: `No open leads. The latest runs closed ${coverage.closed} of ${coverage.total} units.`,
			)
		: DividedList(h, { as: "ul", bordered: false }).children(
				...Arr.map(rows, (finding) =>
					FindingItem(h, finding, repositoryNameOf(targets, finding.targetId, "")),
				),
			)
}

/** Open leads: confirmed by severity, then the ones to validate. */
const TopFindingsPanel = (h: H, view: TabsView, targets: ReadonlyArray<SecurityAuditTarget>) => {
	const state = findingsStateOf(view.data)
	const body =
		state._tag === "Gated"
			? GateState(h, state.gate, "m-4")
			: state._tag === "Failed"
				? ErrorState(h, {
						failure: state.failure,
						title: "Couldn't load findings",
						variant: "inline",
						onRetry: Msg.ClickedRetry(),
					})
				: state._tag === "Loading"
					? PlaceholderRows(h, 4)
					: TopFindingsList(h, view, state.findings, targets)
	return Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Open leads",
			action: TextLink(h, {
				size: "xs",
				tone: "muted",
				href: hrefOf(AppRoute.SecurityCodeFindings({ search: {} })),
			}).children("All findings"),
		}),
		body,
	)
}

/** "2 fixed": what a run closed, nothing when it closed none. */
const fixedNote = (fixed: number): ReadonlyArray<string> => (fixed === 0 ? [] : [`${fixed} fixed`])

const RecentRunsPanel = (h: H, view: TabsView, targets: ReadonlyArray<SecurityAuditTarget>) => {
	const runs = runsOf(view.data).slice(0, 4)
	const state = findingsStateOf(view.data)
	const findings = state._tag === "Ready" ? state.findings : []
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load runs",
			variant: "inline",
			onRetry: Msg.ClickedRetry(),
		})
	return Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Recent runs",
			action: Typography(h, { size: "xs", tone: "muted" }).children("Manual runs only for now"),
		}),
		AsyncResult.matchWithError(view.data.runs, {
			onInitial: () => PlaceholderRows(h, 4),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: () =>
				runs.length === 0
					? EmptyMessage(h, { prose: true }).children("No runs yet. Start one from a target.")
					: DividedList(h, { as: "ul", bordered: false }).children(
							...Arr.map(runs, (run) => {
								const note = isLive(run)
									? liveLineOf(run, latestDetailOf(view.data, run.id), view.model.nowMs)
									: run.status === "failed"
										? "could not finish"
										: run.status === "incomplete"
											? stopSummaryOf(run.incompleteReason)
											: formatElapsed(
													Num.subtract(
														run.finishedAt ?? run.startedAt,
														run.startedAt,
													),
												)
								return ListLink(
									h,
									runHref(run),
									[
										VStack(h, { shrink: true, grow: true, as: "span" }).children(
											RepositoryName(
												h,
												repositoryNameOf(targets, run.targetId, "Removed target"),
												"text-sm",
											),
											Typography(h, {
												size: "xs",
												tone: "muted",
												truncate: true,
											}).children(
												Arr.join(
													[
														Str.toLowerCase(RUN_KIND_LABEL[run.kind]),
														PROFILE_LABEL[run.profile],
														note,
														...fixedNote(fixedByRun(findings, run.id)),
													],
													" · ",
												),
											),
										),
										h.span.class("shrink-0").children(RunStatusBadge(h, run)),
										h.span
											.class("w-20 text-right text-sm tabular-nums")
											.children(formatUsd(runTotalUsd(run))),
									],
									run.id,
								)
							}),
						),
		}),
	)
}

const OverviewLoading = (h: H) => [
	h.div
		.class("relative")
		.children(
			h.div
				.class("grid grid-cols-2 gap-px xl:grid-cols-4")
				.children(...Arr.makeBy(4, () => Placeholder(h, "h-24"))),
			SkeletonSlowNote(h, "absolute inset-x-0 top-full mt-1"),
		),
	Placeholder(h, "h-64 w-full"),
]

export const OverviewBody = (h: H, view: TabsView) => {
	const failed = (failure: Parameters<typeof ErrorState>[1]["failure"]) => [
		ErrorState(h, { failure, title: "Couldn't load audit targets", onRetry: Msg.ClickedRetry() }),
	]
	return AsyncResult.matchWithError(view.data.targets, {
		onInitial: () => OverviewLoading(h),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: ({ value: { targets } }) =>
			targets.length === 0
				? [EmptyOnRamp(h, view), AuditSteps(h)]
				: [
						Kpis(h, view),
						TargetsPanel(h, view, targets),
						Grid(h, { lg: 2, gap: "6" }).children(
							TopFindingsPanel(h, view, targets),
							RecentRunsPanel(h, view, targets),
						),
					],
	})
}

/** Admins add targets; anyone else sees it locked, with who can. */
export const AddTargetButton = (h: H, view: TabsView) =>
	GatedControl(h, view, "security_audit:run", (isDisabled) => {
		const button = Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), "Add target"])
		return isDisabled ? button : button.on("click", Msg.ClickedAddTarget())
	})

/** The Overview's actions: Spend & models once the settings are in, then Add target. */
export const OverviewActions = (h: H, view: TabsView) => {
	const add = AddTargetButton(h, view)
	if (settingsOf(view.data) === null) return add
	return HStack(h, { gap: "2" }).children(
		GatedControl(h, view, "security_audit:run", (isDisabled) => {
			const button = Button(h, { size: "sm", variant: "outline", isDisabled }, [
				Icon(h, "GearIcon"),
				"Spend & models",
			])
			return isDisabled ? button : button.on("click", Msg.ClickedSpendAndModels())
		}),
		add,
	)
}
