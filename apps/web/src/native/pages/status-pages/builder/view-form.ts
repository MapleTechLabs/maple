// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The builder's form: the page's name and address, its domain, its components and its look. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import {
	type StatusPageComponentStatus,
	UptimeMonitorId,
	StatusPageComponentStatus as StatusSchema,
} from "@maple/domain"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { deriveComponentStatus } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { monitorStatusOf } from "../../../../page/status-pages/shared/derive"
import { orNull } from "../../../../page/status-pages/shared/form"
import { SettingsSection } from "../../../kit/SettingsSection"
import { publicAddressOf } from "../api"
import { ComponentFields, ComponentList, RemoveButton, sourceLine } from "../shared/ComponentList"
import { TextField } from "../shared/Fields"
import { GroupPickerField, groupsOf } from "../shared/GroupPicker"
import { APPEARANCES, PresetCards } from "../shared/Look"
import { checkedRows, hasRowIssues } from "../shared/picker"
import { PickerView } from "../shared/PickerView"
import { BuilderMessage as Msg } from "./messages"
import {
	ADD_PICKER_ID,
	ADD_SHEET_ID,
	type BuilderModel,
	customDomainError,
	DOMAIN_ID,
	type DraftRow,
	FIELDS_ID,
	GROUP_PICKER_ID,
	gripIdOf,
	groupGripIdOf,
	NAME_ID,
	nameIssue,
	orderedRows,
	rowIdOf,
	SLUG_ID,
	slugError,
} from "./state"

export type H = Html.H<Msg>

/** What the form reads besides its Model: the org's monitors and the viewer's grants. */
export type FormInputs = Readonly<{
	monitors: ReadonlyArray<V2UptimeMonitor>
	monitorsFailure: LoadFailure | null
	grants: ReadonlyArray<Policy.Permission>
}>

const decodeMonitorId = Schema.decodeUnknownOption(UptimeMonitorId)
const decodeStatus = Schema.decodeUnknownOption(StatusSchema)

export const PageSection = (h: H, model: BuilderModel) =>
	SettingsSection(h, { id: "status-page-builder-page", title: "Page" }, [
		VStack(h, { gap: "4" }).children(
			TextField(h, {
				id: NAME_ID,
				label: "Name",
				value: model.name,
				placeholder: "Acme Status",
				error: nameIssue(model),
				onInput: (value) => Msg.ChangedName({ value }),
				onBlur: Msg.BlurredName(),
			}),
			TextField(h, {
				id: SLUG_ID,
				label: "Address",
				value: model.slug,
				placeholder: "acme-status",
				isMono: true,
				hint:
					model.slug === ""
						? "Follows the name until you type one."
						: // A blank hint of the same height until the org key lands.
							Option.getOrElse(publicAddressOf(model.orgKey, model.slug), () => " "),
				error: slugError(model),
				onInput: (value) => Msg.ChangedSlug({ value }),
			}),
		),
	])

/** A short numbered list of muted lines: how something works, in order. */
export const NumberedSteps = (h: H, steps: ReadonlyArray<View.Content<Msg> | string>) =>
	h.ol.class(vstackClass({ gap: "2" })).children(
		Arr.map(steps, (step, index) =>
			HStack(h, { gap: "2.5", align: "start", as: "li" })
				.key(String(index))
				.children(
					Typography(h, { size: "xs", tone: "muted", mono: true, className: "shrink-0" }).children(
						String(index + 1),
					),
					Typography(h, { size: "xs", tone: "muted" }).children(step),
				),
		),
	)

const DOMAIN_STEPS: ReadonlyArray<string> = [
	"Pick a subdomain you own, like status.acme.com. A bare domain (acme.com) can't point at Maple.",
	"Once the page is created, Maple shows the DNS records to add at your DNS provider: a CNAME from that subdomain to Maple, and a TXT record that proves you own it.",
	"Maple checks the record and issues the HTTPS certificate, usually within minutes. Until then visitors use the page's Maple address.",
]

