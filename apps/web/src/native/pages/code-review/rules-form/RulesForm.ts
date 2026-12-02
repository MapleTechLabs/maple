// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The review rules form (Effect UI): the organization's defaults, or one repository's overrides. */
import { PrReviewRepositoryConfig } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Record as Rec } from "effect"
import { denialReason } from "../../../../page/kit/session-grants"
import { RULES_COPY } from "./copy"
import type { RulesFormView } from "./form"
import {
	AUTOMATIC_LIMIT_MAX,
	BUILT_IN,
	DAILY_LIMIT_MAX,
	FEEDBACK_LABELS,
	INHERIT,
	INSTRUCTIONS_MAX,
	SEVERITY_LABELS,
} from "./state"
import { ChoiceField, Footer, SwitchRow, ToggleSetting } from "./view-controls"
import { Lenses, NumberField, TextareaField, type Wrap } from "./view-fields"

/**
 * `canAutoApprove`: the viewer holds `code_review:auto_approve`; without it that one control is
 * locked. `isPublic`: a public repository's form, where Maple tools stay off and cannot be turned on.
 */
export type RulesFormInputs = Readonly<{
	canEdit: boolean
	canAutoApprove: boolean
	isPublic?: boolean | undefined
}>

const limitPlaceholder = (form: RulesFormView, value: number | undefined) =>
	form.model.mode === "repository" ? `Organization default (${value ?? "no limit"})` : "No limit"

