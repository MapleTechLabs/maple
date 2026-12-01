// Foldkit event helpers (`h.OnClick`...) and the Effect UI event each becomes, with how the
// handler's arguments map onto the event's payload (`src/html/Html.ts`, `Events`).
import { lookup } from "./ast"

/** One positional argument of the foldkit callback and the payload field that carries it. */
export type ParamField = Readonly<{ field: string } | { missing: string }>

export type EventRule =
	/** `h.OnX(message)`: the message as is. `note` adds a TODO with a reason. */
	| Readonly<{ kind: "message"; event: string; note?: string }>
	/** Focus moving in from (or out to) outside the element: `focusin`/`focusout` with `within` false. */
	| Readonly<{ kind: "outside"; event: string }>
	/** `h.OnX((a, b) => M)`: the callback's arguments are payload fields. */
	| Readonly<{
			kind: "callback"
			event: string
			params: ReadonlyArray<ParamField>
			/** The callback returns an `Option` (foldkit's `toMaybeMessage`). */
			optional?: boolean
			preventDefault?: boolean
			/** The second argument is foldkit's `KeyboardModifiers`. */
			modifiers?: boolean
			note?: string
	  }>
	| Readonly<{ kind: "mount" }>
	| Readonly<{ kind: "todo"; reason: string }>

const DRAG = "drag and drop needs `.draggable(...)` / `.dropTarget(...)` options in Effect UI"
const POINTER_FROM_MOUSE = "mouse event mapped to its pointer event (also fires for touch and pen)"

const message = (event: string, note?: string): EventRule =>
	note === undefined ? { kind: "message", event } : { kind: "message", event, note }

const KEY: ReadonlyArray<ParamField> = [{ field: "key" }]
const POINTER_DOWN: ReadonlyArray<ParamField> = [
	{ field: "pointerType" },
	{ field: "button" },
	{ missing: "screenX" },
	{ missing: "screenY" },
	{ missing: "timeStamp" },
	{ field: "x" },
	{ field: "y" },
	{ field: "pointerId" },
	{ missing: "target" },
]

const RULES = {
	OnClick: message("click"),
	OnDoubleClick: message("dblclick"),
	OnContextMenu: message("contextmenu"),
	OnMouseDown: message("mousedown"),
	OnMouseUp: message("mouseup"),
	OnMouseEnter: message("pointerenter", POINTER_FROM_MOUSE),
	OnMouseLeave: message("pointerleave", POINTER_FROM_MOUSE),
	OnMouseMove: message("pointermove", POINTER_FROM_MOUSE),
	OnFocus: message("focus"),
	OnBlur: message("blur"),
	OnFocusEnter: { kind: "outside", event: "focusin" },
	OnFocusLeave: { kind: "outside", event: "focusout" },
	OnSubmit: message("submit"),
	OnReset: message("reset"),
	OnPaste: message("paste"),
	OnLoad: message("load"),
	OnError: message("error"),
	OnCancel: message("cancel"),
	OnDragStart: message("dragstart", DRAG),
	OnDragEnd: message("dragend", DRAG),
	OnDragEnter: message("dragenter", DRAG),
	OnDragLeave: message("dragleave", DRAG),
	OnDragOver: message("dragover", DRAG),
	OnDrop: message("drop", DRAG),
	OnInput: { kind: "callback", event: "input", params: [{ field: "value" }] },
	OnChange: { kind: "callback", event: "change", params: [{ field: "value" }] },
	OnFileChange: { kind: "callback", event: "change", params: [{ field: "files" }] },
	OnDropFiles: { kind: "callback", event: "drop", params: [{ field: "files" }], note: DRAG },
	OnScroll: { kind: "callback", event: "scroll", params: [{ field: "top" }] },
	OnToggle: { kind: "callback", event: "toggle", params: [{ field: "open" }] },
	OnKeyDown: { kind: "callback", event: "keydown", params: KEY, modifiers: true },
	OnKeyUp: { kind: "callback", event: "keyup", params: KEY, modifiers: true },
	OnKeyDownPreventDefault: {
		kind: "callback",
		event: "keydown",
		params: KEY,
		modifiers: true,
		optional: true,
		preventDefault: true,
	},
	OnKeyUpPreventDefault: {
		kind: "callback",
		event: "keyup",
		params: KEY,
		modifiers: true,
		optional: true,
		preventDefault: true,
	},
	OnPastePreventDefault: {
		kind: "callback",
		event: "paste",
		params: [{ field: "text" }],
		optional: true,
		preventDefault: true,
	},
	OnPointerDown: { kind: "callback", event: "pointerdown", params: POINTER_DOWN, optional: true },
	OnPointerUp: {
		kind: "callback",
		event: "pointerup",
		params: [
			{ missing: "screenX" },
			{ missing: "screenY" },
			{ field: "pointerType" },
			{ missing: "timeStamp" },
		],
		optional: true,
	},
	OnPointerMove: {
		kind: "callback",
		event: "pointermove",
		params: [{ missing: "screenX" }, { missing: "screenY" }, { field: "pointerType" }],
		optional: true,
	},
	OnPointerLeave: {
		kind: "callback",
		event: "pointerleave",
		params: [{ field: "pointerType" }],
		optional: true,
	},
	OnMount: { kind: "mount" },
} satisfies Readonly<Record<string, EventRule>>

const NO_EVENT = "has no Effect UI event; port it by hand (a Mount or a Subscription)"

/** The rule for a foldkit `On*` helper, or `undefined` when the name is not one. */
export const eventRule = (helper: string): EventRule | undefined => {
	if (!helper.startsWith("On")) return undefined
	return lookup(RULES, helper) ?? { kind: "todo", reason: `${helper} ${NO_EVENT}` }
}

/** foldkit's `KeyboardModifiers` fields and the `KeyPayload` fields that carry them. */
export const MODIFIERS = {
	shiftKey: "shift",
	ctrlKey: "ctrl",
	altKey: "alt",
	metaKey: "meta",
} as const satisfies Readonly<Record<string, string>>
