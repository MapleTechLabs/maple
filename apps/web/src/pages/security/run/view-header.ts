/** The run's title block, stop banner, phase strip and totals (Effect UI), as `page/security/run/view-header`. */
import type { AiCardGate } from "@maple/domain/billing"
import type { SecurityAuditRunDetail, SecurityAuditTarget, SecurityAuditUnit } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { executionModeLine, securityAuditRanModelLabel } from "@maple/domain/security-audit"
import type { Html } from "effect/ui/html"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Number as Num, Array as Arr } from "effect"
import {
	formatElapsed,
	formatUsd,
	isCancelled,
	isLive,
	PROFILE_LABEL,
	refLabel,
	RUN_KIND_LABEL,
	runElapsed,
	runTotalUsd,
	scopeLabel,
} from "../kit/format"
import { leadsLine, leftOutNoteOf, type StopAction, type StopNote, stopNoteOf } from "../kit/outcome"
import { AppRoute, hrefOf } from "../../../route"
import { AiCardAction } from "../../../kit/AiCardGate"
import { BILLING_HREF } from "../../../kit/billing/ai-card-gate"
import { DetailTitle } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { IconTile, MetaItem, RunStatusBadge } from "../kit/CodeParts"
import { Placeholder } from "../Parts"
import { countOf, gapCount, gapUnits, type Phase, type PhaseState, type Verdicts } from "./derive"
import { RunMessage as Msg, type RunModel } from "./messages"

type H = Html.H<Msg>

/** What the header reads beside the run: the page's state, the viewer and the AI card gate. */
export type RunViewer = Readonly<{
	model: RunModel
	grants: ReadonlyArray<Policy.Permission>
	aiCardGate: AiCardGate | null
}>

export const RunTitle = (
	h: H,
	run: SecurityAuditRunDetail,
	target: SecurityAuditTarget | null,
	nowMs: number,
	timeZone: string,
) => {
	const time = isLive(run)
		? [Timestamp(h, { value: run.startedAt, timeZone, nowMs, format: "relative", prefix: "started" })]
		: [
				Timestamp(h, { value: run.startedAt, timeZone, nowMs }),
				" to ",
				Timestamp(h, { value: run.finishedAt ?? run.startedAt, timeZone, nowMs }),
				` · ${formatElapsed(runElapsed(run, nowMs))}`,
			]
	return DetailTitle<Msg>(h, {
		kind: ["Audit run", RUN_KIND_LABEL[run.kind]],
		title: [
			HStack(h, { gap: "2.5", shrink: true, as: "span" }).children(
				IconTile(h, "GithubIcon"),
				Typography(h, { truncate: true }).children(target?.repository ?? "Audit run"),
			),
		],
		titleText: target?.repository ?? "Audit run",
		adornment: RunStatusBadge(h, run),
		meta: [
			HStack(h, {
				align: "center",
				wrap: true,
				className: "gap-x-4 gap-y-1 text-sm text-muted-foreground",
			}).children(
				MetaItem(h, "BranchForkIcon", [`${target?.branch ?? "branch"} @ ${refLabel(run.sourceRef)}`]),
				MetaItem(h, run.scopePaths.length === 0 ? null : "FolderIcon", [
					h.span.attr("title", Arr.join(run.scopePaths, "\n")).children(scopeLabel(run.scopePaths)),
				]),
				MetaItem(h, null, [PROFILE_LABEL[run.profile]]),
				...(run.discoveryModel === null
					? []
					: [
							MetaItem(h, null, [
								run.validationModel === null
									? securityAuditRanModelLabel(run.discoveryModel)
									: `${securityAuditRanModelLabel(run.discoveryModel)}, verified by ${securityAuditRanModelLabel(run.validationModel)}`,
							]),
						]),
				MetaItem(h, "ClockIcon", time),
			),
			// Why execution-bound leads stay unvalidated: the run's own label, one quiet line.
			...(run.executionProfile === null
				? []
				: [
						h.p
							.class("w-full text-sm text-muted-foreground")
							.children(MetaItem(h, "FileCodeIcon", [executionModeLine(run.executionProfile)])),
					]),
		],
	})
}

