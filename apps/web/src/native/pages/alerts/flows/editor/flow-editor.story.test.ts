// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The alert flow editor's steps and requests (Story), as the Foldkit editor's update tests held them.
import { parseEdge } from "@maple/alerting-core/flows"
import type { AlertFlowNode } from "@maple/domain/alert-flows"
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Effect, Option, Order } from "effect"
import { describe, expect, it } from "vitest"
import { outlineOf, pickerKinds, placedNodes } from "../../../../model/alerts/flows/editor-derive"
import { UNSET_RULE } from "../../../../model/alerts/flows/graph"
import { FLOW_TEMPLATES } from "../../../../model/alerts/flows/templates"
import { BACKTEST, FLOW, RULES } from "../../../../model/alerts/flows/test-fixtures"
import { CloseRailSheet, LeavePage, Navigate, ShowToast } from "../../../../app-requests"
import {
	BacktestFlowGraph,
	CARD_SIZE,
	FlowEditorMessage as Msg,
	RefreshFlowChains,
	RefreshFlowReads,
	SaveFlow,
} from "./messages"
import { type FlowEditorModel, NEW_NAME } from "./model"
import { editing, NAMES, NEW, pendingNames, run, settle, story, type StoryS } from "./scene"

const edgesOf = (model: FlowEditorModel) => Arr.map(model.graph.edges, (edge) => `${edge.from}->${edge.to}`)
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
	it("a template seeds an empty flow and lays it out, and never replaces steps already there", () =>
		expect(
			steps((s) => {
				const template = FLOW_TEMPLATES[0]
				if (template === undefined) throw new Error("no template")
				s.send(Msg.ClickedTemplate({ templateId: template.id }))
				expect(pendingNames(s)).toContain(NAMES.layout)
				settle(s)
				expect(s.model.name).toBe(template.name)
				expect(s.model.graph.nodes.length).toBe(template.graph.nodes.length)
				const seeded = s.model.graph
				send(s, Msg.ClickedTemplate({ templateId: template.id }))
				expect(s.model.graph).toEqual(seeded)
			}),
		).resolves.toBeUndefined())

	it("a step picked from an output is wired from it; Enter takes the first step listed", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddNode({ kind: "signal" }))
				const anchor = { nodeId: "signal", port: "out", before: null }
				s.send(Msg.ClickedAddAt({ anchor }))
				expect(pendingNames(s)).toEqual([NAMES.focus])
				settle(s)
				send(s, Msg.ChangedPickerQuery({ value: "status" }))
				send(s, Msg.SubmittedPicker())
				expect(edgesOf(s.model)).toEqual(["signal->status_page"])
				expect(s.model.selectedId).toBe("status_page")
				expect(s.model.picker).toBeNull()
			}),
		).resolves.toBeUndefined())

	it("the + on an edge puts the step between the edge's two ends and lays the flow out again", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddAt({ anchor: { nodeId: "confirm", port: "holds", before: "context" } }))
				// A step on an edge has to carry on, so End is not offered; a start never is.
				const kinds = s.model.picker === null ? [] : pickerKinds(s.model.picker)
				expect(kinds).not.toContain("end")
				expect(kinds).not.toContain("signal")
				s.send(Msg.ClickedAddNode({ kind: "gate" }))
				expect(pendingNames(s)).toContain(NAMES.layout)
				settle(s)
				expect(edgesOf(s.model)).toContain("confirm.holds->gate")
				expect(edgesOf(s.model)).toContain("gate.pass->context")
				expect(edgesOf(s.model)).not.toContain("confirm.holds->context")
				// The outline reads the new step where it now runs: after the wait, before the gather.
				const order = Arr.map(outlineOf(s.model.graph), (row) => row.nodeId)
				const at = (id: string) =>
					Option.getOrElse(
						Arr.findFirstIndex(order, (row) => row === id),
						() => -1,
					)
				expect(at("gate")).toBeGreaterThan(at("confirm"))
				expect(at("gate")).toBeLessThan(at("context"))
			}, editing()),
		).resolves.toBeUndefined())

	it("the outline lists every step once", () =>
		expect(
			steps((s) => {
				const rows = outlineOf(s.model.graph)
				expect(
					Arr.sort(
						Arr.map(rows, (row) => row.nodeId),
						Order.String,
					),
				).toEqual(Arr.sort(nodeIds(s.model), Order.String))
			}, editing()),
		).resolves.toBeUndefined())

	it("N opens the picker from the selected step's free output, Escape closes it, overlays never open it", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a step added without an anchor lands unwired, and Delete removes the selected one", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddNode({ kind: "wait" }))
				expect(nodeIds(s.model)).toEqual(["wait"])
				expect(s.model.selectedId).toBe("wait")
				send(s, Msg.ClickedAddNode({ kind: "wait" }))
				expect(nodeIds(s.model)).toEqual(["wait", "wait_2"])
				send(s, Msg.PressedCanvasKey({ key: "Delete" }))
				expect(nodeIds(s.model)).toEqual(["wait"])
			}),
		).resolves.toBeUndefined())

	it("dragging from an output to another node connects them; an edge into a signal is refused", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddNode({ kind: "signal" }))
				send(s, Msg.ClickedAddNode({ kind: "wait" }))
				send(s, connected("signal", "out", "wait"))
				expect(edgesOf(s.model)).toEqual(["signal->wait"])
				// A second edge between the same two steps is refused.
				send(s, connected("wait", "recovered", "wait"))
				expect(edgesOf(s.model)).toEqual(["signal->wait"])
				send(s, connected("wait", "holds", "signal"))
				expect(edgesOf(s.model)).toEqual(["signal->wait"])
				expect(s.model.notice).toBe(
					"Signals and incident events start paths, so nothing connects into them",
				)
			}),
		).resolves.toBeUndefined())

	it("renaming a branch path moves the edge that leaves it", () =>
		expect(
			steps((s) => {
				const route = Arr.findFirst(s.model.graph.nodes, (node) => node.id === "route")
				if (Option.isNone(route) || route.value.kind !== "branch") throw new Error("no branch")
				const renamed = {
					...route.value,
					paths: Arr.map(route.value.paths, (path) =>
						path.id === "upstream" ? { ...path, id: "provider" } : path,
					),
				}
				send(s, Msg.RenamedBranchPath({ from: "upstream", to: "provider", node: renamed }))
				expect(edgesOf(s.model)).toContain("route.provider->tell_payments")
				expect(edgesOf(s.model)).not.toContain("route.upstream->tell_payments")
			}, editing()),
		).resolves.toBeUndefined())

	it("Enter in the picker takes the step named like the query, not one whose description holds it", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedAddStep())
				send(s, Msg.ChangedPickerQuery({ value: "end" }))
				send(s, Msg.SubmittedPicker())
				expect(Option.map(selectedOf(s.model), (node) => node.kind)).toEqual(Option.some("end"))
			}, editing()),
		).resolves.toBeUndefined())

	it("a step added after a pinned step moves off a card already sitting below it", async () => {
		const signal = {
			id: "signal",
			kind: "signal" as const,
			rule_id: FLOW.rule_ids[0] ?? UNSET_RULE,
			position: { x: 0, y: 0 },
		}
		const addedAfter = (nodes: ReadonlyArray<AlertFlowNode>) =>
			Effect.gen(function* () {
				const s = yield* story(editing({ nodes: [...nodes], edges: [] }))
				send(s, Msg.ClickedAddAt({ anchor: { nodeId: "signal", port: "out", before: null } }))
				send(s, Msg.ClickedAddNode({ kind: "notify" }))
				return Option.getOrNull(
					Option.flatMap(selectedOf(s.model), (node) => Option.fromNullishOr(node.position)),
				)
			})
		const free = await Effect.runPromise(Effect.scoped(addedAfter([signal])))
		expect(free).not.toBeNull()
		if (free === null) return
		const blocker: AlertFlowNode = {
			id: "blocker",
			kind: "wait",
			minutes: 3,
			recheck: true,
			position: free,
		}
		const moved = await Effect.runPromise(Effect.scoped(addedAfter([signal, blocker])))
		expect(moved).not.toBeNull()
		if (moved === null) return
		const overlaps =
			Math.abs(moved.x - free.x) < CARD_SIZE.width && Math.abs(moved.y - free.y) < CARD_SIZE.height
		expect(overlaps).toBe(false)
	})

	it("a step added with no anchor beside laid-out cards is left to the layout, clear of the rest", () =>
		expect(
			steps((s) => {
				s.send(Msg.ClickedAddNode({ kind: "gate" }))
				expect(pendingNames(s)).toContain(NAMES.layout)
				settle(s)
				expect(Option.map(selectedOf(s.model), (node) => node.position)).toEqual(
					Option.some(undefined),
				)
				const placed = placedNodes(s.model)
				const newcomer = Arr.findFirst(placed, (node) => node.id === s.model.selectedId)
				expect(Option.isSome(newcomer)).toBe(true)
				const overlaps = Option.exists(newcomer, ({ id, position }) =>
					Arr.some(
						placed,
						(other) =>
							other.id !== id &&
							Math.abs(other.position.x - position.x) < CARD_SIZE.width &&
							Math.abs(other.position.y - position.y) < CARD_SIZE.height,
					),
				)
				expect(overlaps).toBe(false)
			}, editing()),
		).resolves.toBeUndefined())

	it("edits made while a save is out stay on top of the saved flow", () =>
		expect(
			steps((s) => {
				send(s, Msg.ChangedName({ value: "Checkout, v4" }))
				s.send(Msg.ClickedSave())
				s.expectExact(SaveFlow)
				// The rename alone leaves the graph as saved: it is not sent, so the version stays.
				expect(s.pending[0]?.command.args).toMatchObject({
					name: "Checkout, v4",
					isGraphChanged: false,
				})
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: { ...FLOW, name: "Checkout, v4" } }))
				s.expectExact(ShowToast)
				s.resolve(ShowToast, Component.noop)
				expect(s.model.saved?.name).toBe("Checkout, v4")
				send(s, Msg.ChangedName({ value: "Checkout, v5" }))
				s.send(Msg.ClickedSave()).keepPending(SaveFlow)
				send(s, Msg.ChangedName({ value: "Checkout, v6" }))
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: { ...FLOW, name: "Checkout, v5" } }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.name).toBe("Checkout, v6")
				expect(s.model.saved?.name).toBe("Checkout, v5")
				// What was typed meanwhile is the next save.
				s.send(Msg.ClickedSave())
				expect(s.pending[0]?.command.args).toMatchObject({ name: "Checkout, v6" })
				s.resolve(SaveFlow, Msg.FailedSave({ failure: toLoadFailure(new globalThis.Error("down")) }))
			}, editing()),
		).resolves.toBeUndefined())

	it("a canvas click below lg closes the inspector's rail sheet with it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* story(
					NEW,
					{ selectedId: "errors", isInspectorOpen: true },
					{ openRail: "right" },
				)
				s.send(Msg.ClickedPane())
				expect(s.model.isInspectorOpen).toBe(false)
				s.expectExact(CloseRailSheet)
				s.resolve(CloseRailSheet, Component.noop)
			}),
		))

	it("a layout that failed keeps the cards where they were", () =>
		expect(
			steps((s) => {
				const before = s.model.layout
				send(s, Msg.CompletedLayout({ positions: {}, fit: true }))
				expect(s.model.layout).toEqual(before)
			}, editing()),
		).resolves.toBeUndefined())

	it("a step rewritten by another control drops what was typed into its boxes; another selection too", () =>
		expect(
			steps((s) => {
				send(s, Msg.ClickedNode({ nodeId: "both" }))
				send(
					s,
					Msg.TypedField({
						id: "flow-node-both-groups",
						text: "http.route,",
						outcome: {
							_tag: "Edit",
							node: {
								id: "both",
								kind: "correlate",
								mode: "all",
								within_minutes: 10,
								match_groups_on: ["http.route"],
							},
						},
					}),
				)
				expect(s.model.fieldText).toEqual({ "flow-node-both-groups": "http.route," })
				send(
					s,
					Msg.EditedNode({
						node: {
							id: "both",
							kind: "correlate",
							mode: "any",
							within_minutes: 10,
							match_groups_on: [],
						},
					}),
				)
				expect(s.model.fieldText).toEqual({})
				send(
					s,
					Msg.TypedField({
						id: "flow-node-both-groups",
						text: "http.route, service.name",
						outcome: {
							_tag: "Edit",
							node: {
								id: "both",
								kind: "correlate",
								mode: "all",
								within_minutes: 10,
								match_groups_on: ["http.route", "service.name"],
							},
						},
					}),
				)
				const groups = Arr.findFirst(s.model.graph.nodes, (node) => node.id === "both")
				expect(
					Option.map(groups, (node) => (node.kind === "correlate" ? node.match_groups_on : [])),
				).toEqual(Option.some(["http.route", "service.name"]))
				send(s, Msg.ClickedNode({ nodeId: "confirm" }))
				expect(s.model.fieldText).toEqual({})
			}, editing()),
		).resolves.toBeUndefined())

	it("an inspector edit changes the graph and asks the API to validate it again", () =>
		expect(
			steps((s) => {
				s.send(Msg.EditedNode({ node: { id: "confirm", kind: "wait", minutes: 7, recheck: true } }))
				expect(pendingNames(s)).toEqual([NAMES.validate])
				settle(s)
				expect(s.model.remote?.seq).toBe(s.model.validationSeq)
			}, editing()),
		).resolves.toBeUndefined())

	it("a validation answer for an older graph is dropped", () =>
		expect(
			steps((s) => {
				send(
					s,
					Msg.CompletedValidate({
						seq: s.model.validationSeq - 1,
						validation: {
							object: "alert_flow_validation",
							valid: true,
							issues: [],
							warnings: [],
							summary: "",
						},
					}),
				)
				expect(s.model.remote).toBeNull()
			}, editing()),
		).resolves.toBeUndefined())

	it("the backtest replays the graph once, and an answer for an older graph keeps the replay it had", () =>
		expect(
			steps((s) => {
				const entered = s.model.validationSeq
				s.send(Msg.ChangedOverlay({ overlay: "backtest" }))
				expect(pendingNames(s)).toEqual([NAMES.backtest])
				s.resolve(BacktestFlowGraph, Msg.CompletedBacktest({ seq: entered, backtest: BACKTEST }))
				expect(s.model.backtestSeq).toBe(entered)
				send(s, Msg.CompletedBacktest({ seq: entered + 1, backtest: BACKTEST }))
				expect(s.model.backtestSeq).toBe(entered)
				// Back to Edit and into Backtest again: the replay is current, so nothing is asked.
				send(s, Msg.ChangedOverlay({ overlay: "edit" }))
				send(s, Msg.ChangedOverlay({ overlay: "backtest" }))
				expect(s.pending).toHaveLength(0)
			}, editing()),
		).resolves.toBeUndefined())

	it("saving a new flow creates it and opens it at its own address", () =>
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
				s.send(Msg.ClickedSave())
				s.expectExact(SaveFlow)
				const graph = s.model.pendingSave?.graph
				expect(
					Arr.map(graph?.edges ?? [], (edge) => `${parseEdge(edge).from}->${parseEdge(edge).to}`),
				).toEqual(["signal->end"])
				expect(s.pending[0]?.command.args).toMatchObject({ editingId: null, isGraphChanged: true })
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: FLOW }))
				s.expectExact(Navigate)
				expect(s.pending[0]?.command.args).toMatchObject({
					url: expect.stringMatching(/^\/alerts\/flows\/./u),
					isReplace: true,
					toast: { title: "Alert flow created" },
				})
				s.resolve(Navigate, Component.noop)
				// It stays saving on its way to the flow's own address, so nothing holds the navigation.
				expect(s.model).toMatchObject({ saved: FLOW, isSaving: true })
			}),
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

	it("a saved flow's Save stays off until something changes, and saving a change says so", () =>
		expect(
			steps((s) => {
				// Unchanged, Save sends nothing.
				s.send(Msg.ClickedSave())
				expect(s.pending).toHaveLength(0)
				send(s, Msg.ChangedName({ value: "Checkout outage, paged" }))
				s.send(Msg.ClickedSave())
				s.resolve(SaveFlow, Msg.SucceededSave({ flow: { ...FLOW, name: "Checkout outage, paged" } }))
				s.expectExact(ShowToast)
				expect(s.pending[0]?.command.args).toMatchObject({ title: "Saved Checkout outage, paged" })
				s.resolve(ShowToast, Component.noop)
				s.send(Msg.ClickedSave())
				expect(s.pending).toHaveLength(0)
			}, editing()),
		).resolves.toBeUndefined())

	it("the flow's first read opens the draft, lays it out and checks it; a later read leaves edits alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...editing(), existing: undefined })
					expect(s.model.isOpened).toBe(false)
					s.loaded("existing", FLOW)
					expect(pendingNames(s)).toEqual([NAMES.layout, NAMES.validate])
					settle(s)
					expect(s.model.name).toBe(FLOW.name)
					send(s, Msg.ChangedName({ value: "Renamed" }))
					s.loaded("existing", { ...FLOW, name: "Renamed elsewhere" })
					expect(s.model.name).toBe("Renamed")
				}),
			),
		).resolves.toBeUndefined())

	it("a cached flow shown while it refetches does not open the draft; the settled read does", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ ...editing(), existing: undefined })
					s.loaded("existing", { ...FLOW, version: 3, name: "Checkout outage" }, { waiting: true })
					expect(s.model.isOpened).toBe(false)
					expect(s.pending).toHaveLength(0)
					s.loaded("existing", { ...FLOW, version: 4, name: "Checkout outage, changed elsewhere" })
					settle(s)
					expect(s.model.name).toBe("Checkout outage, changed elsewhere")
					expect(s.model.saved?.version).toBe(4)
				}),
			),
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
	})

	it("the guard holds a navigation for edits no save carries, for a viewer who may edit", async () => {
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
	})

	it("a flow from a rule waits for the rules, then seeds the rule's signal and its notify", () =>
		expect(
			run(
				Effect.gen(function* () {
					const rule = RULES[0]
					if (rule === undefined) throw new Error("no rule")
					const s = yield* story({ ...NEW, rules: undefined, search: { fromRule: rule.id } })
					expect(s.model.isSeedPending).toBe(true)
					s.loaded("rules", { _tag: "Rows", rows: RULES })
					expect(s.model.isSeedPending).toBe(false)
					expect(s.model.name).toBe(`${rule.name} flow`)
					expect(
						Arr.findFirst(s.model.graph.nodes, (node) => node.kind === "signal"),
					).toMatchObject(Option.some({ rule_id: rule.id }))
					settle(s)
				}),
			),
		).resolves.toBeUndefined())

	it("a viewer who may not change flows edits nothing", () =>
		expect(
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
		).resolves.toBeUndefined())

	it("a held navigation asks first, and Discard leaves past the guard", () =>
		expect(
			steps((s) => {
				send(s, Msg.BlockedNavigation({ url: "/alerts" }))
				expect(s.model.isLeaveOpen).toBe(true)
				s.send(Msg.ClickedDiscard())
				expect(pendingNames(s)).toEqual([NAMES.leave])
				expect(s.pending[0]?.command.args).toEqual({ url: "/alerts", isReplace: false })
				s.resolve(LeavePage, Component.noop)
			}),
		).resolves.toBeUndefined())

	it("Try again reads a failed list again", () =>
		expect(
			steps((s) => {
				s.loadFailed("chains", toLoadFailure(new globalThis.Error("network")))
				s.send(Msg.ClickedRetryList({ list: "chains" }))
				expect(pendingNames(s)).toEqual([NAMES.refreshChains])
				s.resolve(RefreshFlowChains, Component.noop)
				s.send(Msg.ClickedRetryList({ list: "lastRun" }))
				expect(pendingNames(s)).toEqual([NAMES.refresh])
				s.resolve(RefreshFlowReads, Component.noop)
			}, editing()),
		).resolves.toBeUndefined())
})
