// The 3D viewport through the page's update, as the Foldkit `scene3d` scene tests drove it: its
// view state, picking, and Customize's world load and saves.
import { ApplyWorldOpsResponse, WorldConflictError, type WorldEntityRecord } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as ToggleGroup from "@maple/views/kit/toggle-group.helpers"
import { Array as Arr, Option, Result } from "effect"
import { describe, expect, test } from "vitest"
import { Applied, Conflicted, Rejected } from "./model/factory/edits"
import * as Scene3d from "./model/scene3d"
import { ServiceMapMessage as Msg } from "./messages"
import {
	checkoutAt,
	clickPerspective,
	contextOf,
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
import { type ServiceMapModel, update } from "./update"

const commandNames = (model: ServiceMapModel, message: Msg) =>
	Arr.map(update(model, message, contextOf({ view: "3d" })).commands, (command) => command.name)

describe("service map 3D: viewport state", () => {
	test("Cascade switches the perspective; pressing it again keeps it, as legacy ignores a release", () => {
		const cascade = run(loaded3d(), [clickPerspective("cascade", 1)])
		expect(cascade.scene3d.perspective).toBe("cascade")
		expect(cascade.scene3d.perspectiveGroup.values).toEqual(["cascade"])
		const again = run(cascade, [clickPerspective("cascade", 1)])
		expect(again.scene3d.perspective).toBe("cascade")
		expect(again.scene3d.perspectiveGroup.values).toEqual(["cascade"])
	})

	test("an arrow key on the perspective toggle moves the tab stop and focuses it", () => {
		const step = update(
			loaded3d(),
			scene3d(
				Scene3d.Message.GotPerspectiveMessage({
					message: ToggleGroup.Message.PressedArrowKey({ index: 1 }),
				}),
			),
			contextOf({ view: "3d" }),
		)
		expect(step.model.scene3d.perspectiveGroup.highlightedIndex).toBe(1)
		// One Command: the focus on the newly highlighted item.
		expect(step.commands).toHaveLength(1)
	})

	test("the traffic button toggles, and every camera click is a new command", () => {
		const model = run(loaded3d(), [
			scene3d(Scene3d.Message.ClickedTraffic({ isFlowing: true })),
			scene3d(Scene3d.Message.ClickedCamera({ action: "in" })),
			scene3d(Scene3d.Message.ClickedCamera({ action: "in" })),
		])
		expect(model.scene3d.traffic).toBe(false)
		expect(model.scene3d.command).toEqual({ action: "in", serial: 2 })
	})

	test("under reduced motion the paused traffic can still be turned on", () => {
		expect(
			run(loaded3d(), [scene3d(Scene3d.Message.ClickedTraffic({ isFlowing: false }))]).scene3d.traffic,
		).toBe(true)
	})

	test("WebGL failing shows the fallback; the theme resolves the palette", () => {
		const model = run(loaded3d(), [
			scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
			scene3d(Scene3d.Message.FailedScene()),
		])
		expect(model.scene3d.isDark).toBe(false)
		expect(model.scene3d.isFailed).toBe(true)
	})

	test("switching to 3D starts the viewport over; staying in 3D keeps it", () => {
		const cascade = run(loaded3d(), [clickPerspective("cascade", 1)])
		expect(routeTo(cascade, { view: "3d", focusService: "payments" }).scene3d.perspective).toBe("cascade")
		const back = routeTo(routeTo(cascade, { view: "2d" }), { view: "3d" })
		expect(back.scene3d).toEqual(Scene3d.init())
	})
})

describe("service map 3D: picking", () => {
	test("a picked machine or sign becomes the map's selection, and a miss clears it", () => {
		const picked = run(loaded3d(), [scene3d(Scene3d.Message.PickedNode({ nodeId: "payments" }))])
		expect(selectedOf(picked)).toEqual(Option.some("payments"))
		expect(selectedOf(run(picked, [scene3d(Scene3d.Message.PickedNode({ nodeId: null }))]))).toEqual(
			Option.none(),
		)
	})

	test("a belt tag selects its target even when another node is selected", () => {
		const model = run(loaded3d(), [
			scene3d(Scene3d.Message.PickedNode({ nodeId: "checkout" })),
			scene3d(Scene3d.Message.PickedNode({ nodeId: "payments" })),
		])
		expect(selectedOf(model)).toEqual(Option.some("payments"))
	})

	test("picking the selection again changes nothing", () => {
		const picked = run(loaded3d(), [scene3d(Scene3d.Message.PickedNode({ nodeId: "payments" }))])
		const again = run(picked, [scene3d(Scene3d.Message.PickedNode({ nodeId: "payments" }))])
		expect(again.map).toEqual(picked.map)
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
	test("the viewport asks for the saved world once", () => {
		const entered = loaded3d()
		expect(commandNames(entered, scene3d(Scene3d.Message.ResolvedTheme({ isDark: true })))).toEqual([
			"service-map/LoadWorld",
		])
		const loading = run(entered, [scene3d(Scene3d.Message.ResolvedTheme({ isDark: true }))])
		expect(commandNames(loading, scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })))).toEqual([])
	})

	test("a failed load keeps the automatic map and Customize off, and offers a retry", () => {
		const failed = run(loaded3d(), [
			scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
			Msg.CompletedLoadWorld({ orgId: ORG, result: Result.fail(toLoadFailure("down")) }),
		])
		const model = run(failed, [scene3d(Scene3d.Message.ClickedCustomize())])
		expect(model.scene3d.worldState).toBe("failed")
		expect(model.scene3d.isEditing).toBe(false)
		expect(commandNames(failed, scene3d(Scene3d.Message.ClickedRetryLoad()))).toEqual([
			"service-map/LoadWorld",
		])
	})

	test("with no 3D scene (WebGL failed) there is nothing to customize", () => {
		const model = run(loaded3d(), [
			scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
			Msg.CompletedLoadWorld({ orgId: ORG, result: Result.succeed(world([])) }),
			scene3d(Scene3d.Message.FailedScene()),
			scene3d(Scene3d.Message.ClickedCustomize()),
		])
		expect(model.scene3d.isEditing).toBe(false)
	})

	test("Customize switches Cascade back to Atlas; leaving Atlas ends it", () => {
		const cascade = run(loaded3d(), [
			clickPerspective("cascade", 1),
			scene3d(Scene3d.Message.ResolvedTheme({ isDark: false })),
			Msg.CompletedLoadWorld({ orgId: ORG, result: Result.succeed(world([])) }),
			scene3d(Scene3d.Message.ClickedCustomize()),
		])
		expect(cascade.scene3d.perspective).toBe("atlas")
		expect(cascade.scene3d.isEditing).toBe(true)
		expect(run(cascade, [clickPerspective("cascade", 1)]).scene3d.isEditing).toBe(false)
	})

	test("one batch is in flight at a time; edits made meanwhile go out after it lands", () => {
		const model = customizing([])
		expect(commandNames(model, moveCheckout(12))).toEqual(["service-map/SaveWorld"])
		const saving = run(model, [moveCheckout(12)])
		expect(saving.scene3d.isSaving).toBe(true)
		expect(commandNames(saving, moveCheckout(18))).toEqual([])
		const queued = run(saving, [moveCheckout(18)])
		expect(commandNames(queued, applied(1, [checkoutAt(12, 1)]))).toEqual(["service-map/SaveWorld"])
	})

	test("a trip to 2D and back keeps unsent edits, and the batch in flight still lands", () => {
		const saving = run(customizing([]), [moveCheckout(12), moveCheckout(18)])
		const back = routeTo(routeTo(saving, { view: "2d" }), { view: "3d" })
		expect(back.scene3d.isEditing).toBe(false)
		expect(back.scene3d.world).toBe(saving.scene3d.world)
		// The queued move to x 18 goes out next, against the stored revision.
		expect(commandNames(back, applied(1, [checkoutAt(12, 1)]))).toEqual(["service-map/SaveWorld"])
	})

	test("an answer for another org or an older batch changes nothing", () => {
		const saving = run(customizing([]), [moveCheckout(12)])
		const otherOrg = Msg.CompletedSaveWorld({
			orgId: "org_other",
			batch: 1,
			result: Result.fail(toLoadFailure("x")),
		})
		expect(run(saving, [otherOrg])).toEqual(saving)
		const older = Msg.CompletedSaveWorld({
			orgId: ORG,
			batch: 0,
			result: Result.fail(toLoadFailure("x")),
		})
		expect(run(saving, [older]).scene3d.isSaving).toBe(true)
		const otherLoad = Msg.CompletedLoadWorld({ orgId: "org_other", result: Result.succeed(world([])) })
		expect(run(saving, [otherLoad])).toEqual(saving)
	})

	test("a batch the server refuses for good is undone and says so, and saving carries on", () => {
		const refused = run(customizing([]), [
			moveCheckout(12),
			Msg.CompletedSaveWorld({
				orgId: ORG,
				batch: 1,
				result: Result.succeed(Rejected.make({ message: "A world holds at most 5000 entities." })),
			}),
		])
		expect(refused.scene3d.world.value.local.size).toBe(0)
		expect(refused.scene3d.rejection).toBe("A world holds at most 5000 entities.")
		expect(refused.scene3d.isSaving).toBe(false)
		expect(commandNames(refused, moveCheckout(3))).toEqual(["service-map/SaveWorld"])
	})

	test("a late load answer never replaces a world already being edited", () => {
		const editing = run(customizing([]), [moveCheckout(12)])
		const late = run(editing, [
			Msg.CompletedLoadWorld({
				orgId: ORG,
				result: Result.succeed(world([paymentsRecord("tank", 9)])),
			}),
		])
		expect(late.scene3d.world).toBe(editing.scene3d.world)
	})

	test("back in 3D with nothing unsaved, the world is fetched again for teammates' changes", () => {
		const back = routeTo(routeTo(customizing([paymentsRecord("tank", 3)]), { view: "2d" }), {
			view: "3d",
		})
		expect(back.scene3d.worldState).toBe("idle")
		expect(commandNames(back, scene3d(Scene3d.Message.ResolvedTheme({ isDark: true })))).toEqual([
			"service-map/LoadWorld",
		])
	})

	test("losing a conflict says a teammate's change is on screen, until the next edit", () => {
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
		expect(lost.scene3d.isConflicted).toBe(true)
		expect(lost.scene3d.world.value.local.get(theirs.id)).toEqual(theirs.entity)
		expect(run(lost, [moveCheckout(3)]).scene3d.isConflicted).toBe(false)
	})

	for (const next of ["undo", "move"] as const) {
		test(`a lost save reply preserves the next ${next} and sends it against the committed revision`, () => {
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
			expect(editing.scene3d.isSaving).toBe(true)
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
			expect(retry.model.isConflicted).toBe(false)
			expect(retry.model.world.value.local.get(stored.id)).toEqual(wanted.entity)
			expect(retry.outMessage).toMatchObject({
				_tag: "SavedWorldOps",
				batch: 3,
				ops: [{ _tag: "Put", id: stored.id, expectedRevision: 2, entity: wanted.entity }],
			})
			const saved = run({ ...editing, scene3d: retry.model }, [applied(3, [wanted])])
			expect(saved.scene3d.isSaving).toBe(false)
			expect(saved.scene3d.world.value.known.get(stored.id)).toEqual(wanted)
		})
	}

	test("a failed save keeps the edit on screen until Retry", () => {
		const failed = run(customizing([]), [
			moveCheckout(12),
			scene3d(
				Scene3d.Message.SettledWorldOps({ batch: 1, result: Result.fail(toLoadFailure("offline")) }),
			),
		])
		expect(failed.scene3d.isSaveFailed).toBe(true)
		expect(failed.scene3d.world.value.local.size).toBe(1)
		expect(commandNames(failed, scene3d(Scene3d.Message.ClickedRetrySave()))).toEqual([
			"service-map/SaveWorld",
		])
	})
})
