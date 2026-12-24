import type { AlertFlowNode } from "@maple/domain/alert-flows"
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"

import { UNSET_RULE } from "../../model/flows/graph"

import { FLOW, RULES } from "../../model/flows/test-fixtures"
import { Navigate, ShowToast } from "../../../../app-requests"
import { DeleteFlow, FlowEditorMessage as Msg, SaveFlow } from "./messages"
import { type FlowEditorModel, NEW_NAME } from "./model"
import { editing, NAMES, NEW, pendingNames, run, settle, story, type StoryS } from "./scene"

const nodeIds = (model: FlowEditorModel) => Arr.map(model.graph.nodes, (node) => node.id)
const selectedOf = (model: FlowEditorModel): Option.Option<AlertFlowNode> =>
	Arr.findFirst(model.graph.nodes, (node) => node.id === model.selectedId)

/** Sends `message`, then answers the layout, focus and validation it asked for. */
const send = (s: StoryS, message: Msg) => {
	s.send(message)
	settle(s)
}

const connected = (source: string, sourceHandle: string | null, target: string) =>
	Msg.GotCanvasMessage({
		message: CanvasMessage.ConnectedNodes({ source, sourceHandle, target, targetHandle: null }),
	})

const steps = (body: (s: StoryS) => void, answers = NEW, model: Partial<FlowEditorModel> = {}) =>
	run(
		Effect.gen(function* () {
			const s = yield* story(answers, model)
			body(s)
		}),
	)

