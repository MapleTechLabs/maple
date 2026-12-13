import { isDialogOpen, isEditableTarget, pressedKey } from "@maple/ui/lib/keyboard"
import { formatClock } from "@maple/ui/lib/replay-format"
import { Number as Num, String as Str } from "effect"
import { ReplayDetailMessage as Msg } from "./messages"

/** ToggleFullscreen fullscreens the figure, not the studio element the watcher mounts on. */
export const isFigureFullscreen = (fullscreen: Pick<Element, "hasAttribute"> | null): boolean =>
	fullscreen !== null && fullscreen.hasAttribute("data-replay-figure")

export const replayShortcut = (key: string, shift: boolean, slider: boolean): Msg | undefined => {
	const step = shift ? 1000 : 5000
	if (key === "ArrowLeft" || (slider && key === "ArrowDown")) return Msg.RequestedSeekBy({ deltaMs: -step })
	if (key === "ArrowRight" || (slider && key === "ArrowUp")) return Msg.RequestedSeekBy({ deltaMs: step })
	if (shift) return undefined
	switch (Str.toLowerCase(key)) {
		case " ":
		case "k":
			return Msg.ClickedPlay()
		case "j":
			return Msg.RequestedSeekBy({ deltaMs: -10000 })
		case "l":
			return Msg.RequestedSeekBy({ deltaMs: 10000 })
		case "home":
			return Msg.RequestedSeekRatio({ ratio: 0 })
		case "end":
			return Msg.RequestedSeekRatio({ ratio: 1 })
		case "f":
			return Msg.ClickedFullscreen()
		default:
			return /^[0-9]$/.test(key)
				? Msg.RequestedSeekRatio({ ratio: Num.divideUnsafe(Number(key), 10) })
				: undefined
	}
}

const sliderOf = (target: EventTarget | null) =>
	target instanceof Element ? target.closest<HTMLElement>("[data-replay-scrub]") : null

const ratioAt = (slider: HTMLElement, clientX: number) => {
	const { left, width } = slider.getBoundingClientRect()
	return width > 0
		? Num.ReducerMax.combine(
				0,
				Num.ReducerMin.combine(1, Num.divideUnsafe(Num.subtract(clientX, left), width)),
			)
		: 0
}

/** One pointer owns both sliders. The mount owns capture and hover, the page owns playback. */
export const watchPlayerInput = (studio: HTMLElement, send: (msg: Msg) => void) => {
	const controller = new AbortController()
	const { signal } = controller
	let drag: { slider: HTMLElement; id: number; offset: number } | undefined
	let bubble: HTMLElement | null = null
	let frame: number | undefined

	const hidePreview = () => {
		if (frame !== undefined) cancelAnimationFrame(frame)
		frame = undefined
		if (bubble !== null) bubble.hidden = true
		bubble = null
	}
	// Hovering shouldn't re-render the recording, traces and event rail.
	const preview = (slider: HTMLElement, ratio: number) => {
		bubble = slider.querySelector("[data-replay-preview]")
		if (bubble === null) return
		bubble.textContent = formatClock(
			Num.round(Num.multiply(ratio, Number(slider.getAttribute("aria-valuemax"))), 0),
		)
		bubble.style.left = `clamp(2rem, ${Num.multiply(ratio, 100)}%, 100% - 2rem)`
		bubble.hidden = false
	}
	const finish = (ratio?: number) => {
		hidePreview()
		if (drag === undefined) return
		const { slider, id } = drag
		drag = undefined
		if (slider.hasPointerCapture(id)) slider.releasePointerCapture(id)
		send(ratio === undefined ? Msg.CancelledScrub() : Msg.CommittedScrub({ ratio }))
	}
	const cancel = () => finish()
	const ready = () => studio.hasAttribute("data-replay-ready")
	const down = (event: PointerEvent) => {
		if (drag || !event.isPrimary || event.button !== 0 || !ready()) return
		const slider = sliderOf(event.target)
		if (slider === null) return
		event.preventDefault()
		hidePreview()
		slider.focus({ preventScroll: true })
		slider.setPointerCapture(event.pointerId)
		// Grabbing the edge of the thumb must not jump several seconds on a long recording.
		const thumb =
			event.target instanceof Element
				? event.target.closest("[data-replay-handle]")?.getBoundingClientRect()
				: undefined
		const offset = thumb
			? Num.subtract(event.clientX, Num.sum(thumb.left, Num.divideUnsafe(thumb.width, 2)))
			: 0
		drag = { slider, id: event.pointerId, offset }
		const ratio = ratioAt(slider, Num.subtract(event.clientX, offset))
		preview(slider, ratio)
		send(Msg.StartedScrub({ ratio }))
	}
	const move = (event: PointerEvent) => {
		if (!event.isPrimary || (drag && drag.id !== event.pointerId)) return
		const slider = drag?.slider ?? sliderOf(event.target)
		if (!slider || !ready() || (!drag && event.pointerType === "touch")) return
		if (frame !== undefined) cancelAnimationFrame(frame)
		frame = requestAnimationFrame(() => {
			frame = undefined
			const ratio = ratioAt(slider, Num.subtract(event.clientX, drag?.offset ?? 0))
			preview(slider, ratio)
			if (drag) send(Msg.MovedScrub({ ratio }))
		})
	}
	const up = (event: PointerEvent) => {
		if (drag?.id === event.pointerId)
			finish(ratioAt(drag.slider, Num.subtract(event.clientX, drag.offset)))
	}
	const abort = (event: PointerEvent) => {
		if (drag?.id === event.pointerId) cancel()
	}
	const out = (event: PointerEvent) => {
		if (!drag && sliderOf(event.target) !== sliderOf(event.relatedTarget)) hidePreview()
	}
	const keydown = (event: KeyboardEvent) => {
		if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey)
			return
		const key = pressedKey(event)
		if (drag) {
			if (key === "Escape") {
				event.preventDefault()
				cancel()
			}
			return
		}
		if (!ready() || isEditableTarget(event.target) || isDialogOpen()) return
		const slider = sliderOf(event.target)
		if (event.target instanceof Element) {
			if (
				event.target.closest(
					'[role="menu"], [role="listbox"], [role="dialog"], [role="tablist"], [role="combobox"]',
				)
			)
				return
			if (!slider && event.target.closest('[role="slider"]')) return
			if (
				key === " " &&
				event.target.closest('button, a, [role="button"], [role="checkbox"], [role="switch"]')
			)
				return
		}
		const message = replayShortcut(key, event.shiftKey, slider !== null)
		if (message === undefined) return
		event.preventDefault()
		if (event.repeat && message._tag !== "RequestedSeekBy") return
		hidePreview()
		send(message)
	}

	studio.addEventListener("pointerdown", down, { signal })
	studio.addEventListener("pointermove", move, { signal })
	studio.addEventListener("pointerup", up, { signal })
	studio.addEventListener("pointerout", out, { signal })
	studio.addEventListener("pointercancel", abort, { signal })
	studio.addEventListener("lostpointercapture", abort, { signal })
	window.addEventListener("keydown", keydown, { signal })
	window.addEventListener("blur", cancel, { signal })
	document.addEventListener(
		"fullscreenchange",
		() => {
			cancel()
			send(Msg.ChangedFullscreen({ isFullscreen: isFigureFullscreen(document.fullscreenElement) }))
		},
		{ signal },
	)
	return () => {
		controller.abort()
		hidePreview()
		if (drag?.slider.hasPointerCapture(drag.id)) drag.slider.releasePointerCapture(drag.id)
	}
}
