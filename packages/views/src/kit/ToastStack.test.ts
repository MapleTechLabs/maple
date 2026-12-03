// The toast stack's state machine for an Effect UI owner: a toast enters, its timer closes it, a
// hover holds every timer at what is left and the leave restarts it, and the exit removes it.
import { describe, expect, it } from "vitest"
import { init, Message } from "../ui/toast.helpers"
import { addToast, updateToasts } from "./ToastStack"

const added = () => addToast(init("toasts"), { title: "Saved", description: "", timeoutMs: 4000 })

describe("toast stack", () => {
	it("a new toast goes first, waits for its paint and starts its timer", () => {
		const step = added()
		expect(step.model.toasts[0]?.id).toBe("toasts-0")
		expect(step.model.toasts[0]?.phase).toBe("Starting")
		expect(step.work).toHaveLength(3)
		const opened = updateToasts(step.model, Message.CompletedToastEnter({ toastId: "toasts-0" }))
		expect(opened.model.toasts[0]?.phase).toBe("Open")
	})

	it("its timer's start records the deadline; the timeout closes it, the exit removes it", () => {
		const started = updateToasts(
			added().model,
			Message.StartedToastTimer({ toastId: "toasts-0", generation: 0, deadlineMs: 4000 }),
		)
		expect(started.model.toasts[0]?.deadlineMs).toBe(4000)
		const closing = updateToasts(
			started.model,
			Message.ElapsedToastTimeout({ toastId: "toasts-0", generation: 0 }),
		)
		expect(closing.model.toasts[0]?.phase).toBe("Ending")
		expect(closing.work).toHaveLength(1)
		const ended = updateToasts(closing.model, Message.EndedToastTransition({ toastId: "toasts-0" }))
		expect(ended.model.toasts).toEqual([])
	})

	it("a hover holds every timer at what is left, and the leave restarts it from there", () => {
		const started = updateToasts(
			added().model,
			Message.StartedToastTimer({ toastId: "toasts-0", generation: 0, deadlineMs: 4000 }),
		)
		const hovered = updateToasts(started.model, Message.EnteredViewport())
		expect(hovered.work).toHaveLength(1)
		const paused = updateToasts(hovered.model, Message.PausedToastTimers({ nowMs: 1500 }))
		expect(paused.model.toasts[0]?.remainingMs).toBe(2500)
		expect(paused.model.toasts[0]?.deadlineMs).toBeNull()
		// The old timer elapsing while held changes nothing.
		const stale = updateToasts(
			paused.model,
			Message.ElapsedToastTimeout({ toastId: "toasts-0", generation: 0 }),
		)
		expect(stale.model.toasts[0]?.phase).toBe("Starting")
		const left = updateToasts(paused.model, Message.LeftViewport())
		expect(left.model.toasts[0]?.timerGeneration).toBe(2)
		expect(left.work).toHaveLength(2)
	})
})
