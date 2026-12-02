// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A code audit finding's own record (Effect UI), as `page/security/kit/finding-body`: what is
 * wrong, the trace, how it is exploited, how to fix it.
 */
import type { SecurityAuditFinding } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/ui/rule"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import type { FindingRecord } from "../../../../page/security/kit/format"

type Confirmed = Extract<FindingRecord, { verdict: "confirmed" }>
type NeedsValidation = Extract<FindingRecord, { verdict: "needs_validation" }>
type Rejected = Extract<FindingRecord, { verdict: "rejected" }>

const Section = <M>(h: Html.H<M>, title: string, hint: string | null, children: View.Children<M>) =>
	Panel(h, { className: "overflow-hidden" }).children(
		PanelHeader(
			h,
			hint === null
				? { title }
				: { title, action: Typography(h, { size: "xs", tone: "muted" }).children(hint) },
		),
		VStack(h, { gap: "4", className: "px-4 py-4" }).children(...children),
	)

const Prose = <M>(h: Html.H<M>, text: string, className?: string) =>
	h.p.class(cn("whitespace-pre-line text-sm leading-relaxed", className)).children(text)

const Labelled = <M>(h: Html.H<M>, label: string, text: string) =>
	VStack(h, { gap: "1.5", className: stripClass("box") }).children(
		Eyebrow(h, { as: "div" }, [label]),
		Typography(h, { size: "sm", as: "p" }).children(text),
	)

const CodeBlock = <M>(h: Html.H<M>, text: string, label?: string) =>
	h.div
		.class("overflow-hidden rounded-md border bg-surface-sunken")
		.children(
			...(label === undefined
				? []
				: [
						h.div
							.class("border-b px-3 py-1.5 font-mono text-xs text-muted-foreground")
							.children(label),
					]),
			h.pre.class("overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed").children(text),
		)

const CONDITION_LABEL = {
	authentication_level: "authentication level",
	authorization_role: "authorization role",
	user_interaction: "user interaction",
	system_configuration: "system configuration",
	network_routing: "network routing",
	environmental_dependency: "environment",
	data_state: "data state",
	timing_dependency: "timing",
	third_party_dependency: "third party",
} satisfies Record<Confirmed["conditions"][number]["kind"], string>

const WhatIsWrong = <M>(h: Html.H<M>, record: FindingRecord) =>
	Section(h, "What is wrong", null, [
		Prose(h, record.description),
		h.div
			.class("grid gap-3 md:grid-cols-2")
			.children(
				...(record.verdict === "confirmed"
					? [
							Labelled(h, "Root cause", record.root_cause),
							Labelled(h, "Intended behavior", record.intended_behavior),
						]
					: [Labelled(h, "Claimed root cause", record.claimed_root_cause)]),
			),
	])

const TraceAndEvidence = <M>(h: Html.H<M>, record: FindingRecord) => {
	const files = new Set([
		...Arr.map(record.trace, (step) => step.file),
		...Arr.map(record.evidence, (item) => item.file),
	])
	return Section(
		h,
		"Trace and evidence",
		`${files.size} ${files.size === 1 ? "file" : "files"} · every cited line re-read by the validator`,
		[
			...Arr.map(record.trace, (step, index) =>
				VStack(h, { gap: "1" })
					.key(`trace-${index}`)
					.children(
						HStack(h, { gap: "2", wrap: true }).children(
							Badge(h, { variant: "tag" }).children(step.kind),
							Typography(h, { size: "sm", mono: true }).children(`${step.file}:${step.line}`),
							Typography(h, { size: "xs", tone: "muted", mono: true }).children(step.scope),
						),
						Typography(h, { size: "sm", tone: "muted", as: "p" }).children(step.description),
					),
			),
			...(record.evidence.length === 0
				? []
				: [
						VStack(h, { gap: "2", className: "border-t pt-3" }).children(
							Eyebrow(h, { as: "div" }, ["Evidence"]),
							...Arr.map(record.evidence, (item, index) =>
								VStack(h, { gap: "0.5" })
									.key(`evidence-${index}`)
									.children(
										Typography(h, { size: "sm", mono: true }).children(
											`${item.file}:${item.line}`,
										),
										Typography(h, { size: "sm", tone: "muted" }).children(
											item.description,
										),
									),
							),
						),
					]),
		],
	)
}

