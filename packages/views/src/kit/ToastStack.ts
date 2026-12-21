/**
 * The toast stack's state machine for an Effect UI owner: `../ui/toast`'s Model and messages (Base
 * UI's limit, timeouts, held timers and enter/exit transitions), with its waits as plain Effects
 * the owner runs. The regions draw from the same Model (`ToastView`).
 */
import { Number as Num, Array as Arr, Clock, Duration, Effect, Option } from "effect"
import {
	type AddOptions,
	isExpanded,
	Message,
	type Model,
	nextToastId,
	type Toast,
	titleId,
} from "./toast.helpers"

/** The stack's next Model and the waits to run, each answering with the stack's next message. */
export interface ToastStep {
	readonly model: Model
	readonly work: ReadonlyArray<Effect.Effect<Message>>
}

/** `ToastProvider`'s default: 5 s. */
const DEFAULT_TIMEOUT_MS = 5000

const nextFrame = Effect.callback<void>((resume) => {
	requestAnimationFrame(() => resume(Effect.void))
})

/** The frame after the toast first painted (`data-starting-style` first). */
const waitForPaint = (toastId: string) =>
	Effect.as(Effect.andThen(nextFrame, nextFrame), Message.CompletedToastEnter({ toastId }))

const settledAnyway = (): void => undefined

/** `useOpenChangeComplete`: the exit transition of the toast's root settled. */
const waitForExit = (toastId: string) =>
	Effect.andThen(
		nextFrame,
		Effect.suspend(() => {
			const element = document.querySelector(`[aria-labelledby="${CSS.escape(titleId(toastId))}"]`)
			const animations = element instanceof HTMLElement ? element.getAnimations() : []
			// A cancelled animation rejects `finished`: it has settled all the same.
			return Effect.all(
				Arr.map(animations, (animation) =>
					Effect.promise(() => animation.finished.then(settledAnyway, settledAnyway)),
				),
				{ concurrency: "unbounded", discard: true },
			)
		}),
	).pipe(Effect.as(Message.EndedToastTransition({ toastId })))

/** Records when a timer started, then waits it out; a hold bumps the generation and drops the wait. */
const timerWork = (toast: Toast): ReadonlyArray<Effect.Effect<Message>> => {
	const { id: toastId, timerGeneration: generation, remainingMs: timeoutMs } = toast
	return [
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			Message.StartedToastTimer({ toastId, generation, deadlineMs: Num.sum(nowMs, timeoutMs) }),
		),
		Effect.as(
			Effect.sleep(Duration.millis(timeoutMs)),
			Message.ElapsedToastTimeout({ toastId, generation }),
		),
	]
}

const stay = (model: Model, work: ReadonlyArray<Effect.Effect<Message>> = []): ToastStep => ({ model, work })

const withToast = (model: Model, toastId: string, f: (toast: Toast) => Toast): Model => ({
	...model,
	toasts: Arr.map(model.toasts, (toast) => (toast.id === toastId ? f(toast) : toast)),
})