export const DomainSection = (h: H, model: BuilderModel) =>
	SettingsSection(
		h,
		{
			id: "status-page-builder-domain",
			title: "Custom domain",
			description: ["Optional. Serve the page on your own subdomain instead of its Maple address."],
		},
		[
			VStack(h, { gap: "4" }).children(
				TextField(h, {
					id: DOMAIN_ID,
					label: "Domain",
					value: model.customDomain,
					placeholder: "status.acme.com",
					isMono: true,
					isDisabled: model.submitting !== null,
					hint: "Leave it empty to add one later under Settings.",
					error: customDomainError(model),
					onInput: (value) => Msg.ChangedCustomDomain({ value }),
				}),
				VStack(h, { gap: "2" }).children(
					Typography(h, { size: "xs", weight: "medium", tone: "muted", as: "p" }).children(
						"How it works",
					),
					NumberedSteps(h, DOMAIN_STEPS),
				),
			),
		],
	)

const ROW_HINT_ID = "status-page-builder-reorder-hint"

/** A row's status as the page would show it today: its override, else its monitor's reading. */
const rowStatus = (monitors: ReadonlyArray<V2UptimeMonitor>, row: DraftRow): StatusPageComponentStatus =>
	deriveComponentStatus({
		monitorStatus: monitorStatusOf(monitors, Option.getOrNull(decodeMonitorId(row.form.monitorId))),
		manualStatus: Option.getOrNull(decodeStatus(row.form.manualStatus)),
		incidentStatuses: [],
	})

const RowBody = (h: H, model: BuilderModel, inputs: FormInputs, row: DraftRow) => [
	...ComponentFields(h, {
		idPrefix: FIELDS_ID,
		form: row.form,
		monitors: inputs.monitors,
		isReadOnly: model.submitting !== null,
		onField: (field, value) => Msg.ChangedRowField({ field, value }),
		onToggleUptime: Msg.ToggledRowUptime(),
		group: GroupPickerField(h, {
			id: GROUP_PICKER_ID,
			query: model.groupQuery,
			groups: groupsOf(Arr.map(model.rows, (entry) => orNull(entry.form.group))),
			current: row.form.group,
			isDisabled: model.submitting !== null,
			onSearch: (query) => Msg.SearchedGroup({ query }),
			onPick: (group) => Msg.PickedGroup({ group }),
		}),
	}),
	HStack(h).children(
		RemoveButton(h, {
			isDisabled: model.submitting !== null,
			onClick: Msg.ClickedRemoveRow({ key: row.key }),
		}),
	),
]

const ComponentRows = (h: H, model: BuilderModel, inputs: FormInputs) =>
	ComponentList(h, {
		grants: { grants: inputs.grants },
		isReorderBusy: model.submitting !== null,
		hintId: ROW_HINT_ID,
		onMoveGroup: (group, offset) => Msg.PressedMoveGroup({ group, offset }),
		groupGripId: groupGripIdOf,
		rows: Arr.map(orderedRows(model), (row) => {
			const isOpen = model.openKey === row.key
			const name = Str.trim(row.form.name)
			return {
				key: row.key,
				name: name === "" ? "Untitled component" : name,
				group: orNull(row.form.group),
				status: rowStatus(inputs.monitors, row),
				source: sourceLine(inputs.monitors, row.form.monitorId),
				isOpen,
				rowId: rowIdOf(row.key),
				gripId: gripIdOf(row.key),
				onToggle: Msg.ClickedRow({ key: row.key }),
				onMove: (offset) => Msg.PressedMoveRow({ key: row.key, offset }),
				body: isOpen ? RowBody(h, model, inputs, row) : [],
			}
		}),
	})