export const RulesForm = <M>(h: Html.H<M>, form: RulesFormView, inputs: RulesFormInputs, wrap: Wrap<M>) => {
	const isRepository = form.model.mode === "repository"
	const parent = form.inherited ?? new PrReviewRepositoryConfig({})
	const inheritedSeverity = SEVERITY_LABELS[parent.minInlineSeverity ?? BUILT_IN.minInlineSeverity]
	const inheritedFeedback = FEEDBACK_LABELS[parent.feedbackScope ?? BUILT_IN.feedbackScope]
	const inheritedDrafts = (parent.reviewDrafts ?? BUILT_IN.reviewDrafts) ? "Review drafts" : "Skip drafts"
	// Whether approval is on as last saved, its own setting or the one it inherits.
	const approvalSavedOn =
		form.saved.autoApprove === "on" ||
		(form.saved.autoApprove === INHERIT && (parent.autoApprove ?? BUILT_IN.autoApprove))
	const inheritOption = (label: string): ReadonlyArray<readonly [string, string]> =>
		isRepository ? [[INHERIT, `Organization default (${label})`]] : []
	return h.fieldset
		.class("m-0 flex min-w-0 flex-col gap-6 border-0 p-0")
		.disabled(form.model.isSaving)
		.children(
			TextareaField(h, form, wrap, {
				name: "instructions",
				slug: "instructions",
				label: isRepository ? "Additional instructions" : "Instructions",
				placeholder: isRepository
					? "Rules for this repository, read after the organization's."
					: 'Rules every review applies on top of its defaults, e.g. "Flag any new endpoint without an auth check."',
				controlClassName: "min-h-24 max-h-64",
				maxLength: INSTRUCTIONS_MAX,
				description: [
					RULES_COPY.instructionsHint,
					" ",
					String(form.state.instructions.length),
					"/",
					String(INSTRUCTIONS_MAX),
				],
			}),
			TextareaField(h, form, wrap, {
				name: "ignorePaths",
				slug: "ignore",
				label: isRepository ? "Additional ignored paths" : "Ignored paths",
				placeholder: "generated/\n*.pb.go\napps/**/routeTree.gen.ts",
				controlClassName: "max-h-40 font-mono",
				description: [
					RULES_COPY.ignoreHint,
					...(isRepository && parent.ignorePaths !== undefined && parent.ignorePaths.length > 0
						? [` The organization already ignores ${parent.ignorePaths.length}.`]
						: []),
				],
			}),
			Lenses(h, form, wrap),
			h.div.class("grid gap-6 sm:grid-cols-2").children(
				ChoiceField(h, form, wrap, {
					name: "minInlineSeverity",
					slug: "severity",
					label: RULES_COPY.severity.label,
					className: "w-full",
					items: [...inheritOption(inheritedSeverity), ...Rec.toEntries(SEVERITY_LABELS)],
					description: RULES_COPY.severity.description,
				}),
				ChoiceField(h, form, wrap, {
					name: "feedbackScope",
					slug: "feedback",
					label: RULES_COPY.feedback.label,
					className: "w-full",
					items: [...inheritOption(inheritedFeedback), ...Rec.toEntries(FEEDBACK_LABELS)],
					description: RULES_COPY.feedback.description,
				}),
				NumberField(h, form, wrap, {
					name: "dailyLimit",
					slug: "limit",
					label: RULES_COPY.limit.label,
					max: DAILY_LIMIT_MAX,
					placeholder: limitPlaceholder(form, parent.dailyLimit),
					description: [RULES_COPY.limit.description],
				}),
				NumberField(h, form, wrap, {
					name: "automaticReviewLimit",
					slug: "per-pr",
					label: RULES_COPY.perPr.label,
					max: AUTOMATIC_LIMIT_MAX,
					placeholder: limitPlaceholder(form, parent.automaticReviewLimit),
					description: [
						RULES_COPY.perPr.description[0],
						" ",
						InlineCode(h).children("review"),
						" ",
						RULES_COPY.perPr.description[1],
					],
				}),
			),
			isRepository
				? ChoiceField(h, form, wrap, {
						name: "reviewDrafts",
						slug: "drafts",
						label: "Draft pull requests",
						className: "w-full sm:w-1/2",
						items: [
							[INHERIT, `Organization default (${inheritedDrafts})`],
							["on", "Review drafts"],
							["off", "Skip drafts"],
						],
					})
				: SwitchRow(h, form, wrap, {
						name: "reviewDrafts",
						slug: "drafts",
						label: RULES_COPY.drafts.label,
						description: RULES_COPY.drafts.description,
					}),
			ToggleSetting(h, form, wrap, {
				name: "reviewExternalContributors",
				slug: "external",
				label: RULES_COPY.external.label,
				description: RULES_COPY.external.description,
				inherited: parent.reviewExternalContributors ?? BUILT_IN.reviewExternalContributors,
			}),
			ToggleSetting(h, form, wrap, {
				name: "mapleToolAccess",
				slug: "maple-tools",
				label: RULES_COPY.mapleTools.label,
				description: RULES_COPY.mapleTools.description,
				inherited: parent.mapleToolAccess ?? BUILT_IN.mapleToolAccess,
				...(inputs.isPublic === true
					? { lockReason: RULES_COPY.mapleTools.publicLock, forcedOff: true }
					: undefined),
			}),
			ToggleSetting(h, form, wrap, {
				name: "blockOnContractBreaks",
				slug: "block-breaks",
				label: RULES_COPY.blockBreaks.label,
				description: RULES_COPY.blockBreaks.description,
				inherited: parent.blockOnContractBreaks ?? BUILT_IN.blockOnContractBreaks,
			}),
			ToggleSetting(h, form, wrap, {
				name: "postMergeCheck",
				slug: "post-merge",
				label: RULES_COPY.postMerge.label,
				description: RULES_COPY.postMerge.description,
				inherited: parent.postMergeCheck ?? BUILT_IN.postMergeCheck,
			}),
			ToggleSetting(h, form, wrap, {
				name: "autoApprove",
				slug: "auto-approve",
				label: RULES_COPY.autoApprove.label,
				description: RULES_COPY.autoApprove.description,
				inherited: parent.autoApprove ?? BUILT_IN.autoApprove,
				// Locked only where a save could turn approval on: someone who can edit may always turn
				// it off, so a control that is saved on stays free. The footer already locks the rest.
				...(inputs.canEdit && !inputs.canAutoApprove && !approvalSavedOn
					? { lockReason: denialReason("code_review:auto_approve") }
					: undefined),
			}),
			Footer(h, form, wrap, inputs.canEdit),
		)
}