/** `toastManager.add`: the new toast goes first and starts its enter transition. */
export const addToast = (model: Model, options: AddOptions): ToastStep => {
	// Error notifications and action toasts stay visible until dismissed (WCAG 2.2.1).
	const defaultTimeout =
		options.type === "error" || options.actionLabel !== undefined ? 0 : DEFAULT_TIMEOUT_MS
	const timeoutMs = options.timeoutMs ?? defaultTimeout
	const toast: Toast = {
		id: nextToastId(model),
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
	return stay(
		{ ...model, nextKey: Num.increment(model.nextKey), toasts: Arr.prepend(model.toasts, toast) },
		// Added while the stack is held: the timer starts when the hold ends.
		[waitForPaint(toast.id), ...(timeoutMs > 0 && !isExpanded(model) ? timerWork(toast) : [])],
	)
}

/** `toastManager.close`: the toast plays its exit transition, then leaves the list. */
export const closeToast = (model: Model, toastId: string): ToastStep =>
	Option.match(
		Arr.findFirst(model.toasts, (toast) => toast.id === toastId && toast.phase !== "Ending"),
		{
			onNone: () => stay(model),
			onSome: () =>
				stay(
					withToast(model, toastId, (toast) => ({ ...toast, phase: "Ending" })),
					[waitForExit(toastId)],
				),
		},
	)

const isTimed = (toast: Toast): boolean => toast.timeoutMs > 0 && toast.phase !== "Ending"

/** Holds every running timer at what is left of it, as of `nowMs`. */
const pause = (model: Model, nowMs: number): Model => ({
	...model,
	toasts: Arr.map(model.toasts, (toast) =>
		toast.deadlineMs === null || !isTimed(toast)
			? toast
			: {
					...toast,
					remainingMs: Num.ReducerMax.combine(0, Num.subtract(toast.deadlineMs, nowMs)),
					deadlineMs: null,
					timerGeneration: Num.increment(toast.timerGeneration),
				},
	),
})

/** Restarts every held timer from what was left of it. */
const resume = (model: Model): ToastStep => {
	const restarted = Arr.map(
		Arr.filter(model.toasts, (toast) => isTimed(toast) && toast.deadlineMs === null),
		(toast) => ({ ...toast, timerGeneration: Num.increment(toast.timerGeneration) }),
	)
	return stay(
		Arr.reduce(restarted, model, (next, toast) => withToast(next, toast.id, () => toast)),
		Arr.flatMap(restarted, timerWork),
	)
}

/** Entering or leaving the held state from a hover or focus change. */
const setHeld = (model: Model, next: Model): ToastStep =>
	isExpanded(model) === isExpanded(next)
		? stay(next)
		: isExpanded(next)
			? stay(next, [
					Effect.map(Clock.currentTimeMillis, (nowMs) => Message.PausedToastTimers({ nowMs })),
				])
			: resume(next)

/** One message of the stack. `ClickedToastAction` is the owner's to act on; here it changes nothing. */
export const updateToasts = (model: Model, message: Message): ToastStep => {
	switch (message._tag) {
		case "CompletedPortalToasts":
		case "ClickedToastAction":
			return stay(model)
		case "CompletedToastEnter":
			return stay(
				withToast(model, message.toastId, (toast) =>
					toast.phase === "Starting" ? { ...toast, phase: "Open" } : toast,
				),
			)
		case "MeasuredToast":
			return stay(
				withToast(model, message.toastId, (toast) =>
					toast.phase === "Ending" ? toast : { ...toast, height: message.height },
				),
			)
		// A start that lands during a hold stays held (no deadline), so the resume restarts it.
		case "StartedToastTimer":
			return stay(
				withToast(model, message.toastId, (toast) =>
					toast.timerGeneration === message.generation && !isExpanded(model)
						? { ...toast, deadlineMs: message.deadlineMs }
						: toast,
				),
			)
		// A held stack keeps its toasts: the hold's own clock read sets what is left of each timer.
		case "ElapsedToastTimeout":
			return !isExpanded(model) &&
				Arr.some(
					model.toasts,
					(toast) => toast.id === message.toastId && toast.timerGeneration === message.generation,
				)
				? closeToast(model, message.toastId)
				: stay(model)
		case "PausedToastTimers":
			return stay(isExpanded(model) ? pause(model, message.nowMs) : model)
		case "ClickedToastClose":
		case "PressedToastEscape":
			return closeToast(model, message.toastId)
		case "EndedToastTransition":
			return stay({
				...model,
				toasts: Arr.filter(model.toasts, (toast) => toast.id !== message.toastId),
			})
		case "EnteredViewport":
			return setHeld(model, { ...model, isHovering: true })
		case "LeftViewport":
			return setHeld(model, { ...model, isHovering: false })
		case "FocusedViewport":
			return setHeld(model, { ...model, isFocused: true })
		case "BlurredViewport":
			return setHeld(model, { ...model, isFocused: false })
	}
}
