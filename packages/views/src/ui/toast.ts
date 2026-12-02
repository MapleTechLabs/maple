import { Array, Clock, Duration, Effect, Number, Option, Queue, Schema, Stream } from "effect"
import { Command, Dom, Mount, Render, type Update } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { modifyFields } from "@maple/views/data/struct"
import { portalToBody } from "./overlay/portal"
import { pinAboveOverlays } from "./overlay/top-layer"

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

/** `ToastProvider` defaults: 5 s timeout, 3 visible. */
const DEFAULT_TIMEOUT_MS = 5000
export const LIMIT = 3

export const init = (id: string): Model => ({
	id,
	nextKey: 0,
	toasts: [],
	isHovering: false,
	isFocused: false,
})

export const titleId = (toastId: string): string => `${toastId}-title`
export const descriptionId = (toastId: string): string => `${toastId}-description`
const rootSelector = (toastId: string) => `[aria-labelledby="${CSS.escape(titleId(toastId))}"]`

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

/** Drops `data-starting-style` once the toast has painted, so its enter transition runs. */
export const WaitForToastPaint = /* @__PURE__ */ Command.define("WaitForToastPaint", {
	args: { toastId: Schema.String },
	messages: [Message.CompletedToastEnter],
	execute: ({ toastId }) => Render.afterPaint.pipe(Effect.as(Message.CompletedToastEnter({ toastId }))),
})

/** Records when a timer started, so a hold can keep what is left of it. */
export const StartToastTimer = /* @__PURE__ */ Command.define("StartToastTimer", {
	args: { toastId: Schema.String, generation: Schema.Number, timeoutMs: Schema.Number },
	messages: [Message.StartedToastTimer],
	execute: ({ toastId, generation, timeoutMs }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			Message.StartedToastTimer({ toastId, generation, deadlineMs: nowMs + timeoutMs }),
		),
})

export const WaitToastTimeout = /* @__PURE__ */ Command.define("WaitToastTimeout", {
	args: { toastId: Schema.String, generation: Schema.Number, timeoutMs: Schema.Number },
	messages: [Message.ElapsedToastTimeout],
	execute: ({ toastId, generation, timeoutMs }) =>
		Effect.sleep(Duration.millis(timeoutMs)).pipe(
			Effect.as(Message.ElapsedToastTimeout({ toastId, generation })),
		),
})

/** The time a hold began, to keep each toast's remaining time. */
export const ReadToastPauseTime = /* @__PURE__ */ Command.define("ReadToastPauseTime", {
	messages: [Message.PausedToastTimers],
	execute: Effect.map(Clock.currentTimeMillis, (nowMs) => Message.PausedToastTimers({ nowMs })),
})

/** `useOpenChangeComplete`: the toast leaves the list when its exit transition settles. */
export const WaitForToastExit = /* @__PURE__ */ Command.define("WaitForToastExit", {
	args: { toastId: Schema.String },
	messages: [Message.EndedToastTransition],
	execute: ({ toastId }) =>
		Dom.waitForAnimationSettled(rootSelector(toastId)).pipe(
			Effect.as(Message.EndedToastTransition({ toastId })),
		),
})

/** `Toast.Portal`: each region lives at the end of `<body>`, kept above overlays in the top layer. */
export const PortalToasts = /* @__PURE__ */ Mount.define("PortalToasts", {
	messages: [Message.CompletedPortalToasts],
	execute: ({ element }) =>
		portalToBody(element).pipe(
			Effect.andThen(pinAboveOverlays(element)),
			Effect.as(Message.CompletedPortalToasts()),
		),
})

/** `recalculateHeight`: the natural height (with `height: auto`), again whenever the content resizes. */
export const measure = (root: HTMLElement): number => {
	const previous = root.style.height
	root.style.height = "auto"
	const height = root.offsetHeight
	root.style.height = previous
	return height
}

export const MeasureToast = /* @__PURE__ */ Mount.defineStream("MeasureToast", {
	args: { toastId: Schema.String },
	messages: [Message.MeasuredToast],
	execute: ({ element, toastId }) =>
		Stream.callback<typeof Message.MeasuredToast.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const observer = new ResizeObserver(() => {
						if (element instanceof HTMLElement)
							Queue.offerUnsafe(
								queue,
								Message.MeasuredToast({ toastId, height: measure(element) }),
							)
					})
					if (element.firstElementChild !== null) observer.observe(element.firstElementChild)
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.andThen(Effect.never)),
		),
})

type UpdateReturn = Update.Return<Model, Message>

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

