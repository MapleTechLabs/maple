// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What the run reported (Effect UI), as `page/security/run/view-findings`: severity tabs over
 * severity groups, each finding opening in a side sheet; and the report sheet.
 */
import type {
	SecurityAuditFinding,
	SecurityAuditFindingsResponse as FindingsResponseSchema,
	SecurityAuditRunDetail,
} from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogHeader, DialogPanel, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { ParsedMarkdown } from "../../../../page/kit/markdown"
import { bucketOf, countByBucket, sectionsOf } from "../../../../page/security/kit/findings"
import {
	FINDING_STATUS_LABEL,
	gateOf,
	isLive,
	locationOf,
	REPORT_TITLE,
	type ReportDoc,
} from "../../../../page/security/kit/format"
import { AppRoute, hrefOf } from "../../../../route"
import { MessageResponse } from "../../../kit/MessageResponse"
import { SectionHeading } from "../../../kit/SectionHeading"
import { GateState } from "../kit/CodeParts"
import { FindingBody } from "../kit/FindingBody"
import { FindingBadge, FindingGroups, SeverityTabs, TrailingText } from "../kit/FindingsView"
import { PlaceholderRows } from "../Parts"
import { countOf } from "./derive"
import { RunMessage as Msg, type RunModel } from "./messages"

type H = Html.H<Msg>
type FindingsSlot = AsyncResult.AsyncResult<typeof FindingsResponseSchema.Type, LoadFailure>

/** New to this run, or carried from an earlier one; a triaged finding shows its triage. */
const SeenOf = (h: H, finding: SecurityAuditFinding, runId: string) =>
	finding.status !== "open"
		? Badge(h, { variant: "meta" }).children(FINDING_STATUS_LABEL[finding.status])
		: finding.firstSeenRunId === runId
			? Badge(h, { variant: "done" }).children("New")
			: TrailingText(h, "Seen before")

const CONFIDENCE_LABEL = { low: "low confidence", medium: "medium confidence", high: "" } as const

/** Only a doubt is worth a word: high confidence is the norm and stays quiet. */
const ConfidenceOf = (h: H, finding: SecurityAuditFinding) =>
	finding.record.verdict === "confirmed" && finding.record.confidence.score !== "high"
		? [TrailingText(h, CONFIDENCE_LABEL[finding.record.confidence.score], "hidden sm:inline")]
		: []

const REPORT_LINKS = [
	["report", "REPORT.md"],
	["findingsDetail", "FINDINGS-DETAIL.md"],
	["needsValidation", "NEEDS-VALIDATION.md"],
] as const

const ReportLinks = (h: H, run: SecurityAuditRunDetail) =>
	run.reports === null
		? []
		: [
				HStack(h, {
					gap: "3",
					align: "center",
					wrap: true,
					className: "px-4 py-2.5 text-xs",
				}).children(
					Typography(h, { tone: "muted" }).children("Reports:"),
					...Arr.map(REPORT_LINKS, ([report, label]) =>
						TextLinkButton(h, { tone: "muted", isMono: true, className: "underline" })
							.key(report)
							.on("click", Msg.ClickedReport({ report }))
							.children(label),
					),
				),
			]

const EmptyLine = (h: H, run: SecurityAuditRunDetail) => {
	const waiting = countOf(run, "candidate")
	return EmptyMessage(h).children(
		isLive(run)
			? waiting > 0
				? `Nothing verified yet. ${waiting} ${waiting === 1 ? "candidate is" : "candidates are"} waiting for a second model.`
				: "Nothing reported yet. Findings appear here as they are verified."
			: "This run reported no findings.",
	)
}

const FindingsList = (
	h: H,
	model: RunModel,
	runId: string,
	findings: ReadonlyArray<SecurityAuditFinding>,
) => {
	// A disproved finding stays in reach under any tab, in its folded group.
	const shown =
		model.severity === null
			? findings
			: Arr.filter(
					findings,
					(finding) => finding.verdict === "rejected" || bucketOf(finding) === model.severity,
				)
	return FindingGroups(h, {
		sections: sectionsOf(shown),
		collapsed: model.collapsed,
		onToggle: (bucket) => Msg.ToggledSection({ bucket }),
		label: "Findings of this run",
		row: (finding) => ({
			finding,
			open: { onClick: Msg.ClickedFinding({ fingerprint: finding.fingerprint }) },
			trailing: [...ConfidenceOf(h, finding), SeenOf(h, finding, runId)],
		}),
	})
}

