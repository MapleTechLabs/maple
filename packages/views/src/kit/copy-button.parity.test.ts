// @effect-diagnostics experimentalApiUsage:off
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { copyButton, copyIndicator, init, view } from "../ui/copy-button"
import {
	CopyButton,
	CopyButtonEvents,
	CopyButtonMessage,
	CopyButtonView,
	CopyIndicator,
	WaitCopyStatus,
	WriteClipboard,
} from "./CopyButton"

describe("copy button parity", () => {
	it("the indicator in each status", async () => {
		for (const options of [
			{ status: "idle" },
			{ status: "copied", iconSize: 11, className: "ml-1" },
			{ status: "error", idleIcon: "BoltIcon" },
		] as const) {
			expect(
				await parityDifference(
					(h) => copyIndicator(h, options),
					(h) => CopyIndicator(h, options),
				),
			).toBeNull()
		}
	})

	it("the stateless button in each status and look", async () => {
		for (const options of [
			{ status: "idle", label: "trace id" },
			{ status: "copied", label: "trace id", idleLabel: "Copy", iconSize: 12 },
			{
				status: "error",
				label: "key",
				idleLabel: "Copy key",
				copiedLabel: "Done",
				errorLabel: "Nope",
				variant: "default",
				size: "sm",
				keepsFillInk: true,
				className: "w-full",
				slot: "tooltip-trigger",
			},
			{ status: "copied", label: "url", variant: "outline", idleIcon: "BoltIcon" },
		] as const) {
			expect(
				await parityDifference(
					(h) => copyButton(h, { ...options, onClick: "Clicked" }),
					(h) => CopyButtonView(h, options).on("click", "Clicked"),
				),
			).toBeNull()
		}
	})

	it("the stateful button as it first renders", async () => {
		expect(
			await parityDifference(
				(h) =>
					view(h, {
						model: init(),
						toParentMessage: (message) => message,
						value: "abc",
						label: "span id",
						iconSize: 11,
					}),
				(h) => CopyButton(h, { props: { value: "abc", label: "span id", iconSize: 11 } }),
			),
		).toBeNull()
	})
})

/** A Story run in its own scope, so the end check runs when the test's steps are done. */
const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("copy button story", () => {
	it("a copy shows copied, holds it, then reads idle", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CopyButton, { value: "abc", label: "id" })
				s.send(CopyButtonMessage.ClickedCopy()).expectExact(WriteClipboard)
				assert.deepStrictEqual(s.pending[0]?.command.args, { text: "abc", generation: 1 })
				s.resolve(WriteClipboard, CopyButtonMessage.SucceededWriteClipboard({ generation: 1 }))
				assert.strictEqual(s.model.status, "copied")
				s.emitted(CopyButtonEvents.Copied()).expectExact(WaitCopyStatus)
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
				assert.strictEqual(s.model.status, "idle")
			}),
		))

	it("a refused write shows the error", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CopyButton, { value: "abc", label: "id" })
				s.send(CopyButtonMessage.ClickedCopy())
				s.resolve(WriteClipboard, CopyButtonMessage.FailedWriteClipboard({ generation: 1 }))
				assert.strictEqual(s.model.status, "error")
				s.emitted(CopyButtonEvents.FailedCopy())
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
				assert.strictEqual(s.model.status, "idle")
			}),
		))

	it("an empty value fails at once, without writing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CopyButton, { value: "", label: "id" })
				s.send(CopyButtonMessage.ClickedCopy()).expectExact(WaitCopyStatus)
				assert.strictEqual(s.model.status, "error")
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
			}),
		))

	it("an older copy's hold leaves a newer copy's status alone", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CopyButton, { value: "abc", label: "id" })
				s.send(CopyButtonMessage.ClickedCopy())
				s.resolve(WriteClipboard, CopyButtonMessage.SucceededWriteClipboard({ generation: 1 }))
				s.emitted(CopyButtonEvents.Copied())
				// The first hold is still running when the second click lands.
				s.keepPending(WaitCopyStatus).send(CopyButtonMessage.ClickedCopy())
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 1 }))
				assert.strictEqual(s.model.status, "copied")
				s.resolve(WriteClipboard, CopyButtonMessage.FailedWriteClipboard({ generation: 2 }))
				assert.strictEqual(s.model.status, "error")
				s.emitted(CopyButtonEvents.FailedCopy())
				s.resolve(WaitCopyStatus, CopyButtonMessage.CompletedWaitCopyStatus({ generation: 2 }))
				assert.strictEqual(s.model.status, "idle")
			}),
		))
})
