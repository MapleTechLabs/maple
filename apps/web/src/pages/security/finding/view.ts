/** The finding page's pieces (Effect UI), as `page/security/finding/view`: the title, triage and facts. */
import type { SecurityAuditFinding, SecurityAuditTarget } from "@maple/domain/http"
import type { SecurityAuditRunId } from "@maple/domain/security-audit"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Badge } from "@maple/views/kit/Display"
import * as Field from "@maple/views/kit/Field"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import {
	FINDING_STATUS_LABEL,
	refLabel,
	SECURITY_SEVERITY_LABEL,
	shortId,
	VERDICT_LABEL,
} from "../kit/format"
import { denialReason } from "../../../kit/session-grants"
import { AppRoute, hrefOf } from "../../../route"
import { DetailTitle } from "../../../kit/DetailHeader"
import { RelativeTime } from "../../../kit/RelativeTime"
import { MetaItem } from "../kit/CodeParts"
import { FindingBadge } from "../kit/FindingsView"
import { SecuritySeverityBadge } from "../Parts"
import {
	currentTriageOf,
	FindingMessage as Msg,
	type FindingModel,
	pickedTriageOf,
	reasonErrorOf,
	TRIAGE_STATUSES,
} from "./messages"

type H = Html.H<Msg>

const TRIAGE_LABEL = { open: "Open", dismissed: "Dismiss", accepted_risk: "Accept risk" } as const

const runHref = (runId: SecurityAuditRunId) => hrefOf(AppRoute.SecurityRun({ runId }))

const HeaderBadges = (h: H, finding: SecurityAuditFinding) => [
	...(finding.overallSeverity !== null
		? [SecuritySeverityBadge(h, finding.overallSeverity)]
		: finding.estimatedSeverity !== null
			? [FindingBadge(h, finding)]
			: []),
	Badge(h, {
		variant:
			finding.verdict === "confirmed" ? "ok" : finding.verdict === "rejected" ? "muted" : "outline",
	}).children(VERDICT_LABEL[finding.verdict]),
	Badge(h, { variant: "meta" }).children(FINDING_STATUS_LABEL[finding.status]),
]

export const FindingTitle = (
	h: H,
	model: FindingModel,
	finding: SecurityAuditFinding,
	target: SecurityAuditTarget | null,
	timeZone: string,
) =>
	DetailTitle<Msg>(h, {
		kind: ["Finding"],
		title: [finding.record.title],
		meta: [
			...HeaderBadges(h, finding),
			HStack(h, {
				align: "center",
				wrap: true,
				className: "gap-x-3 gap-y-1 text-sm text-muted-foreground",
			}).children(
				MetaItem(h, "GithubIcon", [target?.repository ?? "Removed target"]),
				h.span.children(
					"first seen in ",
					TextLink(h, {
						href: runHref(finding.firstSeenRunId),
						tone: "inherit",
						isMono: true,
						className: "inline underline",
					}).children(`run ${shortId(finding.firstSeenRunId)}`),
				),
				h.span.children(
					"last seen ",
					RelativeTime(h, {
						value: finding.updatedAt,
						nowMs: model.nowMs,
						timeZone,
						variant: "short",
					}),
					" ago at ",
					Typography(h, { mono: true }).children(
						`${target?.branch ?? "branch"} @ ${refLabel(finding.lastSeenRef)}`,
					),
				),
			),
		],
	})

const ids: Field.FieldIds = {
	control: "security-triage-reason",
	label: "security-triage-reason-label",
	error: "security-triage-reason-error",
	description: "security-triage-reason-description",
}

export const TriagePanel = (h: H, model: FindingModel, finding: SecurityAuditFinding, canManage: boolean) => {
	if (!canManage)
		return DetailRailGroup(h, "Triage").children(
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(denialReason("security:manage")),
		)
	const picked = pickedTriageOf(model, finding)
	const isChange = picked !== currentTriageOf(finding) || finding.status === "fixed"
	const reasonError = model.isTriageSubmitted ? reasonErrorOf(model.reason.value) : null
	const state = Field.stateOf(model.reason, reasonError !== null)
	return DetailRailGroup(h, "Triage").children(
		h.form
			.class(vstackClass({ gap: "3" }))
			.on("submit", Msg.SubmittedTriage())
			.children(
				ToggleGroup(h, {
					label: "Status",
					values: [picked],
					highlightedIndex: model.highlightedIndex,
					onClick: (value, index) =>
						Msg.PickedTriage({
							status: value === "dismissed" || value === "accepted_risk" ? value : "open",
							index,
						}),
					onArrow: (index) => Msg.MovedTriage({ index }),
					items: Arr.map(TRIAGE_STATUSES, (status) => ({
						value: status,
						label: TRIAGE_LABEL[status],
					})),
					variant: "outline",
					size: "xs",
					className: "w-full",
					itemClassName: "min-w-0 flex-1 px-1",
				}),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					finding.status === "fixed"
						? "A later run no longer finds this. Reopen it, dismiss it or accept the risk."
						: "Fixed is set by a later run that no longer finds this fingerprint. A fixed finding reopens if it comes back.",
				),
				Field.Field(h, { state }).children(
					Field.FieldLabel(h, { ids, state }).children("Reason"),
					Textarea(h, { id: ids.control })
						.attrs({
							placeholder:
								picked !== "open"
									? "Why is this being dismissed or accepted?"
									: finding.status === "open"
										? "Pick Dismiss or Accept risk, then say why"
										: "Why is this being reopened?",
							"aria-labelledby": ids.label,
							"aria-describedby": reasonError === null ? (ids.description ?? "") : ids.error,
							"aria-invalid": reasonError === null ? "false" : "true",
							rows: "3",
						})
						.value(model.reason.value)
						.on("input", ({ value }) => Msg.ChangedReason({ value }))
						.on("blur", Msg.BlurredReason()),
					reasonError === null
						? Field.FieldDescription(h, { ids, state }).children(
								"Required. Recorded in the organization's audit log with your name.",
							)
						: Field.FieldError(h, { ids, state }).attr("role", "alert").children(reasonError),
				),
				Button(
					h,
					{
						type: "submit",
						variant: "outline",
						isLoading: model.isSaving,
						isDisabled: !isChange || model.isSaving,
						className: "w-full",
					},
					["Update status"],
				),
			),
	)
}

