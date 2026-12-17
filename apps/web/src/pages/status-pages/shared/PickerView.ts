// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component, Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { DividedList } from "@maple/views/kit/Rule"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import {
	COMPONENT_STATUS_LABEL,
	COMPONENT_STATUS_OPTIONS,
	COMPONENT_STATUS_TONE,
} from "../model/shared/derive"
import { checkedRows, monitorTarget, type Picker, PickerMessage, type PickerRow, rowIssue } from "./picker"

// The checklist view (Effect UI), as `page/status-pages/shared/picker-view` draws it: checked rows
// rename, group and move in place; the URL field and the add-by-hand row sit under it.

export type PickerViewOptions<M> = Readonly<{
	picker: Picker
	monitors: ReadonlyArray<V2UptimeMonitor>
	toMessage: (message: PickerMessage) => M
	/** Prefix of every control id, unique per page. */
	idPrefix: string
	isDisabled?: boolean | undefined
	/** Ordering and grouping apply to new pages only; the editor adds rows at the end. */
	isOrderable?: boolean | undefined
}>

/** Focuses its element as it mounts: the name input of a row added by hand. */
export const FocusNewRow = Mount.make("FocusStatusPageNewRow", {}, (element: HTMLElement) =>
	Effect.sync(() => element.focus()).pipe(Effect.as(Component.noop)),
)

type Position = Readonly<{ isFirst: boolean; isLast: boolean }>

const rowId = (prefix: string, row: PickerRow, part: string) =>
	`${prefix}-${part}-${Str.replace(":", "-")(row.key)}`

const TextInput = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		label: string
		value: string
		placeholder: string
		isDisabled: boolean
		error?: string | null | undefined
		onInput: (value: string) => M
		focusesOnMount?: boolean | undefined
	}>,
) => {
	const isInvalid = (options.error ?? null) !== null
	const input = Input(h, { id: options.id, size: "sm", isDisabled: options.isDisabled })
		.attrs({
			"aria-label": options.label,
			placeholder: options.placeholder,
			"aria-invalid": isInvalid ? "true" : undefined,
			"aria-describedby": isInvalid ? `${options.id}-error` : undefined,
		})
		.value(options.value)
		.on("input", ({ value }) => options.onInput(value))
	return options.focusesOnMount === true ? input.onMount(FocusNewRow({})) : input
}

const MoveButtons = <M>(h: Html.H<M>, options: PickerViewOptions<M>, row: PickerRow, position: Position) => {
	const name = Str.trim(row.name) === "" ? "component" : Str.trim(row.name)
	const move = (offset: -1 | 1, isEnd: boolean) =>
		IconButton(
			h,
			{
				label: `Move ${name} ${offset < 0 ? "up" : "down"}`,
				size: "icon-xs",
				isDisabled: options.isDisabled === true || isEnd,
			},
			[Icon(h, offset < 0 ? "ChevronUpIcon" : "ChevronDownIcon")],
		).on("click", options.toMessage(PickerMessage.ClickedMoveRow({ key: row.key, offset })))
	return HStack(h, { className: "shrink-0" }).children(move(-1, position.isFirst), move(1, position.isLast))
}

const EditFields = <M>(h: Html.H<M>, options: PickerViewOptions<M>, row: PickerRow, label: string) => {
	const error = rowIssue(row)
	const nameId = rowId(options.idPrefix, row, "name")
	const isDisabled = options.isDisabled === true
	return VStack(h, { gap: "1", shrink: true, grow: true }).children(
		h.div.class("grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem]").children(
			TextInput(h, {
				id: nameId,
				// Focused as it mounts, so the first keystroke after "Add" lands in it.
				focusesOnMount: options.picker.autofocusKey === row.key,
				label: `Shown as, ${label}`,
				value: row.name,
				placeholder: row.monitorId === null ? "Component name" : label,
				isDisabled,
				error,
				onInput: (value) => options.toMessage(PickerMessage.ChangedRowName({ key: row.key, value })),
			}),
			TextInput(h, {
				id: rowId(options.idPrefix, row, "group"),
				label: `Group of ${label}`,
				value: row.group,
				placeholder: "Group",
				isDisabled,
				onInput: (value) => options.toMessage(PickerMessage.ChangedRowGroup({ key: row.key, value })),
			}),
		),
		error !== null &&
			Typography(h, { size: "xs", tone: "destructive", as: "p" }).id(`${nameId}-error`).children(error),
	)
}

