// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { IssueSeverity, WorkflowState } from "@maple/domain/http"
import { cn } from "@maple/ui/lib/utils"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { BareInput } from "@maple/views/kit/BareInput"
import { CommandEmpty, CommandListbox, CommandOption } from "@maple/views/kit/Command"
import { Kbd } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Popover, PopoverEvents, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { ScrollArea } from "@maple/views/kit/ScrollArea"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { anchoredPopupMotion } from "@maple/views/kit/overlay/motion"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { IssueSeverityIcon } from "./AlertMarks"
import { SeverityPickerTrigger, StatePickerTrigger } from "./IssueTriage"
import { WorkflowRingIcon } from "./WorkflowRing"

// A quick-pick menu (Effect UI), as `page/errors/kit/quick-pick`: a popover opened at once with a
// type-to-filter input, first match highlighted, and one row per choice; a digit picks a row while
// nothing is typed. The parent owns whether it is drawn; `Closed` and `Picked` end it.

/** A row's mark: a severity's bars or a workflow state's ring. */
export const QuickPickIcon = Schema.Union([
	Schema.TaggedStruct("Severity", { severity: Schema.NullOr(IssueSeverity) }),
	Schema.TaggedStruct("Workflow", { state: WorkflowState, size: Schema.Number }),
])
export type QuickPickIcon = typeof QuickPickIcon.Type

export const QuickPickItem = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	icon: QuickPickIcon,
	shortcut: Schema.optional(Schema.String),
	isDisabled: Schema.optional(Schema.Boolean),
	keywords: Schema.optional(Schema.String),
})
export type QuickPickItem = typeof QuickPickItem.Type

/** The trigger it opens from: the severity lane's or the status lane's button. */
export const QuickPickTrigger = Schema.Union([
	Schema.TaggedStruct("Severity", { value: Schema.NullOr(IssueSeverity) }),
	Schema.TaggedStruct("State", { current: WorkflowState }),
])

export const QuickPickProps = Schema.Struct({
	id: Schema.String,
	items: Schema.Array(QuickPickItem),
	current: Schema.NullOr(Schema.String),
	placeholder: Schema.String,
	hotkey: Schema.String,
	label: Schema.String,
	trigger: QuickPickTrigger,
	/** The row, used as the anchor while the trigger is hidden (narrow page). */
	fallbackAnchorSelector: Schema.optional(Schema.String),
})

export const QuickPickMessage = UiSchema.TaggedEnum({
	RequestedClose: {},
	ChangedQuery: { value: Schema.String },
	PressedInputKey: { key: Schema.String },
	HoveredItem: { index: Schema.Number },
	ClickedItem: { value: Schema.String },
})

export const QuickPickEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {} })

export const visibleOf = <T extends Readonly<{ label: string; keywords?: string | undefined }>>(
	items: ReadonlyArray<T>,
	query: string,
): ReadonlyArray<T> => {
	const needle = Str.toLowerCase(Str.trim(query))
	return Arr.filter(items, (item) =>
		Str.includes(needle)(Str.toLowerCase(`${item.label} ${item.keywords ?? ""}`)),
	)
}

const INPUT_KEYS = new Set([
	"Escape",
	"ArrowDown",
	"ArrowUp",
	"Enter",
	"0",
	"1",
	"2",
	"3",
	"4",
	"5",
	"6",
	"7",
	"8",
	"9",
])
const isDigit = (key: string) => key.length === 1 && key >= "0" && key <= "9"

const listId = (id: string) => `${id}-list`
const optionId = (id: string, index: number) => `${id}-option-${index}`

const QuickPickDef = Html.component({
	name: "QuickPick",
	props: QuickPickProps,
	model: Schema.Struct({ query: Schema.String, highlighted: Schema.NullOr(Schema.Number) }),
	message: QuickPickMessage,
	events: QuickPickEvents,
})

type H = Html.H<typeof QuickPickMessage.Type>

const iconOf = (h: H, icon: QuickPickIcon) =>
	icon._tag === "Severity"
		? IssueSeverityIcon(h, icon.severity)
		: WorkflowRingIcon(h, icon.state, icon.size)