const RailValue = (h: H, text: string) =>
	Typography(h, { size: "sm", truncate: true, className: "capitalize" }).children(text)

const RunLink = (h: H, runId: SecurityAuditRunId) =>
	TextLink(h, { size: "sm", href: runHref(runId), tone: "inherit", isMono: true }).children(
		`run ${shortId(runId)}`,
	)

type Clock = Readonly<{ timeZone: string; nowMs: number }>

const ActivityItem = (h: H, text: string, at: number, clock: Clock) =>
	VStack(h, { gap: "0.5", as: "li", className: "border-l-2 pl-3" })
		.key(`${at}-${text}`)
		.children(
			Typography(h, { size: "sm" }).children(text),
			Timestamp(h, { value: at, ...clock, className: typographyClass({ size: "xs", tone: "muted" }) }),
		)

/** What the record says happened to it, newest first. */
const Activity = (h: H, finding: SecurityAuditFinding, clock: Clock) =>
	h.ol.class(vstackClass({ gap: "3" })).children(
		...(finding.statusChangedAt === null
			? []
			: [
					ActivityItem(
						h,
						`Marked ${Str.toLowerCase(FINDING_STATUS_LABEL[finding.status])}${finding.statusReason === null ? "" : `: ${finding.statusReason}`}`,
						finding.statusChangedAt,
						clock,
					),
				]),
		...(finding.lastSeenRunId === finding.firstSeenRunId
			? []
			: [
					ActivityItem(
						h,
						`Seen again in run ${shortId(finding.lastSeenRunId)}.`,
						finding.updatedAt,
						clock,
					),
				]),
		ActivityItem(
			h,
			// Each run overwrites the verdict, so only a finding seen once still has its first one.
			finding.lastSeenRunId === finding.firstSeenRunId
				? `Reported in run ${shortId(finding.firstSeenRunId)} with the verdict ${Str.toLowerCase(VERDICT_LABEL[finding.verdict])}.`
				: `Reported in run ${shortId(finding.firstSeenRunId)}.`,
			finding.createdAt,
			clock,
		),
	)

export const DetailsPanel = (
	h: H,
	model: FindingModel,
	finding: SecurityAuditFinding,
	target: SecurityAuditTarget | null,
	timeZone: string,
) => {
	const { record } = finding
	return h.div.children(
		DetailRailGroup(h, "Details").children(
			...(finding.overallSeverity === null
				? []
				: [
						DetailRailRow(h, { label: "Severity" }).children(
							RailValue(h, SECURITY_SEVERITY_LABEL[finding.overallSeverity]),
						),
					]),
			...(record.verdict === "confirmed"
				? [
						DetailRailRow(h, { label: "Likelihood" }).children(
							RailValue(h, record.severity.likelihood.score),
						),
						DetailRailRow(h, { label: "Impact" }).children(
							RailValue(h, record.severity.impact.score),
						),
						DetailRailRow(h, { label: "Confidence" }).children(
							RailValue(h, record.confidence.score),
						),
					]
				: []),
			DetailRailRow(h, { label: "Target" }).children(
				Typography(h, { truncate: true })
					.attr("title", target?.repository ?? "")
					.children(target === null ? "Removed target" : `${target.repository} · ${target.branch}`),
			),
			DetailRailRow(h, { label: "First seen" }).children(RunLink(h, finding.firstSeenRunId)),
			DetailRailRow(h, { label: "Last seen" }).children(RunLink(h, finding.lastSeenRunId)),
			DetailRailRow(h, { label: "Fingerprint", title: finding.fingerprint }).children(
				Typography(h, { size: "xs", mono: true, truncate: true }).children(finding.fingerprint),
				CopyButton(h, {
					key: `fingerprint-${finding.fingerprint}`,
					props: { value: finding.fingerprint, label: "fingerprint", className: "ml-1 shrink-0" },
				}),
			),
		),
		DetailRailGroup(h, "Activity").children(Activity(h, finding, { timeZone, nowMs: model.nowMs })),
	)
}