const StatusSelect = <M>(h: Html.H<M>, options: PickerViewOptions<M>, row: PickerRow, label: string) =>
	SelectControl(h, {
		id: rowId(options.idPrefix, row, "status"),
		value: row.manualStatus,
		size: "sm",
		className: "w-36 shrink-0",
		isDisabled: options.isDisabled,
		ariaLabel: `Status of ${label}`,
		entries: Arr.map(COMPONENT_STATUS_OPTIONS, (status) =>
			selectOption(status, COMPONENT_STATUS_LABEL[status]),
		),
		optionIcon: (value) =>
			Option.match(
				Arr.findFirst(COMPONENT_STATUS_OPTIONS, (status) => status === value),
				{
					onNone: () => undefined,
					onSome: (status) => StatusDot(h, { tone: COMPONENT_STATUS_TONE[status] }),
				},
			),
		onChange: (value) => options.toMessage(PickerMessage.PickedRowStatus({ key: row.key, value })),
	})

const MonitorRow = <M>(
	h: Html.H<M>,
	options: PickerViewOptions<M>,
	row: PickerRow,
	monitor: V2UptimeMonitor | undefined,
	position: Position,
) => {
	const name = monitor?.name ?? row.name
	const inputId = rowId(options.idPrefix, row, "check")
	const target = monitor === undefined ? "" : monitorTarget(monitor)
	return HStack(h, {
		as: "li",
		align: "start",
		gap: "3",
		className: cn("px-3 py-2.5", row.isChecked ? "" : "text-muted-foreground"),
	})
		.key(row.key)
		.children(
			Label(h, { className: "mt-1.5 flex shrink-0" })
				.id(labelId(inputId))
				.children(
					Checkbox(h, {
						id: `${inputId}-root`,
						inputId,
						isChecked: row.isChecked,
						isDisabled: options.isDisabled,
						ariaLabel: `Show ${name} on the page`,
						onToggle: options.toMessage(PickerMessage.ToggledRow({ key: row.key })),
					}),
				),
			row.isChecked
				? VStack(h, { gap: "1", shrink: true, grow: true }).children(
						EditFields(h, options, row, name),
						Typography(h, {
							size: "xs",
							tone: "muted",
							mono: true,
							truncate: true,
							as: "p",
						}).children(target),
					)
				: VStack(h, { gap: "0.5", shrink: true, grow: true, className: "pt-1" }).children(
						Typography(h, { size: "sm", truncate: true }).children(name),
						Typography(h, { size: "xs", mono: true, truncate: true }).children(target),
					),
			row.isChecked && options.isOrderable !== false && MoveButtons(h, options, row, position),
		)
}

const ManualRow = <M>(h: Html.H<M>, options: PickerViewOptions<M>, row: PickerRow, position: Position) => {
	const label = Str.trim(row.name) === "" ? "the new component" : Str.trim(row.name)
	return HStack(h, { gap: "3", align: "start", as: "li", className: "px-3 py-2.5" })
		.key(row.key)
		.children(
			HStack(h, { align: "center", justify: "center", as: "span", className: "mt-2 size-4 shrink-0" })
				.attr("aria-hidden", "true")
				.children(Icon(h, "PencilIcon", { size: 12, className: "text-muted-foreground" })),
			VStack(h, { gap: "1", shrink: true, grow: true }).children(
				EditFields(h, options, row, label),
				HStack(h, { gap: "2" }).children(
					StatusSelect(h, options, row, label),
					Typography(h, { size: "xs", tone: "muted" }).children("Updated by hand"),
				),
			),
			HStack(h, { className: "shrink-0" }).children(
				options.isOrderable !== false && MoveButtons(h, options, row, position),
				IconButton(h, { label: `Remove ${label}`, size: "icon-xs", isDisabled: options.isDisabled }, [
					Icon(h, "XmarkIcon"),
				]).on("click", options.toMessage(PickerMessage.ClickedRemoveRow({ key: row.key }))),
			),
		)
}

