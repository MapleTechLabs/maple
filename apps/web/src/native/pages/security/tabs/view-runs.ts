// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Runs tab (Effect UI), as `page/security/tabs/view-runs`: every run, newest first, narrowed to one target. */
import type { AiCardGate } from "@maple/domain/billing"
import type { SecurityAuditRun, SecurityAuditRunDetail, SecurityAuditTarget } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/ui/empty"
import { vstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { BUCKET_LABEL, type BucketCounts, SCORED_BUCKETS } from "../../../../page/security/kit/findings"
import {
	formatElapsed,
	formatUsd,
	isCancelled,
	isLive,
	PROFILE_LABEL,
	refLabel,
	RUN_KIND_LABEL,
	runElapsed,
	runToneOf,
	runTotalUsd,
	scopeLabel,
	shortId,
} from "../../../../page/security/kit/format"
import { stopSummaryOf } from "../../../../page/security/kit/outcome"
import { denialReason } from "../../../../page/kit/session-grants"
import { AppRoute, hrefOf } from "../../../../route"
import { AiCardAction } from "../../../kit/AiCardGate"
import { GatedControl } from "../../../kit/GatedControl"
import { ListEmpty } from "../../../kit/ListEmpty"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import { RepositoryName, RunStatusBadge } from "../kit/CodeParts"
import { BucketDot } from "../kit/FindingsView"
import { PlaceholderRows } from "../Parts"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import {
	coverageOf,
	latestDetailOf,
	RUN_LIST_CAP,
	repositoryOf,
	runCountsOf,
	runsForTab,
	runsForTarget,
	targetsOf,
} from "./derive"
import { TabsMessage as Msg, type TabsView } from "./messages"

type H = Html.H<Msg>

/** The status, and for a run that stopped short, why in one line. */
const StatusCell = (h: H, run: SecurityAuditRun) => {
	const reason =
		isLive(run) || run.status === "complete" || isCancelled(run)
			? null
			: run.status === "failed"
				? (run.error ?? "could not finish")
				: stopSummaryOf(run.incompleteReason)
	return VStack(h, { gap: "1", align: "start", shrink: true }).children(
		RunStatusBadge(h, run),
		...(reason === null
			? []
			: [
					h.span
						.attrs({ class: "max-w-48 truncate text-xs text-muted-foreground", title: reason })
						.children(reason),
				]),
	)
}

const Muted = (h: H, text: string, title?: string) =>
	h.span.attrs({ class: typographyClass({ size: "xs", tone: "muted" }), title }).children(text)

/** One dot and count per non-empty severity, so two runs compare at a glance. */
const FindingsCell = (
	h: H,
	counts: Readonly<{ buckets: BucketCounts; unverified: number }> | null,
	run: SecurityAuditRun,
) => {
	if (counts === null) return Muted(h, "", denialReason("security:manage"))
	const { buckets, unverified } = counts
	const shown = Arr.filter(SCORED_BUCKETS, (bucket) => buckets[bucket] > 0)
	if (shown.length === 0) return Muted(h, isLive(run) ? "" : "None")
	return HStack(h, {
		align: "center",
		justify: "end",
		wrap: true,
		as: "span",
		className: "gap-x-2.5 gap-y-1",
	})
		.attr(
			"title",
			Arr.join(
				[
					...Arr.map(
						shown,
						(bucket) => `${buckets[bucket]} ${Str.toLowerCase(BUCKET_LABEL[bucket])}`,
					),
					...(unverified === 0 ? [] : [`${unverified} of them estimated, not yet proven`]),
				],
				", ",
			),
		)
		.children(
			...Arr.map(shown, (bucket) =>
				HStack(h, {
					gap: "1",
					align: "center",
					inline: true,
					as: "span",
					className: typographyClass({ size: "xs", numeric: true }),
				})
					.key(bucket)
					.children(BucketDot(h, bucket), String(buckets[bucket])),
			),
		)
}

const CoverageCell = (h: H, run: SecurityAuditRun, detail: SecurityAuditRunDetail | null) => {
	if (detail === null || detail.unitTotal === 0) return Muted(h, "")
	const { closed, total } = coverageOf(detail)
	return HStack(h, { gap: "2", justify: "end" }).children(
		Meter(h, {
			value: closed,
			max: total,
			tone: runToneOf(run),
			className: "w-10",
			label: `${closed} of ${total} units closed`,
		}),
		Typography(h, { size: "xs", tone: "muted", numeric: true, className: "whitespace-nowrap" }).children(
			`${closed} / ${total}`,
		),
	)
}

const RunRow = (h: H, view: TabsView, run: SecurityAuditRun, targets: ReadonlyArray<SecurityAuditTarget>) => {
	const nowMs = view.model.nowMs
	const repository = repositoryOf(targets, run.targetId)
	return TableRow(h)
		.key(run.id)
		.children(
			TableCell(h, "max-sm:w-full max-sm:max-w-0").children(
				h.a
					.attrs({
						href: hrefOf(AppRoute.SecurityRun({ runId: run.id })),
						class: vstackClass({ shrink: true }),
					})
					.children(
						Typography(h, { size: "sm", mono: true }).children(`Run ${shortId(run.id)}`),
						Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
							Arr.join(
								[
									Str.toLowerCase(RUN_KIND_LABEL[run.kind]),
									PROFILE_LABEL[run.profile],
									scopeLabel(run.scopePaths),
								],
								" · ",
							),
						),
						// Phones drop the target and cost columns, so they ride under the run.
						h.span
							.class("truncate text-xs text-muted-foreground sm:hidden")
							.children(`${repository} · ${formatUsd(runTotalUsd(run))}`),
					),
			),
			TableCell(h, WIDE_COLUMN).children(
				VStack(h, { shrink: true, as: "span" }).children(
					RepositoryName(h, repository, "text-sm"),
					Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(
						refLabel(run.sourceRef),
					),
				),
			),
			TableCell(h).children(StatusCell(h, run)),
			TableCell(h, cn("text-right", WIDE_COLUMN)).children(
				FindingsCell(h, runCountsOf(view.data, run.id), run),
			),
			TableCell(h, cn("text-right", ROOMY_COLUMN)).children(
				CoverageCell(h, run, latestDetailOf(view.data, run.id)),
			),
			TableCell(
				h,
				cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
			).children(formatUsd(runTotalUsd(run))),
			TableCell(h, cn("text-right font-mono text-xs text-muted-foreground", WIDE_COLUMN)).children(
				VStack(h, { align: "end", as: "span" }).children(
					ListRelativeTime(h, {
						value: run.startedAt,
						nowMs,
						timeZone: view.timeZone,
						variant: "short",
					}),
					h.span.attr("title", "Duration").children(formatElapsed(runElapsed(run, nowMs))),
				),
			),
		)
}

