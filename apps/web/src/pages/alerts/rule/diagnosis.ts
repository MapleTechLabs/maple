// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rule's diagnosis: why it is (or is not) alerting, as steps with evidence and fixes. */
import type {
	AlertCheckDocument,
	AlertDeliveryEventDocument,
	AlertDestinationDocument,
	AlertIncidentDocument,
	AlertRuleDocument,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { countLabel, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import {
	buildDiagnosis,
	type DiagnosisStage,
	type DiagnosisStageStatus,
	diagnosisVerdict,
} from "@maple/web-data/alerts/diagnosis"
import { worstState } from "@maple/web-data/alerts/rule-status"
import type { AlertRuleStateRow } from "@maple/web-data/collections/alerts"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { Strip } from "@maple/views/kit/Rule"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { alertsHref } from "../../../kit/alert-links"
import { RuleMessage as Msg } from "./messages"
import type { RuleModel } from "./model"

type H = Html.H<Msg>

const STATUS_CLASS = new Map<DiagnosisStageStatus, string>([
	["pass", "text-severity-info"],
	["warn", "text-severity-warn"],
	["fail", "text-severity-error"],
	["unknown", "text-muted-foreground"],
])
const EVIDENCE_CAP = 4

const StageIcon = (h: H, status: DiagnosisStageStatus, size: number) =>
	Icon(h, status === "pass" ? "CheckIcon" : "CircleWarningIcon", {
		size,
		className: cn("shrink-0", STATUS_CLASS.get(status)),
	})

export type DiagnosisInputs = Readonly<{
	rule: AlertRuleDocument
	states: ReadonlyArray<AlertRuleStateRow>
	checks: ReadonlyArray<AlertCheckDocument>
	openIncidents: ReadonlyArray<AlertIncidentDocument>
	destinations: ReadonlyArray<AlertDestinationDocument>
	deliveryEvents: ReadonlyArray<AlertDeliveryEventDocument>
	now: number
	timeZone: string
}>

const StageAction = (h: H, action: NonNullable<DiagnosisStage["action"]>) =>
	action.kind === "enable"
		? Button(h, { variant: "outline", size: "xs" }, [action.label]).on(
				"click",
				Msg.ClickedToggleEnabled(),
			)
		: action.kind === "destinations"
			? LinkButton(h, { variant: "outline", size: "xs", href: alertsHref({}, "routing") }, [
					action.label,
				])
			: null

const StageRow = (h: H, model: RuleModel, stage: DiagnosisStage) => {
	const isProblematic = stage.status === "fail" || stage.status === "warn"
	const isOpen = model.stageOpen[stage.id] ?? isProblematic
	const showEvidence = isOpen && stage.evidence.length > 0
	const isEvidenceExpanded = model.stageEvidenceExpanded.includes(stage.id)
	const evidence = isEvidenceExpanded ? stage.evidence : stage.evidence.slice(0, EVIDENCE_CAP)
	const hiddenEvidence = Num.subtract(stage.evidence.length, evidence.length)
	return h.li
		.key(stage.id)
		.class(
			cn(
				"rounded-md px-2 py-1",
				stage.status === "fail" && "bg-severity-error-a1",
				stage.status === "warn" && "bg-severity-warn-a1",
			),
		)
		.children(
			HStack(h, { gap: "2.5" }).children(
				StageIcon(h, stage.status, 14),
				Pressable(h, { className: "flex min-w-0 flex-1 items-baseline gap-2 text-left" })
					.on("click", Msg.ClickedStage({ stageId: stage.id, isOpen: !isOpen }))
					.children(
						Typography(h, { size: "xs", weight: "medium", className: "shrink-0" }).children(
							stage.label,
						),
						h.span
							.class(
								cn(
									typographyClass({ size: "xs", truncate: true }),
									stage.status === "fail" ? "text-severity-error" : "text-muted-foreground",
								),
							)
							.children(stage.summary),
					),
				stage.action != null && StageAction(h, stage.action),
			),
			showEvidence &&
				h.ul.class("mt-1 space-y-0.5 pl-6.5").children(
					...Arr.map(evidence, (line) =>
						h.li.key(line).class("break-words text-xs text-muted-foreground").children(line),
					),
					hiddenEvidence > 0 &&
						h.li.children(
							TextLinkButton(h, { tone: "muted", size: "ui", weight: "medium" })
								.on("click", Msg.ClickedShowAllEvidence({ stageId: stage.id }))
								.children("+", String(hiddenEvidence), " more"),
						),
				),
		)
}

export const DiagnosisPanel = (h: H, model: RuleModel, inputs: DiagnosisInputs) => {
	const keys = [...new Set(Arr.map(inputs.states, (s) => s.group_key))].sort()
	// An anomaly rule's keys are a heartbeat and incident ids, not groups anyone picks.
	const groupKeys = keys.length > 1 && inputs.rule.signalType !== "anomaly" ? keys : []
	const activeGroup = model.selectedGroup ?? worstState(inputs.states)?.group_key ?? null
	const stages = buildDiagnosis({
		rule: inputs.rule,
		states: inputs.states,
		checks: inputs.checks,
		openIncidents: inputs.openIncidents,
		destinations: inputs.destinations,
		deliveryEvents: inputs.deliveryEvents,
		now: inputs.now,
		timeZone: inputs.timeZone,
		...(groupKeys.length > 0 && activeGroup != null ? { selectedGroupKey: activeGroup } : undefined),
	})
	const verdict = diagnosisVerdict(stages)
	const hasProblems = verdict.status !== "pass"
	const isOpen = model.isDiagnosisExpanded ?? hasProblems
	const problemStages = Arr.filter(stages, (s) => s.status === "fail" || s.status === "warn")
	const hasHiddenSteps = hasProblems && problemStages.length < stages.length
	const visibleStages = model.isShowingAllStages || !hasProblems ? stages : problemStages
	const passingCount = Arr.filter(stages, (s) => s.status === "pass").length
	const hiddenCount = Num.subtract(stages.length, problemStages.length)

	return Card(h, "overflow-hidden").children(
		Pressable(h, { className: "flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left" })
			.on("click", Msg.ClickedDiagnosisHeader({ isOpen }))
			.children(
				HStack(h, { gap: "2.5", shrink: true }).children(
					StageIcon(h, verdict.status, 16),
					h.div
						.class("min-w-0")
						.children(
							Typography(h, { size: "sm", weight: "medium", as: "p" }).children(
								verdict.status === "pass" ? "Rule is healthy" : "Why is this alert failing?",
							),
							Typography(h, { size: "xs", tone: "muted", truncate: true, as: "p" }).children(
								verdict.summary,
							),
						),
				),
				Icon(h, "ChevronDownIcon", {
					size: 16,
					className: cn(
						typographyClass({ tone: "muted", className: "shrink-0 transition-transform" }),
						isOpen && "rotate-180",
					),
				}),
			),
		isOpen &&
			Strip(h, { kind: "foot" }).children(
				groupKeys.length > 0 &&
					HStack(h, { gap: "2", align: "center", className: "mb-3" }).children(
						Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children("Group"),
						h.div.class("-my-1 min-w-0 flex-1 overflow-x-auto py-1").children(
							SegmentedSelect(h, {
								className: "w-max",
								value: activeGroup ?? groupKeys[0] ?? "",
								onChange: (value) => Msg.ClickedDiagnosisGroup({ groupKey: value }),
								options: Arr.map(groupKeys.slice(0, 8), (key) => ({
									value: key,
									label: key,
								})),
							}),
						),
					),
				h.ol
					.class("space-y-1")
					.children(Arr.map(visibleStages, (stage) => StageRow(h, model, stage))),
				hasHiddenSteps &&
					TextLinkButton(h, { tone: "muted", size: "ui", weight: "medium", className: "mt-1.5" })
						.on("click", Msg.ClickedShowAllStages())
						.children(
							Icon(h, "ChevronDownIcon", {
								className: cn(
									"shrink-0 transition-transform",
									model.isShowingAllStages && "rotate-180",
								),
							}),
							model.isShowingAllStages
								? "Show only issues"
								: passingCount === hiddenCount
									? `${countLabel(passingCount, "check")} passing`
									: `Show ${hiddenCount} more ${pluralize(hiddenCount, "step")}`,
						),
			),
	)
}
