/**
 * The run page's body (Effect UI), as `page/security/run/view`: what it found first, how it ran
 * below (phases, totals, ledger, events), folded once it finished.
 */
import type {
	SecurityAuditEventsResponse as EventsResponseSchema,
	SecurityAuditFindingsResponse as FindingsResponseSchema,
	SecurityAuditRunDetail,
	SecurityAuditUnitsResponse as UnitsResponseSchema,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { CardButton } from "@maple/views/kit/CardButton"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { formatElapsed, formatUsd, isLive, runElapsed, runTotalUsd } from "../kit/format"
import { areasOf, gapCount, isDetailsOpen, phasesOf, verdictsOf } from "./derive"
import { RunMessage as Msg, type RunModel } from "./messages"
import { PhaseStrip, RunStats } from "./view-header"
import { EventsPanel, GapsPanel, LedgerPanel } from "./view-panels"

type H = Html.H<Msg>
type Slot<A> = AsyncResult.AsyncResult<A, LoadFailure>

/** The run's own reads beside the run itself. */
export type RunReads = Readonly<{
	events: Slot<typeof EventsResponseSchema.Type>
	units: Slot<typeof UnitsResponseSchema.Type>
	findings: Slot<typeof FindingsResponseSchema.Type>
}>

export const CancelDialog = (h: H, model: RunModel) =>
	ConfirmDialog(h, {
		id: "security-cancel-run",
		open: model.isCancelOpen,
		onClose: Msg.ClosedCancel(),
		title: "Cancel this run?",
		description:
			"The agents stop after the ones in flight. What the run found and closed is kept, and the rest is listed as gaps. What it spent so far is not refunded.",
		confirmLabel: "Cancel run",
		cancelLabel: "Keep running",
		isPending: model.busy === "cancel",
		onConfirm: Msg.ClickedConfirmCancel(),
	})

/** How the run ran, folded under one line once it finished: phases, totals, ledger and events. */
export const RunDetails = (
	h: H,
	model: RunModel,
	run: SecurityAuditRunDetail,
	reads: RunReads,
	timeZone: string,
) => {
	const isOpen = isDetailsOpen(model, run)
	const live = isLive(run)
	const gaps = gapCount(run)
	const summary = Arr.join(
		Arr.filter(
			[
				run.unitTotal === 0
					? null
					: `${Num.subtract(run.unitTotal, gaps)} of ${run.unitTotal} units closed`,
				gaps === 0 || live ? null : `${gaps} ${gaps === 1 ? "gap" : "gaps"}`,
				formatUsd(runTotalUsd(run)),
				formatElapsed(runElapsed(run, model.nowMs)),
			],
			(part) => part !== null,
		),
		" · ",
	)
	return VStack(h, { gap: "4", as: "section" })
		.attr("aria-label", "How the run ran")
		.children(
			CardButton(h, { className: "flex w-full items-center gap-2.5 p-4" })
				.attr("aria-expanded", isOpen ? "true" : "false")
				.on("click", Msg.ToggledDetails())
				.children(
					DisclosureChevron(h, { isOpen, size: 14, className: "text-muted-foreground" }),
					Typography(h, { size: "sm", weight: "medium" }).children("How the run ran"),
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(summary),
					h.span
						.class("ml-auto shrink-0 text-xs text-muted-foreground")
						.children(
							isOpen
								? "Hide"
								: live
									? "Coverage, cost and events"
									: "Phases, coverage, cost and events",
						),
				),
			...(isOpen
				? [
						// A live run draws its phases in the progress panel at the top of the page.
						...(live ? [] : [PhaseStrip(h, phasesOf(run))]),
						RunStats(
							h,
							run,
							AsyncResult.isSuccess(reads.findings)
								? verdictsOf(reads.findings.value.findings)
								: null,
							AsyncResult.isSuccess(reads.units) ? areasOf(reads.units.value.units) : null,
							model.nowMs,
						),
						run.unitTotal === 0
							? EventsPanel(h, model, reads.events, run, timeZone)
							: h.div
									.class("grid items-start gap-6 xl:grid-cols-[3fr_2fr]")
									.children(
										!live && gaps > 0 && !model.isLedgerOpen
											? GapsPanel(h, run, reads.units)
											: LedgerPanel(h, model, run, reads.units),
										EventsPanel(h, model, reads.events, run, timeZone),
									),
					]
				: []),
		)
}
