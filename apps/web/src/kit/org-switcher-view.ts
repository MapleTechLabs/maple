/** The Clerk org switcher's menu entries and create dialog, drawn as `shell/clerk-org-switcher-view`. */
import type { Html } from "effect/ui/html"
import { MAPLE_REGION_LABELS, MapleRegion } from "@maple/domain/organization-regions"
import { initialsFrom } from "@maple/ui/lib/initials"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { AvatarFallback, Badge } from "@maple/views/kit/Display"
import { Field, FieldDescription, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Radio, RadioGroup, type RadioGroupConfig, labelId } from "@maple/views/kit/RadioGroup"
import { Typography } from "@maple/views/kit/Typography"
import { warmAvatarTone } from "@maple/views/kit/avatar-tone"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { CREATE_VALUE, ORG_PREFIX } from "../root/shell/org-switcher"
import type { ClerkOrganization } from "../platform/clerk"
import { currentRegion, hasMultipleRegions } from "../platform/region"
import { OrgSwitcherMessage, SwitchFailure } from "./org-switcher-messages"

export const OrgSwitcherModel = Schema.Struct({
	isCreateOpen: Schema.Boolean,
	name: Schema.String,
	/** The data region the new org lives in (only offered with several regions). */
	region: MapleRegion,
	isCreating: Schema.Boolean,
	errorMessage: Schema.NullOr(Schema.String),
	/** The switch Clerk refused, shown until it is closed or tried again. */
	switchFailure: Schema.NullOr(SwitchFailure),
	/** The namespace submenu's search (sidebar only); emptied each time the menu opens. */
	namespaceQuery: Schema.String,
})
export type OrgSwitcherModel = typeof OrgSwitcherModel.Type

export const initialOrgSwitcher: OrgSwitcherModel = {
	isCreateOpen: false,
	name: "",
	region: currentRegion,
	isCreating: false,
	errorMessage: null,
	switchFailure: null,
	namespaceQuery: "",
}

type H = Html.H<OrgSwitcherMessage>

/** The org's logo over its initials on a warm tile keyed by the name. */
export const OrgAvatar = <M>(h: Html.H<M>, name: string, className?: string, imageUrl?: string) =>
	AvatarFallback(
		h,
		{
			corners: "square",
			fill: "none",
			className: cn("size-8", className),
			fallbackClassName: cn("font-semibold", warmAvatarTone(name)),
			imageUrl,
			imageLabel: name,
			imageClassName: "object-cover",
		},
		initialsFrom(name),
	)

const RegionBadge = <M>(h: Html.H<M>, region: MapleRegion, className?: string) => {
	const label = MAPLE_REGION_LABELS[region]
	return Badge(h, { variant: "meta", size: "xs", mono: true, className })
		.attr("title", `Data region: ${label.name}`)
		.children(label.short)
}

const organizationItem = (
	h: H,
	organization: ClerkOrganization,
	isActive: boolean,
): MenuEntry<OrgSwitcherMessage> => ({
	_tag: "Item",
	value: `${ORG_PREFIX}${organization.id}`,
	label: organization.name,
	content: [
		OrgAvatar(h, organization.name, undefined, organization.imageUrl),
		Typography(h, { truncate: true }).attr("title", organization.name).children(organization.name),
		hasMultipleRegions &&
			!organization.isRegionOpen &&
			RegionBadge(h, organization.homeRegion, "ml-auto"),
		isActive && Icon(h, "CheckIcon", hasMultipleRegions ? {} : { className: "ml-auto" }),
	],
})

/** The user's orgs, then "Create organization". */
export const switcherEntries = (
	h: H,
	memberships: ReadonlyArray<ClerkOrganization>,
	activeOrgId: string | null,
): ReadonlyArray<MenuEntry<OrgSwitcherMessage>> => [
	{
		_tag: "Group",
		label: "Organizations",
		entries: Arr.map(memberships, (organization) =>
			organizationItem(h, organization, organization.id === activeOrgId),
		),
	},
	{ _tag: "Separator" },
	{
		_tag: "Group",
		entries: [{ _tag: "Item", value: CREATE_VALUE, label: "Create organization", icon: "PlusIcon" }],
	},
]

