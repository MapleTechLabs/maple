import { HtmlCommand } from "effect/ui/html"
import { Effect } from "effect"
import { assert, describe, it } from "vitest"

import { entered, run, toasted } from "./story-kit"
import { ListMessage } from "./messages"
import { DeleteListedDashboard, DuplicateDashboard } from "./writes"

const FAILED = { message: "Dashboard persistence is temporarily unavailable", isRejected: false }

describe("dashboards list", () => {
	it("confirming a delete sends it once; a failed write turns the list read-only", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				s.send(ListMessage.PickedRowAction({ rowId: "dash_platform", value: "delete" }))
				assert.isTrue(s.model.isDeleteOpen)
				s.send(ListMessage.ClickedConfirmDelete()).expectExact(DeleteListedDashboard)
				assert.isTrue(s.model.isDeleting)
				s.keepPending(DeleteListedDashboard).send(ListMessage.ClickedConfirmDelete())
				s.expectExact(DeleteListedDashboard)
				// The dialog stays while the delete runs.
				s.send(ListMessage.RequestedCloseDeleteDialog())
				assert.isTrue(s.model.isDeleteOpen)
				s.resolve(DeleteListedDashboard, ListMessage.FailedDelete({ failure: FAILED }))
				assert.strictEqual(s.model.persistenceError, FAILED.message)
				assert.isFalse(s.model.isDeleting)
				assert.isFalse(s.model.isDeleteOpen)
				s.send(ListMessage.ClickedCreate()).expectNone()
			}),
		))

	it("a second Duplicate of the same dashboard waits for the first copy", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				const duplicate = ListMessage.PickedRowAction({ rowId: "dash_platform", value: "duplicate" })
				s.send(duplicate).expectExact(DuplicateDashboard)
				s.keepPending(DuplicateDashboard).send(duplicate).expectExact(DuplicateDashboard)
				s.resolve(
					DuplicateDashboard,
					ListMessage.FailedWrite({ failure: { message: "Name taken", isRejected: true } }),
				)
				toasted(s)
				s.send(duplicate).expectExact(DuplicateDashboard)
				assert.strictEqual(s.model.duplicatingId, "dash_platform")
				s.resolve(
					DuplicateDashboard,
					ListMessage.FailedWrite({ failure: { message: "Name taken", isRejected: true } }),
				)
				toasted(s)
				assert.isNull(s.model.duplicatingId)
			}),
		))
})

describe("dashboards list keys", () => {
	const press = (s: Effect.Success<ReturnType<typeof entered>>, key: string) => {
		s.send(ListMessage.PressedListKey({ key }))
		if (s.pending.length > 0) s.resolve(HtmlCommand.ScrollIntoView, { found: true })
	}

	it("J and K move the focus through the rows in their sorted order, and Escape clears it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered()
				// Newest-updated first: Payment (Oct 1), then Platform and Checkout (Sep 28).
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_payment")
				press(s, "j")
				assert.strictEqual(s.model.focusedId, "dash_platform")
				press(s, "k")
				assert.strictEqual(s.model.focusedId, "dash_payment")
				s.send(ListMessage.PressedListKey({ key: "Escape" })).expectNone()
				assert.isNull(s.model.focusedId)
			}),
		))
})
