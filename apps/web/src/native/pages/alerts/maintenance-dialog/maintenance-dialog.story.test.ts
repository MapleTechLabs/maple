// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { MaintenanceDialogNoDeps } from "./MaintenanceDialog"
import { MaintenanceDialogMessage as Msg, SaveMaintenanceWindow } from "./messages"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const NOW = Date.UTC(2026, 10, 6, 13, 20)
const PROPS = {
	id: "test-window",
	open: true,
	window: null,
	nowMs: NOW,
	timeZone: "Europe/Berlin",
	rules: [],
}

describe("maintenance window dialog", () => {
	it("an incomplete form saves nothing and shows its errors", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(MaintenanceDialogNoDeps, PROPS)
					s.keepPending("zones")
					s.send(Msg.ClickedSave()).expectNone()
					expect(s.model.isShowingErrors).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("keeps the dialog open with the server's refusal inline, and drops edits while it saves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(MaintenanceDialogNoDeps, PROPS)
					s.keepPending("zones")
					s.send(Msg.ChangedName({ value: "Nightly backup" }))
					s.send(Msg.ChangedMatcher({ field: "services", value: "checkout" }))
					s.send(Msg.ToggledDay({ day: "sat" }))
					s.send(Msg.ClickedSave()).expectExact(SaveMaintenanceWindow)
					s.keepPending(SaveMaintenanceWindow)
					s.send(Msg.ChangedName({ value: "Ignored" }))
					expect(s.model.form.name).toBe("Nightly backup")
					s.resolve(SaveMaintenanceWindow, Msg.FailedSave({ message: "Unknown rule in matchers." }))
					expect(s.model.saveError).toBe("Unknown rule in matchers.")
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
