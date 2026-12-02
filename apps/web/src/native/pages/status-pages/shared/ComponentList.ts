// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { StatusPageComponentStatus } from "@maple/domain"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { DragGrip } from "@maple/views/kit/DragGrip"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Grid } from "@maple/views/kit/Grid"
import { Label } from "@maple/views/kit/Label"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography, type TypographyTone } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import type { Grants } from "../../../../page/kit/session-grants"
import {
	GRIP_ATTRIBUTE,
	GROUP_GRIP_ATTRIBUTE,
	GROUP_LIST_ATTRIBUTE,
	GROUP_ROW_ATTRIBUTE,
	GROUP_SLOT_ATTRIBUTE,
	LIST_ATTRIBUTE,
	ROW_ATTRIBUTE,
	SLOT_ATTRIBUTE,
} from "../../../../page/status-pages/shared/component-drag"
import {
	COMPONENT_STATUS_LABEL,
	COMPONENT_STATUS_OPTIONS,
	COMPONENT_STATUS_TONE,
} from "../../../../page/status-pages/shared/derive"
import type { ComponentForm, ComponentTextField } from "../../../../page/status-pages/shared/form"
import { ExpandChevron } from "../../../kit/AuditMarks"
import { GatedControl } from "../../../kit/GatedControl"
import { SelectField, TextField } from "./Fields"

// A page's components as one list (Effect UI), the same in the builder and under Settings >
// Monitors, as `page/status-pages/shared/component-list` draws it: rows by group, each opening in
// place with its fields, reordered by its grip within its group.

/** The status label's tone: only a warning or an outage is coloured. */
export const LABEL_TONE = {
	ok: "muted",
	info: "muted",
	warn: "warning",
	crit: "error",
} as const satisfies Partial<Record<Tone, TypographyTone>>

export type ComponentRow<M> = Readonly<{
	/** The drag's key: the component's id, or the builder's row key. */
	key: string
	name: string
	group: string | null
	status: StatusPageComponentStatus
	/** What drives it: "Monitor: API", "No monitor. Follows incidents only". */
	source: string
	isOpen: boolean
	rowId: string
	gripId: string
	onToggle: M
	onMove: (offset: -1 | 1) => M
	/** The open row's fields, under its head. */
	body: ReadonlyArray<View.Content<M>>
}>

export type ComponentListOptions<M> = Readonly<{
	/** In page order with each group's members together, as `groupedOrder` lists them. */
	rows: ReadonlyArray<ComponentRow<M>>
	grants: Grants
	/** An order save is in flight: the grips stay focusable but do nothing. */
	isReorderBusy?: boolean | undefined
	/** The sr-only hint the grips point at; unique per page. */
	hintId: string
	/** Above the groups: an alert for a refused order save. */
	leading?: ReadonlyArray<View.Content<M>> | undefined
	/** A group's grip, dragged or moved with the arrow keys among the groups (`null` is "No group"). */
	onMoveGroup: (group: string | null, offset: -1 | 1) => M
	/** The id of a group's grip, so a keyboard move keeps its focus. */
	groupGripId: (group: string | null) => string
}>

const GROUP_HINT = "Drag, or press the up and down arrow keys, to move the group and its components."

/**
 * A grip: dragged, or moved a slot with the arrow keys. Locked, it drops its drag marker, so the
 * drag subscription never picks it up; while an order saves it stays focusable but does nothing.
 */
const GatedGrip = <M>(
	h: Html.H<M>,
	options: ComponentListOptions<M>,
	grip: Readonly<{
		label: string
		onMove: (offset: -1 | 1) => M
		id: string
		marker: string
		describedBy: string
	}>,
) =>
	GatedControl(
		h,
		options.grants,
		"status_pages:edit",
		(isDisabled) => {
			const button = DragGrip(h, {
				label: grip.label,
				onMove: grip.onMove,
				className: "self-stretch px-1",
			})
			return isDisabled
				? button.disabled(true)
				: button.id(grip.id).attrs({
						[`data-${grip.marker}`]: "",
						"aria-describedby": grip.describedBy,
						"aria-disabled": options.isReorderBusy === true ? "true" : "false",
					})
		},
		{ className: "self-stretch" },
	)

