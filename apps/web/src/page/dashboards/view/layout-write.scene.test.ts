import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { DashboardDocument } from "@maple/domain/http"
import { Option, Result, Schema, Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import type { PageContext } from "../../contract"
import { UpdateWidgetLayouts } from "./command"
import { canvasGridOf, shownLayoutOf } from "./grid"
import { Message } from "./message"
import type { Model } from "./model"
import { init, routeChanged, update } from "./update"

// A drop's write: what the grid draws while it saves, after it fails, and when results arrive late.

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
/** The session answering with a role that may edit and share dashboards. */
const asEditor = (model: Model): Model =>
	update(
		model,
		Message.CompletedFetchSession({ orgId, grants: Policy.grantsOf(["org:engineer"]) }),
		context,
	).model
const ROUTE = { dashboardId: "dash_platform", search: {} }

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const run = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => pageUpdate(current, message).model)
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const stat = (id: string, x: number) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint: "errors_summary",
		transform: { reduceToValue: { field: "totalErrors", aggregate: "first" } },
	},
	display: { title: id, unit: "number" },
	layout: { x, y: 0, w: 3, h: 2 },
})

const documentWith = (name: string, errorRateX: number) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name,
		timeRange: { type: "relative", value: "6h" },
		widgets: [stat("total-errors", 0), stat("error-rate", errorRateX)],
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

const editing = (): Model =>
	run(
		routeChanged(asEditor(init(ROUTE, context).model), { ...ROUTE, search: { mode: "edit" } }, context)
			.model,
		[
			Message.CompletedReadClock({ nowMs: Date.parse("2026-10-01T12:00:00Z") }),
			Message.UpdatedDashboard({ orgId, maybeDocument: Option.some(documentWith("Board", 3)) }),
			Message.MeasuredGrid({ width: 1200 }),
		],
	)

/** Drags `error-rate` to the far right, which writes its new box. */
const dropped = (model: Model) => {
	const pressed = pageUpdate(
		model,
		Message.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 }),
	)
	const moved = pageUpdate(
		pressed.model,
		Message.MovedPointer({ clientX: 1100, clientY: 100, gridLeft: 0, gridTop: 0 }),
	)
	return pageUpdate(moved.model, Message.ReleasedPointer())
}

const generationOf = (model: Model) => (model.layoutWrite === null ? -1 : model.layoutWrite.generation)

const shownX = (model: Model, id: string) => {
	const grid = canvasGridOf(model)
	if (grid === null) return undefined
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirst(shownLayoutOf(model, grid), (item) => item.i === id),
			(item) => item.x,
		),
	)
}