const UrlField = <M>(h: Html.H<M>, options: PickerViewOptions<M>) => {
	const picker = options.picker
	const id = `${options.idPrefix}-url`
	if (!picker.isUrlOpen)
		return Button(h, { size: "sm", variant: "ghost", isDisabled: options.isDisabled }, [
			Icon(h, "PlusIcon"),
			"Monitor a URL",
		]).on("click", options.toMessage(PickerMessage.ClickedOpenUrl()))
	const isInvalid = picker.urlIssue !== null
	return h.form
		.attrs({ class: "flex w-full max-w-md flex-col gap-1.5", "aria-label": "Monitor a URL" })
		.on("submit", options.toMessage(PickerMessage.SubmittedUrl()), { preventDefault: true })
		.children(
			HStack(h, { gap: "2", wrap: true }).children(
				Input(h, {
					id,
					size: "sm",
					type: "url",
					className: "min-w-0 flex-1 basis-48",
					controlClassName: "font-mono",
					isDisabled: options.isDisabled === true || picker.isCreatingMonitor,
				})
					.attrs({
						"aria-label": "URL to monitor",
						placeholder: "https://api.acme.com",
						"aria-invalid": isInvalid ? "true" : undefined,
						"aria-describedby": isInvalid ? `${id}-error` : undefined,
					})
					.value(picker.url)
					.on("input", ({ value }) => options.toMessage(PickerMessage.ChangedUrl({ value }))),
				Button(
					h,
					{
						size: "sm",
						variant: "outline",
						type: "submit",
						isLoading: picker.isCreatingMonitor,
						isDisabled: options.isDisabled,
					},
					["Monitor it"],
				),
				// Without rows the URL field is all the picker shows, so it stays open.
				picker.rows.length > 0 &&
					Button(h, { size: "sm", variant: "ghost", isDisabled: picker.isCreatingMonitor }, [
						"Cancel",
					]).on("click", options.toMessage(PickerMessage.ClickedCancelUrl())),
			),
			picker.urlIssue === null
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"Maple checks it every minute and the page shows its uptime.",
					)
				: Typography(h, { size: "xs", tone: "destructive", as: "p" })
						.id(`${id}-error`)
						.children(picker.urlIssue),
		)
}

/** One way to add a component: its control, and under it, level with its label, what it does. */
const AddOption = <M>(h: Html.H<M>, options: Readonly<{ control: View.Content<M>; hint: string | null }>) =>
	VStack(h, { gap: "0.5", align: "start", className: "w-full" }).children(
		options.control,
		options.hint !== null &&
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "max-w-md pl-2.5" }).children(
				options.hint,
			),
	)

export const PickerView = <M>(h: Html.H<M>, options: PickerViewOptions<M>) => {
	const picker = options.picker
	const checked = checkedRows(picker)
	const positionOf = (row: PickerRow): Position => ({
		isFirst: checked[0]?.key === row.key,
		isLast: checked.at(-1)?.key === row.key,
	})
	return VStack(h, { gap: "3" }).children(
		picker.rows.length === 0
			? Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					"No other monitors to add. Add a URL for Maple to check, or a component you update yourself.",
				)
			: DividedList(h, { as: "ul" })
					.attr("aria-label", "Components")
					.children(
						Arr.map(picker.rows, (row) =>
							row.monitorId === null
								? ManualRow(h, options, row, positionOf(row))
								: MonitorRow(
										h,
										options,
										row,
										Option.getOrUndefined(
											Arr.findFirst(
												options.monitors,
												(monitor) => monitor.id === row.monitorId,
											),
										),
										positionOf(row),
									),
						),
					),
		VStack(h, { gap: "3", align: "start", className: "border-t pt-3" }).children(
			Typography(h, { size: "xs", weight: "medium", tone: "muted", as: "p" }).children(
				"Not in the list?",
			),
			AddOption(h, {
				control: UrlField(h, options),
				hint: picker.isUrlOpen
					? null
					: "Maple creates an uptime monitor that checks the URL every minute. The component follows it: down when the check fails, with its uptime bars.",
			}),
			AddOption(h, {
				control: Button(
					h,
					{
						size: "sm",
						variant: "ghost",
						isDisabled: options.isDisabled,
						className: "h-auto max-w-full self-start text-left whitespace-normal",
					},
					[Icon(h, "PlusIcon"), "Add a component without a monitor"],
				)
					.on("click", options.toMessage(PickerMessage.ClickedAddManual()))
					// Keys typed before the new row mounts reach the button; they belong to the row.
					.on("keydown", ({ key }) => options.toMessage(PickerMessage.PressedKeyOnAdd({ key }))),
				hint: "For what Maple can't check, like a vendor or your support desk. You set its status yourself, and incidents you post change it.",
			}),
		),
	)
}
