// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rules form before its config loads (Effect UI): the real field labels and hints, bars for the values. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Field, FieldDescription, FieldLabel } from "@maple/views/kit/Field"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { skeletonSwitchClass } from "@maple/views/ui/skeleton.helpers"
import { Array as Arr } from "effect"
import { Bar } from "../kit/Skeletons"
import { RULES_COPY } from "./copy"
import { ALL_CATEGORIES, type Mode } from "./state"
import { valueState } from "./view-fields"

const idsOf = (mode: Mode, slug: string) => ({
	control: `rules-skeleton-${mode}-${slug}`,
	label: `rules-skeleton-${mode}-${slug}-label`,
	error: `rules-skeleton-${mode}-${slug}-error`,
	description: `rules-skeleton-${mode}-${slug}-description`,
})

const FieldSkeleton = <M>(
	h: Html.H<M>,
	options: Readonly<{
		mode: Mode
		slug: string
		label: string
		control: string
		description?: string | ReadonlyArray<View.Content<M> | string> | undefined
	}>,
) => {
	const ids = idsOf(options.mode, options.slug)
	const state = valueState(false)
	return Field(h, { className: "items-stretch", state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		Bar(h, cn("w-full rounded-md", options.control)),
		options.description !== undefined &&
			FieldDescription(h, { ids, state }).children(options.description),
	)
}

/** A switch for the organization, a select that can inherit for a repository. */
const ToggleSkeleton = <M>(
	h: Html.H<M>,
	mode: Mode,
	options: Readonly<{ slug: string; label: string; description: string }>,
) =>
	mode === "organization"
		? SettingRow(h, {
				ids: idsOf(mode, options.slug),
				label: options.label,
				description: options.description,
				control: [Bar(h, skeletonSwitchClass())],
			})
		: FieldSkeleton(h, { mode, ...options, control: "h-8 sm:w-1/2" })

export const RulesFormSkeleton = <M>(h: Html.H<M>, mode: Mode) => {
	const isRepository = mode === "repository"
	return VStack(h, { gap: "6", shrink: true })
		.attrs({ "aria-busy": "true", "aria-label": "Loading review rules" })
		.children(
			FieldSkeleton(h, {
				mode,
				slug: "instructions",
				label: isRepository ? "Additional instructions" : "Instructions",
				control: "h-[98px]",
				description: RULES_COPY.instructionsHint,
			}),
			FieldSkeleton(h, {
				mode,
				slug: "ignore",
				label: isRepository ? "Additional ignored paths" : "Ignored paths",
				control: "h-[68px]",
				description: RULES_COPY.ignoreHint,
			}),
			VStack(h, { gap: "2" }).children(
				HStack(h, {
					gap: "3",
					align: "center",
					justify: "between",
					as: "span",
					className: "mb-2 text-sm font-medium",
				}).children("Lenses", isRepository && Bar(h, "h-4 w-40")),
				h.div
					.class("grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3")
					.children(
						Arr.map(ALL_CATEGORIES, () =>
							HStack(h, { gap: "2", align: "center", as: "span", className: "h-5" }).children(
								Bar(h, "size-4"),
								Bar(h, "h-3 w-24"),
							),
						),
					),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(RULES_COPY.lensesHint),
			),
			h.div.class("grid gap-6 sm:grid-cols-2").children(
				FieldSkeleton(h, { mode, slug: "severity", ...RULES_COPY.severity, control: "h-8" }),
				FieldSkeleton(h, { mode, slug: "feedback", ...RULES_COPY.feedback, control: "h-8" }),
				FieldSkeleton(h, { mode, slug: "limit", ...RULES_COPY.limit, control: "h-8" }),
				FieldSkeleton(h, {
					mode,
					slug: "per-pr",
					label: RULES_COPY.perPr.label,
					control: "h-8",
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
				? FieldSkeleton(h, {
						mode,
						slug: "drafts",
						label: "Draft pull requests",
						control: "h-8 sm:w-1/2",
					})
				: ToggleSkeleton(h, mode, { slug: "drafts", ...RULES_COPY.drafts }),
			ToggleSkeleton(h, mode, { slug: "external", ...RULES_COPY.external }),
			ToggleSkeleton(h, mode, { slug: "block-breaks", ...RULES_COPY.blockBreaks }),
			ToggleSkeleton(h, mode, { slug: "post-merge", ...RULES_COPY.postMerge }),
			ToggleSkeleton(h, mode, { slug: "auto-approve", ...RULES_COPY.autoApprove }),
			HStack(h, { gap: "3", align: "center", justify: "end", className: "border-t pt-4" }).children(
				Bar(h, "h-8 w-16 rounded-md"),
				Bar(h, "h-8 w-16 rounded-md"),
			),
		)
}
