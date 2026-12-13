// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * PlanetScale's Edit data dialog, as `view-planetscale-picker`: the organizations the grant covers,
 * one to pick, and the include and exclude globs with how many inventory branches they keep.
 */
import type { Html } from "effect/ui/html"
import type { V2PlanetScaleDatabaseList, V2PlanetScaleOrganizationList } from "@maple/domain/http/v2"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import * as Field from "@maple/views/kit/Field"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { isExcluded } from "../../infra-integrations/model/planetscale/branch-selection"
import { parsePatternList } from "../../infra-integrations/model/planetscale/integration/planetscale"
import {
	type BranchField,
	PlanetscaleCardMessage as Msg,
	type PlanetscaleCardModel,
} from "./planetscale-model"
import { RadioOptionCard } from "../../../kit/RadioOptionCard"
import { branchNamesOf } from "./planetscale-parts"

type H = Html.H<Msg>

const DIALOG_ID = "planetscale-org-picker"

const OptionCard = (h: H, name: string, isChecked: boolean) =>
	RadioOptionCard(h, {
		name: "planetscale-organization",
		title: name,
		isChecked,
		onChange: Msg.SelectedOrganization({ name }),
	})

/** The organizations the grant covers, one to pick. */
export const OrgChoices = (
	h: H,
	model: PlanetscaleCardModel,
	organizations: Keyed<V2PlanetScaleOrganizationList, LoadFailure>,
) =>
	AsyncData.match(organizations.data, {
		onIdle: () => Skeleton(h, { className: "h-24 w-full" }),
		onLoading: () => Skeleton(h, { className: "h-24 w-full" }),
		onFailure: () => OrgsFailed(h),
		onStale: () => OrgsFailed(h),
		onRefreshing: (list) => OrgList(h, model, list),
		onSuccess: (list) => OrgList(h, model, list),
	})

const OrgsFailed = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		"Couldn't list the authorized PlanetScale organizations. The authorization may have been revoked; reconnect to try again.",
	)

const OrgList = (h: H, model: PlanetscaleCardModel, list: V2PlanetScaleOrganizationList) =>
	VStack(h, { gap: "1.5" })
		.attrs({ role: "radiogroup", "aria-label": "PlanetScale organization" })
		.children(
			...Arr.map(list.organizations, (org) => OptionCard(h, org.name, model.selectedOrg === org.name)),
		)

type BranchFieldOptions = Readonly<{
	id: string
	label: string
	placeholder: string
	description: ReadonlyArray<ReturnType<typeof InlineCode<Msg>> | string>
}>

const BranchInput = (h: H, model: PlanetscaleCardModel, field: BranchField, options: BranchFieldOptions) => {
	const fieldModel = field === "include" ? model.includeBranches : model.excludeBranches
	const state = Field.stateOf(fieldModel, false)
	const ids: Field.FieldIds = {
		control: options.id,
		label: `${options.id}-label`,
		error: `${options.id}-error`,
		description: `${options.id}-description`,
	}
	return Field.Field(h, { className: "items-stretch gap-1.5", state }).children(
		Field.FieldLabel(h, { ids, state }).children(options.label),
		Field.FieldInput(h, { ids, state })
			.attrs({ placeholder: options.placeholder, autocomplete: "off" })
			.value(fieldModel.value)
			.on("input", ({ value }) => Msg.ChangedBranches({ field, value }))
			.on("focus", Msg.FocusedBranches({ field }))
			.on("blur", Msg.BlurredBranches({ field })),
		Field.FieldDescription(h, { ids, state }).children(...options.description),
	)
}

/** The live filter preview over the inventory's branch names. */
export const branchPreviewOf = (model: PlanetscaleCardModel, databases: V2PlanetScaleDatabaseList | null) => {
	const names = branchNamesOf(databases)
	if (names.length === 0) return null
	const include = parsePatternList(model.includeBranches.value)
	const exclude = parsePatternList(model.excludeBranches.value)
	const dropped = Arr.filter(names, (name) => isExcluded(name, include, exclude))
	return { total: names.length, kept: Num.subtract(names.length, dropped.length), dropped }
}

const BranchPreview = (h: H, preview: NonNullable<ReturnType<typeof branchPreviewOf>>) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
		Typography(h, { tone: "foreground", weight: "medium" }).children(
			String(preview.kept),
			" of ",
			String(preview.total),
		),
		" ",
		"branches will be collected",
		preview.dropped.length > 0 && [
			", skipping ",
			Typography(h, { mono: true }).children(Arr.join(preview.dropped.slice(0, 6), ", ")),
			preview.dropped.length > 6 ? ` and ${Num.subtract(preview.dropped.length, 6)} more` : "",
		],
	)

/** Include and exclude globs, with how many of the inventory's branches they keep. */
export const BranchFields = (
	h: H,
	model: PlanetscaleCardModel,
	databases: V2PlanetScaleDatabaseList | null,
) => {
	const preview = branchPreviewOf(model, databases)
	const hasPatterns =
		parsePatternList(model.includeBranches.value).length > 0 ||
		parsePatternList(model.excludeBranches.value).length > 0
	return VStack(h, { gap: "3" }).children(
		BranchInput(h, model, "include", {
			id: "ps-include-branches",
			label: "Only these branches (optional)",
			placeholder: "main, staging",
			description: [
				"Leave blank to collect every branch. When set, only matching branches are collected, and exclusions still apply on top.",
			],
		}),
		BranchInput(h, model, "exclude", {
			id: "ps-exclude-branches",
			label: "Exclude branches (optional)",
			placeholder: "pr-*, preview-*",
			description: [
				"Glob patterns: ",
				InlineCode(h).children("*"),
				" matches any run, ",
				InlineCode(h).children("?"),
				" ",
				"exactly one character.",
			],
		}),
		preview !== null && hasPatterns && BranchPreview(h, preview),
	)
}

export type PickerDialogInputs = Readonly<{
	model: PlanetscaleCardModel
	organizations: Keyed<V2PlanetScaleOrganizationList, LoadFailure>
	databases: V2PlanetScaleDatabaseList | null
}>

/** Edit data: the picker in a dialog; Escape, Cancel and the backdrop wait while the save is out. */
export const PickerDialog = (h: H, { model, organizations, databases }: PickerDialogInputs) =>
	Dialog(h, {
		key: DIALOG_ID,
		props: { id: DIALOG_ID, kind: "dialog", open: model.isPickerOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedPicker() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { hasDescription: true, className: "sm:max-w-md" })?.children(
				DialogHeader(h, "dialog").children(
					DialogTitle(h, "dialog", DIALOG_ID).children("Edit PlanetScale data"),
					DialogDescription(h, "dialog", DIALOG_ID).children(
						"Pick the organization and branches Maple collects. Collection follows on the next sync.",
					),
				),
				DialogPanel(h, "dialog", DIALOG_ID).children(
					VStack(h, { gap: "4" }).children(
						OrgChoices(h, model, organizations),
						BranchFields(h, model, databases),
						DialogFooter(h, "dialog").children(
							Button(h, { variant: "outline", isDisabled: model.isSelecting }, ["Cancel"]).on(
								"click",
								Msg.ClosedPicker(),
							),
							Button(
								h,
								{ isDisabled: model.selectedOrg === null, isLoading: model.isSelecting },
								["Save changes"],
							).on("click", Msg.SubmittedOrganization()),
						),
					),
				),
			) ?? h.text(""),
	})