const RunsToolbar = (
	h: H,
	view: TabsView,
	targets: ReadonlyArray<SecurityAuditTarget>,
	count: number,
	isCapped: boolean,
) => {
	const entries: ReadonlyArray<SelectEntry> = [
		{ _tag: "Item", item: { value: "all", label: "All targets" } },
		...Arr.map(targets, (target): SelectEntry => ({
			_tag: "Item",
			item: { value: target.id, label: target.repository },
		})),
	]
	return ListToolbar(h, {
		framed: true,
		leading: Select(h, {
			key: "security-runs-target",
			props: { id: "security-runs-target", value: view.data.runsSearch.target ?? "all", entries },
			onEmit: { ChangedValue: ({ value }) => Msg.PickedRunsTarget({ value }) },
			view: (select) =>
				h.div.class("contents").children(
					...SelectView(h, select, {
						entries,
						size: "sm",
						ariaLabel: "Target",
						className: "h-7 w-auto min-w-40 text-xs",
						renderValue: (value) => [
							Typography(h, { tone: "muted" }).children("Target "),
							value === "all" ? "All targets" : repositoryOf(targets, value),
						],
					}),
				),
		}),
		trailing: [ToolbarCount(h).children(isCapped ? `${RUN_LIST_CAP}+ runs` : countLabel(count, "run"))],
	})
}