describe("alert flow editor steps", () => {
	it("N opens the picker from the selected step's free output, Escape closes it, overlays never open it", async () => {
		await expect(
			steps((s) => {
				send(s, Msg.ClickedNode({ nodeId: "both" }))
				s.send(Msg.PressedCanvasKey({ key: "n" }))
				expect(s.model.picker?.anchor).toEqual({ nodeId: "both", port: "not_met", before: null })
				expect(pendingNames(s)).toEqual([NAMES.focus])
				settle(s)
				send(s, Msg.PressedCanvasKey({ key: "Escape" }))
				expect(s.model.picker).toBeNull()
				expect(s.model.selectedId).toBe("both")
				send(s, Msg.ChangedOverlay({ overlay: "last_run" }))
				send(s, Msg.PressedCanvasKey({ key: "n" }))
				expect(s.model.picker).toBeNull()
			}, editing()),
		).resolves.toBeUndefined()

		// Enter in the picker takes the step named like the query, not one whose description holds it
		await expect(
			steps((s) => {
				send(s, Msg.ClickedAddStep())
				send(s, Msg.ChangedPickerQuery({ value: "end" }))
				send(s, Msg.SubmittedPicker())
				expect(Option.map(selectedOf(s.model), (node) => node.kind)).toEqual(Option.some("end"))
			}, editing()),
		).resolves.toBeUndefined()
	})

	it("deleting a flow asks first, says why it failed, and leaves without the unsaved-changes question", () =>
		expect(
			steps((s) => {
				send(s, Msg.ChangedName({ value: "Checkout, renamed" }))
				s.send(Msg.ClickedDelete())
				expect(s.model.isDeleteOpen).toBe(true)
				expect(s.pending).toHaveLength(0)
				s.send(Msg.ClickedConfirmDelete()).keepPending(DeleteFlow)
				// The dialog stays while the write is out, and a second click sends nothing.
				s.send(Msg.RequestedCloseDeleteDialog())
				s.send(Msg.ClickedConfirmDelete())
				expect(s.model.isDeleteOpen).toBe(true)
				s.resolve(
					DeleteFlow,
					Msg.FailedDelete({ failure: toLoadFailure(new globalThis.Error("down")) }),
				)
				expect(s.model.deleteFailure).not.toBeNull()
				expect(s.subscriptions).toContain("blocking:true")
				s.send(Msg.ClickedConfirmDelete()).keepPending(DeleteFlow)
				expect(s.subscriptions).not.toContain("blocking:true")
				s.resolve(DeleteFlow, Msg.SucceededDelete())
				s.resolve(Navigate, Component.noop)
			}, editing()),
		).resolves.toBeUndefined())

	it("a new flow's draft is locked while its create is out, and opens again when it fails", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddNode({ kind: "signal" }))
				send(
					s,
					Msg.EditedNode({
						node: { id: "signal", kind: "signal", rule_id: FLOW.rule_ids[0] ?? UNSET_RULE },
					}),
				)
				send(s, Msg.ClickedAddNode({ kind: "end" }))
				send(s, connected("signal", null, "end"))
				s.send(Msg.ClickedSave()).keepPending(SaveFlow)
				const sent = s.model
				// The page the create opens reads the saved flow, so nothing typed meanwhile would reach it.
				send(s, Msg.ChangedName({ value: "Typed while saving" }))
				send(s, Msg.ChangedMode({ mode: "live" }))
				send(s, Msg.ToggledEnabled())
				send(s, Msg.ClickedAddNode({ kind: "wait" }))
				send(s, Msg.ClickedDeleteNode({ nodeId: "end" }))
				send(s, Msg.EditedNode({ node: { id: "signal", kind: "signal", rule_id: UNSET_RULE } }))
				send(
					s,
					Msg.GotCanvasMessage({
						message: CanvasMessage.DraggedNode({ id: "signal", position: { x: 400, y: 400 } }),
					}),
				)
				send(s, Msg.PressedCanvasKey({ key: "Delete" }))
				expect(s.model).toMatchObject({
					name: sent.name,
					mode: sent.mode,
					enabled: sent.enabled,
					graph: sent.graph,
				})
				// A second click sends nothing while the first is out.
				s.send(Msg.ClickedSave())
				s.resolve(SaveFlow, Msg.FailedSave({ failure: toLoadFailure(new globalThis.Error("down")) }))
				expect(s.pending).toHaveLength(0)
				send(s, Msg.ChangedName({ value: "After the failure" }))
				expect(s.model.name).toBe("After the failure")
			}),
		).resolves.toBeUndefined())

	it("rules that sync after the sync gave up still seed an untouched flow, but not one already edited", async () => {
		const rule = RULES[0]
		if (rule === undefined) throw new Error("no rule")
		const late = { ...NEW, rules: undefined, search: { fromRule: rule.id } }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(late)
					s.loaded("rules", { _tag: "Unavailable" })
					expect(s.model.isSeedPending).toBe(false)
					expect(s.model.name).toBe(NEW_NAME)
					s.loaded("rules", { _tag: "Rows", rows: RULES })
					settle(s)
					expect(s.model.name).toBe(`${rule.name} flow`)
					expect(s.model.graph.nodes.length).toBeGreaterThan(0)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(late)
					s.loaded("rules", { _tag: "Unavailable" })
					send(s, Msg.ClickedAddNode({ kind: "wait" }))
					s.loaded("rules", { _tag: "Rows", rows: RULES })
					settle(s)
					expect(s.model.name).toBe(NEW_NAME)
					expect(nodeIds(s.model)).toEqual(["wait"])
				}),
			),
		).resolves.toBeUndefined()

		// the guard holds a navigation for edits no save carries, for a viewer who may edit
		const blocking = (s: StoryS) => s.subscriptions.includes("blocking:true")
		await expect(
			steps((s) => {
				expect(blocking(s)).toBe(false)
				send(s, Msg.ChangedName({ value: "Checkout, paged" }))
				expect(blocking(s)).toBe(true)
				s.send(Msg.ClickedSave())
				expect(blocking(s)).toBe(false)
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: { ...FLOW, name: "Checkout, paged" } }))
				s.resolve(ShowToast, Component.noop)
				expect(blocking(s)).toBe(false)
			}, editing()),
		).resolves.toBeUndefined()
		// An edit made while the save is out is not in it: leaving would drop it, so the guard holds.
		await expect(
			steps((s) => {
				send(s, Msg.ChangedName({ value: "Checkout, paged" }))
				s.send(Msg.ClickedSave()).keepPending(SaveFlow)
				expect(blocking(s)).toBe(false)
				send(s, Msg.ChangedName({ value: "Checkout, paged twice" }))
				expect(blocking(s)).toBe(true)
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: { ...FLOW, name: "Checkout, paged" } }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.name).toBe("Checkout, paged twice")
				expect(blocking(s)).toBe(true)
			}, editing()),
		).resolves.toBeUndefined()
		// A new flow's create carries the whole draft, and it stays carried on the way to its address.
		await expect(
			steps((s) => {
				send(s, Msg.ClickedAddNode({ kind: "signal" }))
				send(
					s,
					Msg.EditedNode({
						node: { id: "signal", kind: "signal", rule_id: FLOW.rule_ids[0] ?? UNSET_RULE },
					}),
				)
				send(s, Msg.ClickedAddNode({ kind: "end" }))
				send(s, connected("signal", null, "end"))
				expect(blocking(s)).toBe(true)
				s.send(Msg.ClickedSave()).keepPending(SaveFlow)
				expect(blocking(s)).toBe(false)
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: FLOW }))
				s.resolve(Navigate, Component.noop)
				expect(blocking(s)).toBe(false)
			}),
		).resolves.toBeUndefined()
		// A viewer who may not edit has nothing to lose, even over a draft that differs.
		await expect(
			steps(
				(s) => {
					expect(blocking(s)).toBe(false)
				},
				{ ...editing(), grants: ["telemetry:read"] },
				{ name: "Changed" },
			),
		).resolves.toBeUndefined()

		// a viewer who may not change flows edits nothing
		await expect(
			steps(
				(s) => {
					send(s, Msg.ChangedName({ value: "Mine now" }))
					send(s, Msg.ClickedAddNode({ kind: "wait" }))
					send(s, Msg.PressedCanvasKey({ key: "n" }))
					send(s, Msg.ClickedSave())
					expect(s.model.name).toBe(FLOW.name)
					expect(s.model.graph).toEqual(FLOW.graph)
					expect(s.model.picker).toBeNull()
					expect(s.pending).toHaveLength(0)
				},
				{ ...editing(), grants: ["telemetry:read"] },
			),
		).resolves.toBeUndefined()
	})
})