export const RunActions = (h: H, viewer: RunViewer, run: SecurityAuditRunDetail) =>
	HStack(h, { gap: "2" }).children(
		...(run.reports === null
			? []
			: [
					Button(h, { size: "sm", variant: "outline" }, [Icon(h, "FileIcon"), "Report"]).on(
						"click",
						Msg.ClickedReport({ report: "report" }),
					),
				]),
		// A new run spends AI credits: while that waits on a card, the start asks for one. The
		// permission denial still wins, so the link only takes a start the viewer could use.
		GatedControl(h, viewer, "security_audit:run", (isLocked) => {
			if (!isLive(run) && viewer.aiCardGate !== null && !isLocked)
				return AiCardAction(h, viewer.aiCardGate)
			const isDisabled = isLocked || viewer.model.busy !== null
			if (isLive(run)) {
				const cancel = Button(h, { size: "sm", variant: "destructive-outline", isDisabled }, [
					"Cancel run",
				])
				return isLocked ? cancel : cancel.on("click", Msg.ClickedCancel())
			}
			const start = Button(h, { size: "sm", isLoading: viewer.model.busy === "start", isDisabled }, [
				Icon(h, "MediaPlayIcon"),
				"Start run",
			])
			return isLocked ? start : start.on("click", Msg.ClickedStartRun())
		}),
	)

const StopActionControl = (h: H, viewer: RunViewer, action: StopAction) => {
	if (!Policy.can(viewer.grants, "security_audit:run") || action === null) return []
	const control =
		action === "start"
			? viewer.aiCardGate === null
				? Button(
						h,
						{
							size: "sm",
							variant: "outline",
							isLoading: viewer.model.busy === "start",
							isDisabled: viewer.model.busy !== null,
						},
						["Start run"],
					).on("click", Msg.ClickedStartRun())
				: AiCardAction(h, viewer.aiCardGate)
			: action === "credits"
				? LinkButton(h, { size: "sm", variant: "outline", href: BILLING_HREF }, ["Add credits"])
				: LinkButton(h, { size: "sm", variant: "outline", href: hrefOf(AppRoute.SecurityCode()) }, [
						action === "limit" ? "Raise the limit" : "Spend & models",
					])
	return [AlertAction(h).children(control)]
}

const NOTE_ICON = {
	info: "CircleInfoIcon",
	warn: "AlertWarningIcon",
	crit: "CircleWarningIcon",
} satisfies Record<StopNote["tone"], IconName>

const NoteBanner = (h: H, viewer: RunViewer, note: StopNote) =>
	Alert(h, note.tone === "info" ? {} : { variant: note.tone }).children(
		Icon(h, NOTE_ICON[note.tone]),
		AlertTitle(h).children(note.title),
		AlertDescription(h).children(note.body),
		...StopActionControl(h, viewer, note.action),
	)

/** Why a finished run stopped short or left units out, and what to do next. */
export const StopBanner = (
	h: H,
	viewer: RunViewer,
	run: SecurityAuditRunDetail,
	/** Null while they are being read. */
	units: ReadonlyArray<SecurityAuditUnit> | null,
) => {
	if (isLive(run)) return []
	if (run.status === "failed")
		return [
			Alert(h, { variant: "crit" }).children(
				Icon(h, "CircleWarningIcon"),
				AlertTitle(h).children("The audit could not finish"),
				AlertDescription(h).children(
					run.error ?? "The run failed before it wrote its results. Start it again to retry.",
				),
				...StopActionControl(h, viewer, "start"),
			),
		]
	if (isCancelled(run))
		return [
			Alert(h, {}).children(
				Icon(h, "CircleInfoIcon"),
				AlertTitle(h).children("Cancelled"),
				AlertDescription(h).children(
					"An admin stopped this run. What it found and closed is kept. Start a new run to finish the audit.",
				),
			),
		]
	const gaps = gapCount(run)
	const note =
		run.status === "incomplete"
			? stopNoteOf(run.incompleteReason, gaps)
			: leftOutNoteOf(gaps, units === null ? null : gapUnits(units))
	return note === null ? [] : [NoteBanner(h, viewer, note)]
}

const PHASE_BAR = {
	done: "bg-severity-info",
	active: "bg-severity-debug",
	warn: "bg-severity-warn",
	stopped: "bg-severity-error",
	pending: "bg-transparent",
	skipped: "bg-transparent",
} satisfies Record<PhaseState, string>

const PhaseMark = (h: H, state: PhaseState) => {
	switch (state) {
		case "done":
			return Icon(h, "CircleCheckIcon", { size: 16, className: "text-severity-info" })
		case "warn":
			return Icon(h, "AlertWarningIcon", { size: 16, className: "text-severity-warn" })
		case "stopped":
			return Icon(h, "CircleXmarkIcon", { size: 16, className: "text-severity-error" })
		case "active":
			return HStack(h, {
				align: "center",
				justify: "center",
				as: "span",
				className: "size-4 rounded-full border-2 border-severity-debug",
			})
				.attr("aria-hidden", "true")
				.children(StatusDot(h, { tone: "done" }))
		case "pending":
		case "skipped":
			return h.span.attrs({
				"aria-hidden": "true",
				class: "size-4 rounded-full border-2 border-foreground-faint",
			})
	}
}