/** "Start run" for the target the list is narrowed to. */
export const StartRunAction = (h: H, view: TabsView, aiCardGate: AiCardGate | null) => {
	const targetId = view.data.runsSearch.target
	const found = Arr.findFirst(targetsOf(view.data), (candidate) => candidate.id === targetId)
	if (Option.isNone(found)) return undefined
	const target = found.value
	const isRunning = Arr.some(runsForTarget(view.data, target.id), isLive)
	const starting = view.model.startingTargetId
	// The permission denial wins: the card link only takes a start button the viewer could use.
	return GatedControl(h, view, "security_audit:run", (isLocked) => {
		if (aiCardGate !== null && !isLocked) return AiCardAction(h, aiCardGate)
		const button = Button(
			h,
			{
				size: "sm",
				isLoading: starting === target.id,
				isDisabled: isLocked || isRunning || starting !== null,
			},
			[Icon(h, "MediaPlayIcon"), "Start run"],
		).attr("title", isRunning ? "One audit runs per target at a time" : undefined)
		return isLocked ? button : button.on("click", Msg.ClickedStartRun({ targetId: target.id }))
	})
}

/** No target yet: the way to add one, or to the overview for a member who cannot. */
const NoTargets = (h: H, view: TabsView) =>
	ListEmpty(h, {
		icon: "ShieldIcon",
		title: "No runs yet",
		description: ["Add a target, then start its first run."],
		actions: [
			GatedControl(h, view, "security_audit:run", (isDisabled) => {
				const button = Button(h, { size: "sm", isDisabled }, [Icon(h, "PlusIcon"), "Add target"])
				return isDisabled ? button : button.on("click", Msg.ClickedAddTarget())
			}),
		],
		frame: "dashed",
	})

export const RunsBody = (h: H, view: TabsView) => {
	const failed = (failure: Parameters<typeof ErrorState>[1]["failure"]) => [
		ErrorState(h, { failure, title: "Couldn't load runs", onRetry: Msg.ClickedRetry() }),
	]
	const targets = targetsOf(view.data)
	const { runs, isCapped } = runsForTab(view.data)
	const table = () =>
		Table(h, { variant: "bare", ariaLabel: "Audit runs" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Run"]),
					TableHead(h, ["Target"], WIDE_COLUMN),
					TableHead(h, ["Status"]),
					TableHead(h, ["Findings"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Coverage"], cn("text-right", ROOMY_COLUMN)),
					TableHead(h, ["Cost"], cn("text-right", WIDE_COLUMN)),
					TableHead(h, ["Started"], cn("text-right", WIDE_COLUMN)),
				),
			),
			TableBody(h).children(...Arr.map(runs, (run) => RunRow(h, view, run, targets))),
		)
	const frame = (content: View.Content<Msg>) => [
		BorderedBox(h, { as: "section", overflow: "hidden", card: true })
			.attr("aria-label", "Runs")
			.children(
				// Nothing to narrow until there is a target, as on the Findings tab.
				...(targets.length === 0 ? [] : [RunsToolbar(h, view, targets, runs.length, isCapped)]),
				content,
			),
	]
	// A failed load drops the table frame and draws the same error block as Overview and Findings.
	return AsyncResult.matchWithError(view.data.runs, {
		onInitial: () => frame(PlaceholderRows(h, 6)),
		onError: failed,
		onDefect: (defect) => failed(toLoadFailure(defect)),
		onSuccess: () =>
			frame(
				runs.length === 0
					? h.div
							.class("p-4")
							.children(
								targets.length === 0
									? NoTargets(h, view)
									: Empty(h, emptyFrameClass("dashed")).children(
											EmptyHeader(h).children(
												EmptyTitle(h).children("No runs yet"),
												EmptyDescription(h).children(
													"Runs start manually for now: pick a target and start one.",
												),
											),
										),
							)
					: table(),
			),
	})
}