/** The dashed outline a drag moves to where the held row or group lands; under the rows, as wide. */
const SlotOutline = <M>(h: Html.H<M>, attribute: string) =>
	h.div.attrs({
		[`data-${attribute}`]: "",
		"aria-hidden": "true",
		class: "pointer-events-none invisible absolute inset-x-0 top-0 rounded-md border border-dashed border-primary-a4 bg-primary-a1 data-dragging:visible",
	})

/** Held while dragged: lifted over the rest, as a row is. */
const HELD_CLASS =
	"data-dragging:relative data-dragging:z-10 data-dragging:rounded-md data-dragging:bg-card data-dragging:shadow-popup data-dragging:outline data-dragging:outline-primary-a4"

const RowView = <M>(h: Html.H<M>, options: ComponentListOptions<M>, row: ComponentRow<M>) => {
	const tone = COMPONENT_STATUS_TONE[row.status]
	return h.li
		.key(row.key)
		.attrs({ [`data-${ROW_ATTRIBUTE}`]: row.key, class: cn("border-t first:border-t-0", HELD_CLASS) })
		.children(
			// The hover and open tint cover the whole row, the grip's lane included.
			HStack(h, {
				gap: "1",
				className: cn(
					"pl-2 hover:bg-surface-sunken active:bg-surface-sunken",
					row.isOpen && "bg-surface-sunken",
				),
			}).children(
				GatedGrip(h, options, {
					label: `Reorder ${row.name}`,
					onMove: row.onMove,
					id: row.gripId,
					marker: GRIP_ATTRIBUTE,
					describedBy: options.hintId,
				}),
				Pressable(h, { className: "flex min-w-0 flex-1 items-center gap-3 px-2 py-3 text-left" })
					.id(row.rowId)
					.attr("aria-expanded", row.isOpen ? "true" : "false")
					.on("click", row.onToggle)
					.children(
						StatusDot(h, { tone, size: "lg" }),
						Typography(h, {
							size: "sm",
							weight: "medium",
							truncate: true,
							className: "shrink-0",
						}).children(row.name),
						Typography(h, { size: "xs", tone: "muted", mono: true, truncate: true }).children(
							row.source,
						),
						Typography(h, {
							size: "xs",
							tone: LABEL_TONE[tone],
							className: "ml-auto shrink-0",
						}).children(COMPONENT_STATUS_LABEL[row.status]),
						ExpandChevron(h, row.isOpen),
					),
			),
			// Level with the row's status dot, past the grip.
			row.isOpen && VStack(h, { gap: "4", className: "pt-1 pr-4 pb-4 pl-10.5" }).children(row.body),
		)
}

/** The components under each group's head, ungrouped ones under "No group" once any is grouped. */
export const ComponentList = <M>(h: Html.H<M>, options: ComponentListOptions<M>) => {
	const groups = Arr.dedupe(Arr.map(options.rows, (row) => row.group))
	const hasGroups = Arr.some(groups, (group) => group !== null)
	const block = (group: string | null) =>
		VStack(h, { className: cn("bg-background", HELD_CLASS) })
			.key(group ?? "")
			.attr(`data-${GROUP_ROW_ATTRIBUTE}`, group ?? "")
			.children(
				hasGroups &&
					HStack(h, { gap: "1", className: "bg-surface-sunken pl-2" }).children(
						groups.length > 1 &&
							GatedGrip(h, options, {
								label: `Reorder group ${group ?? "No group"}`,
								onMove: (offset) => options.onMoveGroup(group, offset),
								id: options.groupGripId(group),
								marker: GROUP_GRIP_ATTRIBUTE,
								describedBy: `${options.hintId}-group`,
							}),
						h.div.class("px-2 py-2").children(Eyebrow(h, {}, [group ?? "No group"])),
					),
				h.div.attrs({ [`data-${LIST_ATTRIBUTE}`]: "", class: "relative" }).children(
					SlotOutline(h, SLOT_ATTRIBUTE),
					h.ul.attr("aria-label", group ?? "No group").children(
						Arr.map(
							Arr.filter(options.rows, (row) => row.group === group),
							(row) => RowView(h, options, row),
						),
					),
				),
			)
	return VStack(h)
		.attr("aria-label", "Components")
		.children(
			h.span
				.attrs({ id: options.hintId, class: "sr-only" })
				.children("Drag, or press the up and down arrow keys, to move it within its group."),
			h.span.attrs({ id: `${options.hintId}-group`, class: "sr-only" }).children(GROUP_HINT),
			options.leading ?? [],
			h.div
				.attrs({ [`data-${GROUP_LIST_ATTRIBUTE}`]: "", class: "relative" })
				.children(SlotOutline(h, GROUP_SLOT_ATTRIBUTE), Arr.map(groups, block)),
		)
}