export const QuickPick = QuickPickDef.make({
	init: () => ({ query: "", highlighted: 0 }),
	update: {
		RequestedClose: ($) => $.emit(QuickPickEvents.Closed()),
		ChangedQuery: ($, { value }) => $.evolve({ query: value, highlighted: 0 }),
		PressedInputKey: ($, { key }) => {
			if (key === "Escape") return $.emit(QuickPickEvents.Closed())
			const visible = visibleOf($.props.items, $.model.query)
			if (key === "ArrowDown" || key === "ArrowUp") {
				if (visible.length === 0) return $.model
				const delta = key === "ArrowDown" ? 1 : -1
				const start = $.model.highlighted ?? (delta === 1 ? -1 : visible.length)
				return $.evolve({
					highlighted: Num.ReducerMin.combine(
						Num.ReducerMax.combine(Num.sum(start, delta), 0),
						Num.decrement(visible.length),
					),
				})
			}
			if (key === "Enter") {
				const item = $.model.highlighted === null ? undefined : visible[$.model.highlighted]
				return item === undefined || item.isDisabled === true
					? $.model
					: $.emit(QuickPickEvents.Picked({ value: item.value }))
			}
			if ($.model.query === "" && isDigit(key))
				return Option.match(
					Arr.findFirst(
						$.props.items,
						(candidate) => candidate.shortcut === key && candidate.isDisabled !== true,
					),
					{
						onNone: () => $.model,
						onSome: (item) => $.emit(QuickPickEvents.Picked({ value: item.value })),
					},
				)
			return $.model
		},
		HoveredItem: ($, { index }) => $.evolve({ highlighted: index }),
		ClickedItem: ($, { value }) => $.emit(QuickPickEvents.Picked({ value })),
	},
	view: (h, model) => {
		const props = h.props
		const visible = visibleOf(props.items, model.query)
		const activeDescendant =
			model.highlighted !== null && visible[model.highlighted] !== undefined
				? optionId(props.id, model.highlighted)
				: undefined
		const row = (item: QuickPickItem, index: number) => {
			const isDisabled = item.isDisabled ?? false
			const option = CommandOption(
				h,
				{
					className:
						"gap-2 rounded-md px-2 py-1.5 text-xs text-foreground data-disabled:opacity-64",
				},
				[
					HStack(h, {
						align: "center",
						justify: "center",
						as: "span",
						className: "size-4 shrink-0",
					}).children(iconOf(h, item.icon)),
					Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(item.label),
					item.value === props.current
						? Icon(h, "CheckIcon", { size: 14, className: "shrink-0 text-foreground" })
						: null,
					item.shortcut === undefined
						? null
						: h.span
								.class("w-3 shrink-0 text-right text-2xs tabular-nums text-foreground-subtle")
								.children(item.shortcut),
				],
			).attrs({
				"aria-disabled": isDisabled ? "true" : undefined,
				"data-disabled": isDisabled ? "" : undefined,
				"data-highlighted": model.highlighted === index ? "" : undefined,
				id: optionId(props.id, index),
			})
			return isDisabled
				? option
				: option
						.on("pointermove", QuickPickMessage.HoveredItem({ index }))
						.on("click", QuickPickMessage.ClickedItem({ value: item.value }))
		}
		const content = [
			HStack(h, {
				gap: "2",
				align: "center",
				className: "border-b border-border-subtle px-3",
			}).children(
				BareInput(h, {
					className: "h-9 flex-1 text-sm text-foreground placeholder:text-muted-foreground",
				})
					.attrs({
						"aria-activedescendant": activeDescendant,
						"aria-autocomplete": "list",
						"aria-controls": listId(props.id),
						"aria-expanded": "true",
						"aria-haspopup": "listbox",
						"aria-label": props.label,
						autocapitalize: "none",
						autocomplete: "off",
						autocorrect: "off",
						"data-popup-open": "",
						"data-pressed": "",
						placeholder: props.placeholder,
						role: "combobox",
						spellcheck: "false",
					})
					.value(model.query)
					.on("input", ({ value }) => QuickPickMessage.ChangedQuery({ value }))
					.on(
						"keydown",
						({ key }) =>
							INPUT_KEYS.has(key) && (key.length > 1 || model.query === "")
								? QuickPickMessage.PressedInputKey({ key })
								: undefined,
						{ preventDefault: true },
					),
				Kbd(h, "h-4.5 min-w-4.5 text-3xs").children(props.hotkey),
			),
			ScrollArea(h, { idPrefix: `${props.id}-scroll`, className: "size-full min-h-0" }).children(
				CommandListbox(h, { className: "not-empty:p-1" }, [
					CommandEmpty(
						h,
						{ className: "not-empty:py-4 text-xs" },
						visible.length === 0 ? ["No match"] : [],
					),
					...Arr.map(visible, row),
				]).attrs({ "aria-activedescendant": activeDescendant, id: listId(props.id) }),
			),
		]
		const trigger =
			props.trigger._tag === "Severity"
				? SeverityPickerTrigger(h, props.trigger.value, { isOpen: true })
				: StatePickerTrigger(h, props.trigger.current, { isOpen: true })
		return Popover(h, {
			props: {
				id: props.id,
				open: true,
				align: "start",
				sideOffset: 6,
				isBare: true,
				fallbackAnchorSelector: props.fallbackAnchorSelector,
			},
			onEmit: (event) =>
				PopoverEvents.match(event, {
					RequestedOpen: () => undefined,
					RequestedClose: () => QuickPickMessage.RequestedClose(),
				}),
			view: (popover) =>
				h.span.class("contents").children(
					PopoverWithTrigger(
						h,
						popover,
						popover.trigger(trigger),
						PopoverPortal(h, popover, {
							bare: {
								positionerClassName: "isolate z-55 outline-none",
								popupClassName: cn(
									"w-60 overflow-hidden rounded-xl border bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-popup outline-none",
									anchoredPopupMotion,
								),
							},
						}).children(content),
					),
				),
		})
	},
})