const ComponentsBody = (h: H, model: BuilderModel, inputs: FormInputs) => {
	if (inputs.monitorsFailure !== null)
		return h.div.class("p-4").children(
			ErrorState(h, {
				failure: inputs.monitorsFailure,
				title: "Couldn't load your monitors",
				onRetry: Msg.ClickedRetry(),
				className: "rounded-md border py-8",
			}),
		)
	if (!model.isSeeded)
		return VStack(h, { gap: "2", className: "p-4" })
			.attr("aria-busy", "true")
			.children(
				Skeleton(h, { className: "h-12 w-full" }),
				Skeleton(h, { className: "h-12 w-full" }),
				Skeleton(h, { className: "h-12 w-full" }),
			)
	if (model.rows.length === 0)
		return Typography(h, { size: "sm", tone: "muted", as: "p", className: "p-4" }).children(
			inputs.monitors.length === 0
				? "Nothing yet. Add a URL for Maple to check, or a component you update yourself."
				: "Nothing yet. Add your monitors, a URL for Maple to check, or a component you update yourself.",
		)
	return ComponentRows(h, model, inputs)
}

export const ComponentsSection = (h: H, model: BuilderModel, inputs: FormInputs) =>
	SettingsSection(
		h,
		{
			id: "status-page-builder-components",
			title: "Components",
			description: [
				"Each component is a row on the page with its status. One driven by a monitor follows its checks and shows its uptime; one without a monitor shows the status you set.",
			],
			padded: false,
			actions: Button(h, { size: "sm", isDisabled: !model.isSeeded || model.submitting !== null }, [
				Icon(h, "PlusIcon"),
				"Add components",
			]).on("click", Msg.ClickedAddComponents()),
		},
		[ComponentsBody(h, model, inputs)],
	)

export const AddSheet = (h: H, model: BuilderModel, inputs: FormInputs) => {
	const count = checkedRows(model.addPicker).length
	return SidePanelSheet(h, {
		id: ADD_SHEET_ID,
		open: model.isAddOpen,
		onClose: Msg.RequestedCloseAddSheet(),
		title: "Add components",
		body: [
			PickerView(h, {
				picker: model.addPicker,
				monitors: inputs.monitors,
				toMessage: (message) => Msg.GotAddPickerMessage({ message }),
				idPrefix: ADD_PICKER_ID,
				// Locked while a URL is being monitored: its completion adds what is ticked.
				isDisabled: model.addPicker.isCreatingMonitor,
				isOrderable: false,
			}),
		],
		footer: (dialog) => [
			dialog.close(Button(h, { variant: "outline" }, ["Cancel"])),
			Button(
				h,
				{
					isDisabled:
						count === 0 || hasRowIssues(model.addPicker) || model.addPicker.isCreatingMonitor,
				},
				[count <= 1 ? "Add component" : `Add ${count} components`],
			).on("click", Msg.ClickedSubmitAdd()),
		],
	})
}

export const LookSection = (h: H, model: BuilderModel) =>
	SettingsSection(
		h,
		{
			id: "status-page-builder-look",
			title: "Look",
			description: [
				"Pick a theme to start from. Its colors, corners and font can all be changed later on the Appearance tab, along with your logo.",
			],
		},
		[
			VStack(h, { gap: "4" }).children(
				PresetCards(h, {
					selected: model.preset,
					isDisabled: model.submitting !== null,
					onPick: (preset) => Msg.PickedPreset({ preset }),
				}),
				HStack(h, { gap: "3", wrap: true }).children(
					Typography(h, { size: "xs", tone: "muted" }).children("Mode"),
					SegmentedSelect(h, {
						size: "sm",
						ariaLabel: "Mode",
						value: model.appearance,
						onChange: (appearance) => Msg.PickedAppearance({ appearance }),
						options: APPEARANCES,
					}),
					Typography(h, { size: "xs", tone: "muted" }).children(
						model.appearance === "auto"
							? "Follows each visitor's setting."
							: `Every visitor sees it ${model.appearance}.`,
					),
				),
			),
		],
	)
