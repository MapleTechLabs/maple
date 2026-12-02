import { Array, Clock, Duration, Effect, Number, Option, Queue, Schema, Stream } from "effect"
import { Command, Dom, Mount, Render, type Update } from "foldkit"
import { modifyFields } from "@maple/views/data/struct"
import { portalToBody } from "./overlay/portal"
import { pinAboveOverlays } from "./overlay/top-layer"
import {
	titleId,
	nextToastId,
	Model,
	Toast,
	measure,
	isExpanded,
	Message,
	type AddOptions,
} from "./toast.helpers"
export {
	titleId,
	nextToastId,
	Model,
	Toast,
	Phase,
	ToastType,
	measure,
	isExpanded,
	init,
	descriptionId,
	Message,
	type AddOptions,
} from "./toast.helpers"

/** `ToastProvider` defaults: 5 s timeout, 3 visible. */
const DEFAULT_TIMEOUT_MS = 5000
export const LIMIT = 3
const rootSelector = (toastId: string) => `[aria-labelledby="${CSS.escape(titleId(toastId))}"]`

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
