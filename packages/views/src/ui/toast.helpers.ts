import { Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// The framework-free part of `./toast`: what Effect UI code takes from it.

/**
 * The toast manager of `@maple/ui/toast` (Base UI Toast) as a Submodel the app root owns: one
 * list, newest first, with Base UI's limit, timeouts, measured heights and enter/exit transitions.
 * `toast-view.ts` renders the two "Notifications" regions every page has.
 */

export const ToastType = Schema.Literals(["default", "success", "error", "info", "warning", "loading"])
export type ToastType = typeof ToastType.Type

export const Phase = Schema.Literals(["Starting", "Open", "Ending"])
export type Phase = typeof Phase.Type

export const Toast = Schema.Struct({
	id: Schema.String,
	type: ToastType,
	title: Schema.String,
	description: Schema.String,
	timeoutMs: Schema.Number,
	/** What is left of the timeout while the stack is held (hovered or focused). */
	remainingMs: Schema.Number,
	/** When the running timer fires; null while held or before the timer reports its start. */
	deadlineMs: Schema.NullOr(Schema.Number),
	/** Bumped on every hold and resume, so a superseded wait is dropped. */
	timerGeneration: Schema.Number,
	height: Schema.NullOr(Schema.Number),
	phase: Phase,
	/** `actionProps.children`: the label of the toast's action button, if it has one. */
	actionLabel: Schema.NullOr(Schema.String),
})
export type Toast = typeof Toast.Type

export const Model = Schema.Struct({
	id: Schema.String,
	nextKey: Schema.Number,
	toasts: Schema.Array(Toast),
	isHovering: Schema.Boolean,
	isFocused: Schema.Boolean,
})
export type Model = typeof Model.Type

export const init = (id: string): Model => ({
	id,
	nextKey: 0,
	toasts: [],
	isHovering: false,
	isFocused: false,
})

export const titleId = (toastId: string): string => `${toastId}-title`
export const descriptionId = (toastId: string): string => `${toastId}-description`

export const Message = /* @__PURE__ */ defineMessageUnion({
	CompletedPortalToasts: {},
	CompletedToastEnter: { toastId: Schema.String },
	MeasuredToast: { toastId: Schema.String, height: Schema.Number },
	StartedToastTimer: { toastId: Schema.String, generation: Schema.Number, deadlineMs: Schema.Number },
	ElapsedToastTimeout: { toastId: Schema.String, generation: Schema.Number },
	PausedToastTimers: { nowMs: Schema.Number },
	ClickedToastClose: { toastId: Schema.String },
	/** The action button; the toast's owner runs the action (the app root, for a page's toast). */
	ClickedToastAction: { toastId: Schema.String },
	PressedToastEscape: { toastId: Schema.String },
	EndedToastTransition: { toastId: Schema.String },
	EnteredViewport: {},
	LeftViewport: {},
	FocusedViewport: {},
	BlurredViewport: {},
})
export type Message = typeof Message.Type

/** `recalculateHeight`: the natural height (with `height: auto`), again whenever the content resizes. */
export const measure = (root: HTMLElement): number => {
	const previous = root.style.height
	root.style.height = "auto"
	const height = root.offsetHeight
	root.style.height = previous
	return height
}

export type AddOptions = Readonly<{
	type?: ToastType
	title: string
	description: string
	/** Milliseconds; 0 keeps the toast until it is closed. */
	timeoutMs?: number
	/** An action button (`actionProps`); its click is the owner's to handle (`ClickedToastAction`). */
	actionLabel?: string
}>

/** The id `add` gives the next toast, so an owner can remember what its action does. */
export const nextToastId = (model: Model): string => `${model.id}-${model.nextKey}`

/** Hovering or focusing the region expands the stack and holds the timers. */
export const isExpanded = (model: Model): boolean => model.isHovering || model.isFocused

/** `ToastProvider`'s default: 3 visible. */
export const LIMIT = 3