/** `toastManager.add`: the new toast goes first and starts its enter transition. */
export const add = (model: Model, options: AddOptions): UpdateReturn => {
	const toastId = nextToastId(model)
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	const toast: Toast = {
		id: toastId,
		type: options.type ?? "default",
		title: options.title,
		description: options.description,
		timeoutMs,
		remainingMs: timeoutMs,
		deadlineMs: null,
		timerGeneration: 0,
		height: null,
		phase: "Starting",
		actionLabel: options.actionLabel ?? null,
	}
	return {
		model: modifyFields(model, { nextKey: Number.increment, toasts: Array.prepend(toast) }),
		// Added while the stack is held: the timer starts when the hold ends.
		commands: [
			WaitForToastPaint({ toastId }),
			...(timeoutMs > 0 && !isExpanded(model) ? timerCommands(toast) : []),
		],
	}
}

const timerCommands = (toast: Toast) => {
	const args = { toastId: toast.id, generation: toast.timerGeneration, timeoutMs: toast.remainingMs }
	return [StartToastTimer(args), WaitToastTimeout(args)]
}

const withToast = (model: Model, toastId: string, f: (toast: Toast) => Toast): Model =>
	modifyFields(model, { toasts: Array.map((toast) => (toast.id === toastId ? f(toast) : toast)) })

/** `toastManager.close`: the toast plays its exit transition, then leaves the list. */
export const close = (model: Model, toastId: string): UpdateReturn =>
	Option.match(
		Array.findFirst(model.toasts, (toast) => toast.id === toastId && toast.phase !== "Ending"),
		{
			onNone: () => ({ model }),
			onSome: () => ({
				model: withToast(model, toastId, (toast) => ({ ...toast, phase: "Ending" })),
				commands: [WaitForToastExit({ toastId })],
			}),
		},
	)

/** Hovering or focusing the region expands the stack and holds the timers. */
export const isExpanded = (model: Model): boolean => model.isHovering || model.isFocused

const isTimed = (toast: Toast): boolean => toast.timeoutMs > 0 && toast.phase !== "Ending"

/** Holds every running timer at what is left of it, as of `nowMs`. */
const pause = (model: Model, nowMs: number): Model =>
	modifyFields(model, {
		toasts: Array.map((toast) =>
			toast.deadlineMs === null || !isTimed(toast)
				? toast
				: {
						...toast,
						remainingMs: Math.max(0, toast.deadlineMs - nowMs),
						deadlineMs: null,
						timerGeneration: Number.increment(toast.timerGeneration),
					},
		),
	})

/** Restarts every held timer from what was left of it. */
const resume = (model: Model): UpdateReturn => {
	const held = Array.filter(model.toasts, (toast) => isTimed(toast) && toast.deadlineMs === null)
	const restarted = Array.map(held, (toast) => ({
		...toast,
		timerGeneration: Number.increment(toast.timerGeneration),
	}))
	return {
		model: Array.reduce(restarted, model, (next, toast) => withToast(next, toast.id, () => toast)),
		commands: Array.flatMap(restarted, timerCommands),
	}
}

/** Entering or leaving the held state from a hover or focus change. */
const setHeld = (model: Model, next: Model): UpdateReturn =>
	isExpanded(model) === isExpanded(next)
		? { model: next }
		: isExpanded(next)
			? { model: next, commands: [ReadToastPauseTime()] }
			: resume(next)

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		CompletedPortalToasts: () => ({ model }),
		CompletedToastEnter: ({ toastId }) => ({
			model: withToast(model, toastId, (toast) =>
				toast.phase === "Starting" ? { ...toast, phase: "Open" } : toast,
			),
		}),
		MeasuredToast: ({ toastId, height }) => ({
			model: withToast(model, toastId, (toast) =>
				toast.phase === "Ending" ? toast : { ...toast, height },
			),
		}),
		// A start that lands during a hold stays held (no deadline), so the resume restarts it.
		StartedToastTimer: ({ toastId, generation, deadlineMs }) => ({
			model: withToast(model, toastId, (toast) =>
				toast.timerGeneration === generation && !isExpanded(model) ? { ...toast, deadlineMs } : toast,
			),
		}),
		// A held stack keeps its toasts: the hold's own clock read sets what is left of each timer.
		ElapsedToastTimeout: ({ toastId, generation }) =>
			!isExpanded(model) &&
			Array.some(model.toasts, (toast) => toast.id === toastId && toast.timerGeneration === generation)
				? close(model, toastId)
				: { model },
		PausedToastTimers: ({ nowMs }) => ({ model: isExpanded(model) ? pause(model, nowMs) : model }),
		ClickedToastClose: ({ toastId }) => close(model, toastId),
		ClickedToastAction: () => ({ model }),
		PressedToastEscape: ({ toastId }) => close(model, toastId),
		EndedToastTransition: ({ toastId }) => ({
			model: modifyFields(model, { toasts: Array.filter((toast) => toast.id !== toastId) }),
		}),
		EnteredViewport: () => setHeld(model, modifyFields(model, { isHovering: () => true })),
		LeftViewport: () => setHeld(model, modifyFields(model, { isHovering: () => false })),
		FocusedViewport: () => setHeld(model, modifyFields(model, { isFocused: () => true })),
		BlurredViewport: () => setHeld(model, modifyFields(model, { isFocused: () => false })),
	})