/** What drives a component: its monitor by name, or incidents alone (and the hand-set status). */
export const sourceLine = (monitors: ReadonlyArray<V2UptimeMonitor>, monitorId: string | null): string => {
	if (monitorId === null || monitorId === "") return "No monitor. Follows incidents only"
	const monitor = Arr.findFirst(monitors, (entry) => entry.id === monitorId)
	return monitor._tag === "None" ? "Monitor not found" : `Monitor: ${monitor.value.name}`
}

export type ComponentFieldsOptions<M> = Readonly<{
	/** Prefix of each control's id, unique per page. */
	idPrefix: string
	form: ComponentForm
	monitors: ReadonlyArray<V2UptimeMonitor>
	isReadOnly: boolean
	onField: (field: ComponentTextField, value: string) => M
	onToggleUptime: M
	/** The Group dropdown, built by the page that owns its state. */
	group: View.Content<M>
}>

/** The component's fields: name, group, description, what drives it, its override and its bars. */
export const ComponentFields = <M>(
	h: Html.H<M>,
	options: ComponentFieldsOptions<M>,
): ReadonlyArray<View.Content<M>> => {
	const { form, isReadOnly, idPrefix } = options
	const hasMonitor = form.monitorId !== ""
	const uptimeId = `${idPrefix}-uptime`
	return [
		Grid(h, { sm: 2, gap: "4", className: "items-start" }).children(
			TextField(h, {
				id: `${idPrefix}-name`,
				label: "Shown as",
				value: form.name,
				isDisabled: isReadOnly,
				error: Str.trim(form.name) === "" ? "Add a name." : null,
				onInput: (value) => options.onField("name", value),
			}),
			options.group,
		),
		TextField(h, {
			id: `${idPrefix}-description`,
			label: "Description",
			value: form.description,
			placeholder: "Optional",
			isDisabled: isReadOnly,
			onInput: (value) => options.onField("description", value),
		}),
		Grid(h, { sm: 2, gap: "4", className: "items-start" }).children(
			SelectField(h, {
				id: `${idPrefix}-monitor`,
				label: "Driven by",
				value: form.monitorId,
				isDisabled: isReadOnly,
				hint: hasMonitor ? undefined : "Without a monitor, you set its status yourself.",
				entries: [
					{ value: "", label: "No monitor" },
					...Arr.map(options.monitors, (monitor) => ({ value: monitor.id, label: monitor.name })),
				],
				onInput: (value) => options.onField("monitorId", value),
			}),
			SelectField(h, {
				id: `${idPrefix}-status`,
				label: "Override status",
				value: form.manualStatus,
				isDisabled: isReadOnly,
				entries: [
					{ value: "", label: "Automatic" },
					...Arr.map(COMPONENT_STATUS_OPTIONS, (value) => ({
						value,
						label: COMPONENT_STATUS_LABEL[value],
					})),
				],
				onInput: (value) => options.onField("manualStatus", value),
			}),
		),
		VStack(h, { gap: "1" }).children(
			Label(h, { className: "flex items-center gap-2 font-normal text-sm sm:text-sm" })
				.id(`${uptimeId}-label`)
				.children(
					SwitchControl(h, {
						// The stored value, shown as is; it only takes effect once a monitor drives the component.
						id: uptimeId,
						inputId: `${uptimeId}-input`,
						isChecked: form.showUptime,
						isDisabled: isReadOnly || !hasMonitor,
						labelledBy: `${uptimeId}-label`,
						onToggle: options.onToggleUptime,
					}),
					"Show uptime bars",
				),
			!hasMonitor &&
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Uptime bars need a monitor."),
		),
	]
}

/** "Remove from page", its text level with the fields above. */
export const RemoveButton = <M>(h: Html.H<M>, options: Readonly<{ isDisabled: boolean; onClick: M }>) =>
	Button(
		h,
		{ size: "sm", variant: "destructive-ghost", isDisabled: options.isDisabled, className: "-ml-2.5" },
		["Remove from page"],
	).on("click", options.onClick)