const NO_FIELD_STATE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const regionIdOf = (dialogId: string, region: MapleRegion) => `${dialogId}-region-${region}`

/** The "Data region" radio: fixed at creation, so it is chosen here. */
const RegionField = (h: H, dialogId: string, model: OrgSwitcherModel) => {
	const config: RadioGroupConfig<OrgSwitcherMessage> = {
		value: Option.some(model.region),
		items: Arr.map(MapleRegion.literals, (region) => ({
			value: region,
			id: regionIdOf(dialogId, region),
			inputId: `${regionIdOf(dialogId, region)}-input`,
			isDisabled: model.isCreating,
		})),
		onSelect: (value) => OrgSwitcherMessage.PickedRegion({ value }),
		onMove: (item) => OrgSwitcherMessage.MovedRegion({ value: item.value }),
	}
	const ids = {
		control: regionIdOf(dialogId, currentRegion),
		label: `${dialogId}-region-label`,
		error: `${dialogId}-region-error`,
		description: `${dialogId}-region-description`,
	}
	return Field(h, { className: "w-full items-stretch", state: NO_FIELD_STATE }).children(
		FieldLabel(h, { ids, state: NO_FIELD_STATE }).children("Data region"),
		RadioGroup(h, {
			className: "gap-0 divide-y divide-border-subtle overflow-hidden rounded-md border",
		}).children(
			Arr.map(MapleRegion.literals, (region) =>
				Label(h, {
					className:
						"flex cursor-pointer items-center gap-3 px-3.5 py-2.5 font-normal hover:bg-surface-sunken active:bg-surface-sunken has-[[data-checked]]:bg-surface-strong",
				})
					.attr("id", labelId(`${regionIdOf(dialogId, region)}-input`))
					.children(
						RegionBadge(h, region),
						h.span.class("min-w-0 flex-1 text-sm").children(MAPLE_REGION_LABELS[region].name),
						...Radio(h, config, region),
					),
			),
		),
		FieldDescription(h, { ids, state: NO_FIELD_STATE }).children(
			"Telemetry is stored and processed only in this region. It cannot be changed later.",
		),
	)
}

const nameIdsOf = (dialogId: string) => ({
	control: `${dialogId}-name`,
	label: `${dialogId}-name-label`,
	error: `${dialogId}-name-error`,
	description: `${dialogId}-name-description`,
})

/** The create dialog's fields: the name, the region with several regions, the API's error. */
export const CreateFields = (h: H, dialogId: string, model: OrgSwitcherModel) => [
	Field(h, { className: "w-full items-stretch", state: NO_FIELD_STATE }).children(
		FieldLabel(h, { ids: nameIdsOf(dialogId), state: NO_FIELD_STATE }).children("Name"),
		Input(h, { id: nameIdsOf(dialogId).control, isDisabled: model.isCreating })
			.attrs({ maxlength: "100", placeholder: "Organization name", required: "" })
			.value(model.name)
			.on("input", ({ value }) => OrgSwitcherMessage.ChangedName({ value })),
	),
	hasMultipleRegions && RegionField(h, dialogId, model),
	model.errorMessage !== null &&
		h.div
			.attrs({ class: "text-destructive text-xs", "data-slot": "field-error", role: "alert" })
			.children(model.errorMessage),
]

/** Cancel (inert while creating) and Create. */
export const CreateActions = (h: H, model: OrgSwitcherModel) => ({
	cancel: Button(h, { variant: "outline", isDisabled: model.isCreating, slot: "dialog-close" }, ["Cancel"]),
	create: Button(
		h,
		{
			type: "submit",
			isLoading: model.isCreating,
			isDisabled: model.isCreating || Str.trim(model.name) === "",
		},
		["Create"],
	),
})