const Exploitation = <M>(h: Html.H<M>, record: Confirmed) =>
	Section(h, "How it is exploited", null, [
		Prose(h, record.execution.attacker_perspective),
		...(record.conditions.length === 0
			? []
			: [
					HStack(h, { gap: "2", wrap: true, className: typographyClass({ size: "xs" }) }).children(
						Typography(h, { tone: "muted" }).children("Conditions"),
						...Arr.map(record.conditions, (condition, index) =>
							Badge(h, { variant: "meta", className: "h-auto whitespace-normal py-0.5" })
								.key(`c-${index}`)
								.children(`${CONDITION_LABEL[condition.kind]}: ${condition.description}`),
						),
					),
				]),
		...Arr.map(record.execution.payloads, (payload) => CodeBlock(h, payload)),
		...(record.execution.instructions.length === 0
			? []
			: [
					h.ol
						.class("flex list-decimal flex-col gap-1.5 pl-5 text-sm")
						.children(
							...Arr.map(record.execution.instructions, (step, index) =>
								h.li.key(`i-${index}`).children(step),
							),
						),
				]),
		VStack(h, { gap: "1", className: "border-l-2 pl-3" }).children(
			Eyebrow(h, { as: "div" }, ["Observed result"]),
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(record.execution.observed_result),
		),
	])

const Assessment = <M>(h: Html.H<M>, record: Confirmed) =>
	Section(h, "Assessment", "The agent that checks a finding never found it", [
		h.div
			.class("grid gap-3 md:grid-cols-3")
			.children(
				Labelled(
					h,
					`Likelihood · ${record.severity.likelihood.score}`,
					record.severity.likelihood.reason,
				),
				Labelled(h, `Impact · ${record.severity.impact.score}`, record.severity.impact.reason),
				Labelled(h, `Confidence · ${record.confidence.score}`, record.confidence.reason),
			),
	])

const Remediation = <M>(h: Html.H<M>, record: Confirmed) =>
	Section(h, "How to fix it", null, [
		Prose(h, record.remediation.strategy),
		...Arr.map(record.remediation.code_changes ?? [], (change) =>
			CodeBlock(h, change.fixed_code, change.file_name),
		),
	])

/** What to run to prove or disprove it: the first thing a reader of an unproven lead needs. */
const CheckIt = <M>(h: Html.H<M>, record: NeedsValidation) =>
	Section(h, "Check it", "Found by reading the code. Not run, so not proven.", [
		...(record.validation_plan.local === undefined
			? []
			: [Labelled(h, "Locally", record.validation_plan.local)]),
		...(record.validation_plan.deployment === undefined
			? []
			: [Labelled(h, "On a deployment", record.validation_plan.deployment)]),
		...(record.validation_plan.local === undefined && record.validation_plan.deployment === undefined
			? [Prose(h, "The audit left no check for this lead. Use the trace below to reproduce it.")]
			: []),
	])

const WhyNotProven = <M>(h: Html.H<M>, record: NeedsValidation) =>
	record.blockers.length === 0
		? []
		: [
				Section(h, "Why it is not proven", null, [
					VStack(h, { gap: "1.5", as: "ul", className: "list-disc pl-5 text-sm" }).children(
						...Arr.map(record.blockers, (blocker, index) =>
							h.li.key(`b-${index}`).children(blocker),
						),
					),
				]),
			]

const Rejection = <M>(h: Html.H<M>, record: Rejected) =>
	Section(h, "Why it was rejected", "A second model disproved the claim", [Prose(h, record.reason)])

export const FindingBody = <M>(h: Html.H<M>, finding: SecurityAuditFinding) => {
	const { record } = finding
	switch (record.verdict) {
		case "confirmed":
			return [
				WhatIsWrong(h, record),
				TraceAndEvidence(h, record),
				Exploitation(h, record),
				Assessment(h, record),
				Remediation(h, record),
			]
		case "needs_validation":
			return [
				CheckIt(h, record),
				WhatIsWrong(h, record),
				...WhyNotProven(h, record),
				TraceAndEvidence(h, record),
			]
		case "rejected":
			return [WhatIsWrong(h, record), Rejection(h, record), TraceAndEvidence(h, record)]
	}
}
