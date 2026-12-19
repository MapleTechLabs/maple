// The 3D viewport through the page's update, as the Foldkit `scene3d` scene tests drove it: its
// view state, picking, and Customize's world load and saves.
import { ApplyWorldOpsResponse, WorldConflictError, type WorldEntityRecord } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"

import { Option, Result } from "effect"
import { describe, expect, test } from "vitest"
import { Applied, Conflicted } from "./model/factory/edits"
import * as Scene3d from "./model/scene3d"
import { ServiceMapMessage as Msg } from "./messages"
import {
	checkoutAt,
	clickPerspective,
	customizing,
	loaded3d,
	moveCheckout,
	ORG,
	paymentsRecord,
	routeTo,
	run,
	scene3d,
	selectedOf,
	world,
} from "./scene3d-fixtures"

describe("service map 3D: viewport state", () => {
	test("switching to 3D starts the viewport over; staying in 3D keeps it", () => {
		const cascade = run(loaded3d(), [clickPerspective("cascade", 1)])
		expect(routeTo(cascade, { view: "3d", focusService: "payments" }).scene3d.perspective).toBe("cascade")
		const back = routeTo(routeTo(cascade, { view: "2d" }), { view: "3d" })
		expect(back.scene3d).toEqual(Scene3d.init())
	})
})

describe("service map 3D: picking", () => {
	test("a belt tag selects its target even when another node is selected", () => {
		const model = run(loaded3d(), [
			scene3d(Scene3d.Message.PickedNode({ nodeId: "checkout" })),
			scene3d(Scene3d.Message.PickedNode({ nodeId: "payments" })),
		])
		expect(selectedOf(model)).toEqual(Option.some("payments"))
	})
})

const applied = (batch: number, records: ReadonlyArray<WorldEntityRecord>) =>
	Msg.CompletedSaveWorld({
		orgId: ORG,
		batch,
		result: Result.succeed(
			Applied.make({ response: new ApplyWorldOpsResponse({ put: records, removed: [] }) }),
		),
	})

describe("service map 3D: customize", () => {
	test("an answer for another org or an older batch changes nothing", () => {
		const saving = run(customizing([]), [moveCheckout(12)])
		const otherOrg = Msg.CompletedSaveWorld({
			orgId: "org_other",
			batch: 1,
			result: Result.fail(toLoadFailure("x")),
		})
		expect.soft(run(saving, [otherOrg])).toEqual(saving)
		const older = Msg.CompletedSaveWorld({
			orgId: ORG,
			batch: 0,
			result: Result.fail(toLoadFailure("x")),
		})
		expect.soft(run(saving, [older]).scene3d.isSaving).toBe(true)
		const otherLoad = Msg.CompletedLoadWorld({ orgId: "org_other", result: Result.succeed(world([])) })
		expect.soft(run(saving, [otherLoad])).toEqual(saving)

		// a late load answer never replaces a world already being edited
		const editing = run(customizing([]), [moveCheckout(12)])
		const late = run(editing, [
			Msg.CompletedLoadWorld({
				orgId: ORG,
				result: Result.succeed(world([paymentsRecord("tank", 9)])),
			}),
		])
		expect.soft(late.scene3d.world).toBe(editing.scene3d.world)

		// losing a conflict says a teammate's change is on screen, until the next edit
		const theirs = checkoutAt(30, 2, "shed")
		const lost = run(customizing([]), [
			moveCheckout(12),
			Msg.CompletedSaveWorld({
				orgId: ORG,
				batch: 1,
				result: Result.succeed(
					Conflicted.make({
						conflict: new WorldConflictError({
							message: "changed",
							ids: [theirs.id],
							current: [theirs],
						}),
					}),
				),
			}),
		])
		expect.soft(lost.scene3d.isConflicted).toBe(true)
		expect.soft(lost.scene3d.world.value.local.get(theirs.id)).toEqual(theirs.entity)
		expect.soft(run(lost, [moveCheckout(3)]).scene3d.isConflicted).toBe(false)
	})

	test("a lost save reply preserves the next and sends it against the committed revision", () => {
		for (const next of ["undo", "move"] as const) {
			const stored = checkoutAt(12, 2)
			const failed = run(customizing([checkoutAt(0, 1)]), [
				moveCheckout(12),
				scene3d(
					Scene3d.Message.SettledWorldOps({
						batch: 1,
						result: Result.fail(toLoadFailure("offline")),
					}),
				),
			])
			const editing = run(failed, [
				next === "undo" ? scene3d(Scene3d.Message.ClickedUndo()) : moveCheckout(18),
			])
			expect
				.soft(
					editing.scene3d.isSaving,
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toBe(true)
			const retry = Scene3d.update(
				editing.scene3d,
				Scene3d.Message.SettledWorldOps({
					batch: 2,
					result: Result.succeed(
						Conflicted.make({
							conflict: new WorldConflictError({
								message: "changed",
								ids: [stored.id],
								current: [stored],
							}),
						}),
					),
				}),
			)
			const wanted = checkoutAt(next === "undo" ? 0 : 18, 3)
			expect
				.soft(
					retry.model.isConflicted,
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toBe(false)
			expect
				.soft(
					retry.model.world.value.local.get(stored.id),
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toEqual(wanted.entity)
			expect
				.soft(
					retry.outMessage,
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toMatchObject({
					_tag: "SavedWorldOps",
					batch: 3,
					ops: [{ _tag: "Put", id: stored.id, expectedRevision: 2, entity: wanted.entity }],
				})
			const saved = run({ ...editing, scene3d: retry.model }, [applied(3, [wanted])])
			expect
				.soft(
					saved.scene3d.isSaving,
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toBe(false)
			expect
				.soft(
					saved.scene3d.world.value.known.get(stored.id),
					`a lost save reply preserves the next ${next} and sends it against the committed revision`,
				)
				.toEqual(wanted)
		}
	})
})