const Failed = (h: H, failure: LoadFailure) => {
	const gate = gateOf(failure)
	return [
		gate === null
			? ErrorState(h, {
					failure,
					title: "Couldn't load this run's findings",
					onRetry: Msg.ClickedRetry(),
				})
			: GateState(h, gate),
	]
}

/** One panel: severity tabs in its header row, the groups, then the report links. */
export const FindingsSection = (h: H, model: RunModel, run: SecurityAuditRunDetail, findings: FindingsSlot) =>
	AsyncResult.matchWithError(findings, {
		onInitial: () => [
			Panel(h, { className: "min-w-0 overflow-hidden" }).children(
				PanelHeader(h, { title: "Findings" }),
				PlaceholderRows(h, 4),
			),
		],
		onError: (failure) => Failed(h, failure),
		onDefect: (defect) => Failed(h, toLoadFailure(defect)),
		onSuccess: ({ value }) => {
			const counts = countByBucket(value.findings)
			return [
				Panel(h, { className: "min-w-0 overflow-hidden" }).children(
					HStack(h, {
						align: "center",
						wrap: true,
						className: "gap-x-3 gap-y-2 border-b px-3 py-2",
					}).children(
						SectionHeading(h, { title: "Findings", as: "h3" }),
						...(value.findings.length === 0
							? []
							: [
									SeverityTabs(h, {
										counts,
										active: model.severity,
										onPick: (bucket) => Msg.PickedSeverity({ bucket }),
										label: "Severity",
									}),
								]),
						...(counts.rejected === 0
							? []
							: [TrailingText(h, `${counts.rejected} disproved`, "ml-auto")]),
					),
					value.findings.length === 0
						? EmptyLine(h, run)
						: FindingsList(h, model, run.id, value.findings),
					...ReportLinks(h, run),
				),
			]
		},
	})

export const FINDING_SHEET_ID = "security-run-finding"
export const REPORT_SHEET_ID = "security-run-report"

/** The open finding's record in a side sheet, with the way to its own page for triage. */
export const FindingSheet = (h: H, model: RunModel, finding: SecurityAuditFinding | null) =>
	Dialog(h, {
		key: FINDING_SHEET_ID,
		props: {
			id: FINDING_SHEET_ID,
			kind: "sheet",
			open: model.isFindingOpen && finding !== null,
			hasTrigger: false,
		},
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedFinding() : undefined),
		view: (dialog) =>
			(finding === null
				? null
				: DialogPortal(h, dialog, { side: "right", size: "wide" })?.children(
						DialogHeader(h, "sheet").children(
							HStack(h, { gap: "2", wrap: true }).children(
								FindingBadge(h, finding),
								Typography(h, { size: "xs", tone: "muted", mono: true }).children(
									locationOf(finding.record) ?? "",
								),
							),
							DialogTitle(h, "sheet", FINDING_SHEET_ID).children(finding.record.title),
							h.div.class("pt-1").children(
								LinkButton(
									h,
									{
										size: "sm",
										variant: "outline",
										href: hrefOf(
											AppRoute.SecurityFinding({
												targetId: finding.targetId,
												fingerprint: finding.fingerprint,
											}),
										),
									},
									["Open finding page", Icon(h, "ArrowRightIcon")],
								),
							),
						),
						DialogPanel(h, "sheet", FINDING_SHEET_ID).children(
							VStack(h, { gap: "4" }).children(...FindingBody(h, finding)),
						),
					)) ?? h.text(""),
	})

const REPORT_ORDER: ReadonlyArray<ReportDoc> = ["report", "findingsDetail", "needsValidation"]

/** The chosen report, laid out by the chat's markdown view; text it cannot parse stays plain text. */
export const ReportSheet = (h: H, model: RunModel, run: SecurityAuditRunDetail) => {
	const text = run.reports === null ? "" : run.reports[model.report]
	const parsed: ParsedMarkdown | null = model.parsedReports[REPORT_ORDER.indexOf(model.report)] ?? null
	return Dialog(h, {
		key: REPORT_SHEET_ID,
		props: { id: REPORT_SHEET_ID, kind: "sheet", open: model.isReportOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedReport() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { side: "right", size: "wide" })?.children(
				DialogHeader(h, "sheet").children(
					DialogTitle(h, "sheet", REPORT_SHEET_ID).children(REPORT_TITLE[model.report]),
				),
				DialogPanel(h, "sheet", REPORT_SHEET_ID).children(
					MessageResponse(h, parsed?.document ?? null, text, "text-sm"),
				),
			) ?? h.text(""),
	})
}