const PHASE_STATE_LABEL = {
	done: "done",
	active: "in progress",
	warn: "finished with gaps",
	stopped: "stopped here",
	pending: "not started",
	skipped: "skipped",
} satisfies Record<PhaseState, string>

/** A static strip: the active phase is marked, never animated. `isFlush` sits inside a panel. */
export const PhaseStrip = (h: H, phases: ReadonlyArray<Phase>, isFlush = false) =>
	h.ol
		.attrs({
			"aria-label": "Run phases",
			// Phases wrap onto more rows as the column narrows; each row fills its width.
			class: cn(
				"flex flex-wrap gap-px overflow-hidden bg-border",
				isFlush ? "border-b" : "rounded-md border",
			),
		})
		.children(
			...Arr.map(phases, (phase) =>
				VStack(h, {
					as: "li",
					grow: true,
					gap: "2",
					className: cn("min-w-44 bg-card px-4 py-3", phase.state === "active" && "bg-muted"),
				})
					.key(phase.name)
					.attrs({ "aria-label": `${phase.name}, ${PHASE_STATE_LABEL[phase.state]}` })
					.children(
						HStack(h, {
							as: "span",
							shrink: true,
							gap: "2",
							className: cn(
								"text-sm",
								phase.state === "pending" || phase.state === "skipped"
									? "text-muted-foreground"
									: "font-medium",
							),
						}).children(
							PhaseMark(h, phase.state),
							Typography(h, { truncate: true }).children(phase.name),
						),
						h.span
							.attrs({
								"aria-hidden": "true",
								class: "h-1 w-full overflow-hidden rounded-full bg-muted",
							})
							.children(
								h.span
									.class(cn("block h-full", PHASE_BAR[phase.state]))
									.attr("style", `width: ${Num.multiply(phase.fraction, 100)}%`),
							),
						Typography(h, { size: "xs", tone: "muted" }).children(phase.detail),
					),
			),
		)

export const RunStats = (
	h: H,
	run: SecurityAuditRunDetail,
	verdicts: Verdicts | null,
	areas: number | null,
	nowMs: number,
) => {
	const live = isLive(run)
	const gaps = gapCount(run)
	const closed = Num.subtract(run.unitTotal, gaps)
	const tokens = `${formatNumber(run.inputTokens)} input · ${formatNumber(run.outputTokens)} output tokens`
	const leads = verdicts === null ? null : Num.sum(verdicts.confirmed, verdicts.needsValidation)
	const claimed = countOf(run, "candidate")
	return StatRail(h, { columns: 4 }).children(
		StatRailItem(h, {
			eyebrow: "Leads",
			value: leads === null ? Placeholder(h, "h-7 w-10") : String(leads),
			compact: true,
			subline:
				verdicts === null
					? undefined
					: live
						? `${leadsLine(verdicts.confirmed, verdicts.needsValidation)} · ${countLabel(claimed, "unit")} with claims`
						: Arr.join(
								[
									leadsLine(verdicts.confirmed, verdicts.needsValidation),
									...(verdicts.rejected === 0 ? [] : [`${verdicts.rejected} disproved`]),
								],
								" · ",
							),
		}),
		StatRailItem(h, {
			eyebrow: "Coverage",
			value: run.unitTotal === 0 ? "Not mapped" : `${closed} / ${run.unitTotal}`,
			hint: run.unitTotal === 0 ? undefined : "units",
			compact: true,
			subline:
				run.unitTotal === 0
					? live
						? "mapping the code"
						: "no units were planned"
					: VStack(h, { gap: "1.5", as: "span" }).children(
							Meter(h, {
								value: closed,
								max: run.unitTotal,
								tone: gaps > 0 && !live ? "warn" : undefined,
								label: `${closed} of ${run.unitTotal} units closed`,
							}),
							Arr.join(
								[
									...(areas === null || areas === 0
										? []
										: [`${areas} ${areas === 1 ? "area" : "areas"}`]),
									gaps === 0
										? "no gaps"
										: `${gaps} ${live ? "still open" : gaps === 1 ? "gap" : "gaps"}`,
								],
								" · ",
							),
						),
		}),
		StatRailItem(h, {
			eyebrow: live ? "Cost so far" : "Cost",
			value: h.span.attr("title", tokens).children(formatUsd(runTotalUsd(run))),
			compact: true,
			subline:
				run.costUsd === null
					? live
						? "no cost reported yet"
						: "not reported by the provider"
					: `${formatUsd(run.costUsd)} models · ${formatUsd(run.sandboxUsd)} sandbox`,
		}),
		StatRailItem(h, {
			eyebrow: live ? "Running for" : "Duration",
			value: formatElapsed(runElapsed(run, nowMs)),
			compact: true,
			subline: `${formatNumber(run.invocationsSpent)} ${run.invocationsSpent === 1 ? "agent" : "agents"} run`,
		}),
	)
}