describe("a dropped layout's write", () => {
	test("a failed save draws the stored layout again and Try again sends the same write", () => {
		const drop = dropped(editing())
		expect(names(drop.commands)).toEqual([UpdateWidgetLayouts.name])
		expect(shownX(drop.model, "error-rate")).toBeGreaterThan(3)
		const failed = pageUpdate(
			drop.model,
			Message.CompletedLayoutWrite({
				generation: generationOf(drop.model),
				result: Result.fail("Conflict"),
			}),
		).model
		expect(failed.persistenceError).toBe("Conflict")
		expect(shownX(failed, "error-rate")).toBe(3)
		const retried = pageUpdate(failed, Message.ClickedRetryPersistence())
		expect(retried.model.persistenceError).toBeNull()
		expect(names(retried.commands)).toEqual([UpdateWidgetLayouts.name])
		expect(shownX(retried.model, "error-rate")).toBe(shownX(drop.model, "error-rate"))
	})

	test("another write succeeding keeps the failed drop's banner until Try again", () => {
		const drop = dropped(editing())
		const failed = pageUpdate(
			drop.model,
			Message.CompletedLayoutWrite({
				generation: generationOf(drop.model),
				result: Result.fail("Conflict"),
			}),
		).model
		const other = pageUpdate(failed, Message.CompletedWrite({ result: Result.succeed("Synced") })).model
		expect(other.persistenceError).toBe("Conflict")
		expect(names(pageUpdate(other, Message.ClickedRetryPersistence()).commands)).toEqual([
			UpdateWidgetLayouts.name,
		])
	})

	test("coming back online sends the failed write again", () => {
		const drop = dropped(editing())
		const failed = pageUpdate(
			drop.model,
			Message.CompletedLayoutWrite({
				generation: generationOf(drop.model),
				result: Result.fail("Offline"),
			}),
		).model
		expect(names(pageUpdate(failed, Message.CameBackOnline()).commands)).toEqual([
			UpdateWidgetLayouts.name,
		])
	})

	test("an older drop's failure arriving after a newer drop changes nothing", () => {
		const first = dropped(editing()).model
		const firstGeneration = generationOf(first)
		const back = pageUpdate(
			first,
			Message.PressedGrip({ widgetId: "error-rate", clientX: 1100, clientY: 100 }),
		)
		const movedBack = pageUpdate(
			back.model,
			Message.MovedPointer({ clientX: 500, clientY: 100, gridLeft: 0, gridTop: 0 }),
		)
		const second = pageUpdate(movedBack.model, Message.ReleasedPointer()).model
		expect(generationOf(second)).toBeGreaterThan(firstGeneration)
		const late = pageUpdate(
			second,
			Message.CompletedLayoutWrite({ generation: firstGeneration, result: Result.fail("Conflict") }),
		).model
		expect(late.persistenceError).toBeNull()
		expect(late.layoutWrite?._tag).toBe("Saving")
		expect(late.layoutWrite?.changes).toContainEqual(expect.objectContaining({ i: "error-rate", x: 3 }))
		expect(shownX(late, "error-rate")).toBe(shownX(second, "error-rate"))
	})

	test("a document update while the drop saves keeps drawing it, even the store's own echo", () => {
		const drop = dropped(editing()).model
		const droppedX = shownX(drop, "error-rate")
		const renamed = pageUpdate(
			drop,
			Message.UpdatedDashboard({ orgId, maybeDocument: Option.some(documentWith("Renamed", 3)) }),
		).model
		expect(shownX(renamed, "error-rate")).toBe(droppedX)
		// The store applies the write optimistically: its echo lands before the server answers.
		const echoed = pageUpdate(
			renamed,
			Message.UpdatedDashboard({
				orgId,
				maybeDocument: Option.some(documentWith("Renamed", droppedX ?? 0)),
			}),
		).model
		expect(echoed.layoutWrite?._tag).toBe("Saving")
		// The server then refuses it and the store rolls back: Try again still has the write to send.
		const failed = run(echoed, [
			Message.CompletedLayoutWrite({
				generation: generationOf(drop),
				result: Result.fail("Unavailable"),
			}),
			Message.UpdatedDashboard({ orgId, maybeDocument: Option.some(documentWith("Renamed", 3)) }),
		])
		expect(shownX(failed, "error-rate")).toBe(3)
		expect(names(pageUpdate(failed, Message.ClickedRetryPersistence()).commands)).toEqual([
			UpdateWidgetLayouts.name,
		])
	})

	test("a saved drop clears on the next document", () => {
		const drop = dropped(editing()).model
		const saved = pageUpdate(
			drop,
			Message.CompletedLayoutWrite({
				generation: generationOf(drop),
				result: Result.succeed("Synced"),
			}),
		).model
		expect(saved.layoutWrite?._tag).toBe("Saved")
		const next = pageUpdate(
			saved,
			Message.UpdatedDashboard({ orgId, maybeDocument: Option.some(documentWith("Board", 3)) }),
		).model
		expect(next.layoutWrite).toBeNull()
	})
})

const key = (value: string) =>
	Message.PressedGripKey({ widgetId: "error-rate", label: "Error rate", key: value, isShift: false })

/** `error-rate` picked up with Space and nudged one cell right, not yet dropped. */
const nudged = (model: Model) => run(model, [key(" "), key("ArrowRight")])

describe("a move under way when edit mode ends", () => {
	test("going Back to view mode mid keyboard move draws the stored layout and frees the grips", () => {
		const moving = nudged(editing())
		expect(shownX(moving, "error-rate")).toBe(4)
		// Keyboard Back keeps focus on the grip, which unmounts without a blur in some browsers.
		const viewing = routeChanged(moving, ROUTE, context)
		expect(viewing.model.keyboardMove).toBeNull()
		expect(names(viewing.commands)).not.toContain(UpdateWidgetLayouts.name)
		expect(shownX(viewing.model, "error-rate")).toBe(3)
		const editingAgain = routeChanged(
			viewing.model,
			{ ...ROUTE, search: { mode: "edit" } },
			context,
		).model
		const pressed = pageUpdate(
			editingAgain,
			Message.PressedGrip({ widgetId: "total-errors", clientX: 100, clientY: 100 }),
		).model
		expect(pressed.gesture?.widgetId).toBe("total-errors")
	})

	test("a write failing mid keyboard move puts the tile back and writes nothing", () => {
		const moving = nudged(editing())
		const failed = pageUpdate(moving, Message.CompletedWrite({ result: Result.fail("Unavailable") }))
		expect(failed.model.keyboardMove).toBeNull()
		expect(shownX(failed.model, "error-rate")).toBe(3)
		const retried = pageUpdate(failed.model, Message.CameBackOnline())
		expect(names(retried.commands)).not.toContain(UpdateWidgetLayouts.name)
		expect(shownX(retried.model, "error-rate")).toBe(3)
	})

	test("going Back mid drag ends the drag where it began", () => {
		const editable = editing()
		const pressed = pageUpdate(
			editable,
			Message.PressedGrip({ widgetId: "error-rate", clientX: 400, clientY: 100 }),
		).model
		const dragging = pageUpdate(
			pressed,
			Message.MovedPointer({ clientX: 1100, clientY: 100, gridLeft: 0, gridTop: 0 }),
		).model
		expect(shownX(dragging, "error-rate")).toBeGreaterThan(3)
		const viewing = routeChanged(dragging, ROUTE, context).model
		expect(viewing.gesture).toBeNull()
		expect(shownX(viewing, "error-rate")).toBe(3)
	})
})
