import { OrgId } from "@maple/domain"
import { AlertFlowPublicId } from "@maple/domain/http/v2"
import { AttachFlowCanvas } from "@maple/views/service-map/xyflow/attach"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Option, Order, Result, Schema } from "effect"
import {
	click,
	Command,
	expect as expectView,
	given,
	Mount,
	role,
	scene,
	text,
	type,
	within,
	withViewInputs,
} from "foldkit/scene"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { describe, expect, test } from "vitest"
import { ORG } from "../../../kit/alert-test-rows"
import type { PageContext } from "../../../contract"
import { parseEdge } from "@maple/alerting-core/flows"
import {
	BACKTEST,
	CHAINS,
	DESTINATIONS,
	FLOW,
	FLOW_ID,
	BROKEN_GRAPH,
	RULES,
	RUN,
	STATUS_PAGES,
} from "../shared/test-fixtures"
import { CARD_SIZE, FetchChains, FocusPicker, ValidateGraph } from "./command"
import { outlineOf, pickerKinds, placedNodes, saveBlock } from "./derive"
import { UNSET_RULE } from "../shared/graph"
import { FLOW_TEMPLATES } from "../shared/templates"
import { Message, type Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasAlertFlows: true,
}
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const run = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => pageUpdate(current, message).model)
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const lists = [
	Message.UpdatedRules({ orgId: ORG, rows: RULES }),
	Message.UpdatedDestinations({ orgId: ORG, rows: DESTINATIONS }),
	Message.CompletedFetchChains({ result: Result.succeed(CHAINS) }),
	Message.CompletedFetchStatusPages({ result: Result.succeed(STATUS_PAGES) }),
]

const newFlow = () => run(init({ _tag: "AlertFlowNew", search: {} }, context).model, lists)
const existing = (graph = FLOW.graph) =>
	run(init({ _tag: "AlertFlow", flowId: Schema.encodeSync(AlertFlowPublicId)(FLOW_ID) }, context).model, [
		...lists,
		Message.CompletedFetchFlow({ result: Result.succeed({ ...FLOW, graph }) }),
	])

const paned = () =>
	Mount.resolve(
		{ name: AttachFlowCanvas.name },
		Message.GotCanvasMessage({ message: Canvas.Message.ResizedPane({ width: 1100, height: 700 }) }),
	)

const VALID = { object: "alert_flow_validation" as const, valid: true, issues: [], warnings: [], summary: "" }

const edgesOf = (model: Model) => Arr.map(model.graph.edges, (edge) => `${edge.from}->${edge.to}`)

describe("alert flow canvas editor", () => {
	test("a new flow starts from a signal or a template, with the first step open in the inspector", () => {
		scene(
			{ update: pageUpdate, view },
			given(newFlow()),
			paned(),
			expectView(text("Start with what should set this flow off")).toExist(),
			expectView(role("button", { name: "Add step" })).not.toExist(),
			click(role("button", { name: "Add a signal" })),
			expectView(text("Start with what should set this flow off")).not.toExist(),
			expectView(within(role("region", { name: "Inspector" }), text("Signal"))).toExist(),
			expectView(role("button", { name: "Delete step" })).toExist(),
		)
		const template = FLOW_TEMPLATES[0]
		expect(template).toBeDefined()
		if (template === undefined) return
		const seeded = pageUpdate(newFlow(), Message.ClickedTemplate({ templateId: template.id }))
		expect(seeded.model.name).toBe(template.name)
		expect(seeded.model.graph.nodes.length).toBe(template.graph.nodes.length)
		expect(names(seeded.commands)).toContain("LayoutAlertFlowGraph")
		// A template never replaces steps the person already has.
		const kept = pageUpdate(seeded.model, Message.ClickedTemplate({ templateId: template.id }))
		expect(kept.model.graph).toEqual(seeded.model.graph)
	})

	test("the + under a free output opens the step picker, and the step picked is wired from that output", () => {
		const started = pageUpdate(newFlow(), Message.ClickedAddNode({ kind: "signal" })).model
		scene(
			{ update: pageUpdate, view },
			given(started),
			paned(),
			click(role("button", { name: "Add a step after When" })),
			Command.resolve(FocusPicker, Message.CompletedFocusPicker()),
			expectView(text("Runs after Signal.")).toExist(),
			// Nothing connects into a signal, so the picker does not offer one here.
			expectView(role("button", { name: /^Signal/ })).not.toExist(),
			expectView(role("button", { name: /^Notify/ })).toExist(),
			type(role("textbox", { name: "Search steps" }), "recheck"),
			expectView(role("button", { name: /^Notify/ })).not.toExist(),
			click(role("button", { name: /^Wait/ })),
			expectView(text("3m and recheck")).toExist(),
			expectView(text("Wait minutes")).toExist(),
			expectView(text("Runs after Signal.")).not.toExist(),
		)
		const opened = pageUpdate(
			started,
			Message.ClickedAddAt({ anchor: { nodeId: "signal", port: "out", before: null } }),
		).model
		const wired = pageUpdate(opened, Message.ClickedAddNode({ kind: "wait" })).model
		expect(edgesOf(wired)).toEqual(["signal->wait"])
		expect(wired.selectedId).toBe("wait")
		expect(wired.picker).toBeNull()
		// Enter in the search takes the first step listed.
		const searched = run(started, [
			Message.ClickedAddAt({ anchor: { nodeId: "signal", port: "out", before: null } }),
			Message.ChangedPickerQuery({ value: "status" }),
			Message.SubmittedPicker(),
		])
		expect(edgesOf(searched)).toEqual(["signal->status_page"])
	})

	test("the + on an edge puts the step between the edge's two ends and lays the flow out again", () => {
		const anchor = { nodeId: "confirm", port: "holds", before: "context" }
		const opened = pageUpdate(existing(), Message.ClickedAddAt({ anchor })).model
		// A step on an edge has to carry on, so End is not offered; a start never is.
		expect(opened.picker === null ? [] : pickerKinds(opened.picker)).not.toContain("end")
		expect(opened.picker === null ? [] : pickerKinds(opened.picker)).not.toContain("signal")
		const inserted = pageUpdate(opened, Message.ClickedAddNode({ kind: "gate" }))
		expect(edgesOf(inserted.model)).toContain("confirm.holds->gate")
		expect(edgesOf(inserted.model)).toContain("gate.pass->context")
		expect(edgesOf(inserted.model)).not.toContain("confirm.holds->context")
		expect(names(inserted.commands)).toContain("LayoutAlertFlowGraph")
		// The outline reads the new step where it now runs: after the wait, before the gather.
		const order = Arr.map(outlineOf(inserted.model.graph), (row) => row.nodeId)
		const at = (id: string) =>
			Option.getOrElse(
				Arr.findFirstIndex(order, (row) => row === id),
				() => -1,
			)
		expect(at("gate")).toBeGreaterThan(at("confirm"))
		expect(at("gate")).toBeLessThan(at("context"))
		scene(
			{ update: pageUpdate, view },
			given(opened),
			paned(),
			expectView(text("Runs between Wait, on holds and Gather.")).toExist(),
		)
	})

	test("the outline lists every step once, and picking one opens it", () => {
		const model = existing()
		const rows = outlineOf(model.graph)
		expect(
			Arr.sort(
				Arr.map(rows, (row) => row.nodeId),
				Order.String,
			),
		).toEqual(
			Arr.sort(
				Arr.map(model.graph.nodes, (node) => node.id),
				Order.String,
			),
		)
		scene(
			{ update: pageUpdate, view },
			given(model),
			paned(),
			click(within(role("region", { name: "Inspector" }), role("button", { name: /Wait/ }))),
			expectView(text("Wait minutes")).toExist(),
		)
	})

	test("N opens the picker from the selected step's free output, and Escape closes it", () => {
		const selected = pageUpdate(existing(), Message.ClickedNode({ nodeId: "both" })).model
		const opened = pageUpdate(selected, Message.PressedCanvasKey({ key: "n" }))
		expect(opened.model.picker?.anchor).toEqual({ nodeId: "both", port: "not_met", before: null })
		expect(names(opened.commands)).toEqual(["FocusAlertFlowStepPicker"])
		const closed = pageUpdate(opened.model, Message.PressedCanvasKey({ key: "Escape" })).model
		expect(closed.picker).toBeNull()
		expect(closed.selectedId).toBe("both")
		// The overlays only read the flow: no picker there.
		const overlaid = pageUpdate(selected, Message.ChangedOverlay({ overlay: "last_run" })).model
		expect(pageUpdate(overlaid, Message.PressedCanvasKey({ key: "n" })).model.picker).toBeNull()
	})

	test("a step added without an anchor lands unwired, and Delete removes the selected one", () => {
		const added = pageUpdate(newFlow(), Message.ClickedAddNode({ kind: "wait" })).model
		expect(Arr.map(added.graph.nodes, (node) => node.id)).toEqual(["wait"])
		expect(added.selectedId).toBe("wait")
		// A second one gets its own id; Delete removes the selected one and its edges.
		const two = pageUpdate(added, Message.ClickedAddNode({ kind: "wait" })).model
		expect(Arr.map(two.graph.nodes, (node) => node.id)).toEqual(["wait", "wait_2"])
		expect(
			Arr.map(
				pageUpdate(two, Message.PressedCanvasKey({ key: "Delete" })).model.graph.nodes,
				(n) => n.id,
			),
		).toEqual(["wait"])
	})

	test("dragging from an output to another node connects them; an edge into a signal is refused", () => {
		const model = run(newFlow(), [
			Message.ClickedAddNode({ kind: "signal" }),
			Message.ClickedAddNode({ kind: "wait" }),
		])
		const connected = pageUpdate(
			model,
			Message.GotCanvasMessage({
				message: Canvas.Message.ConnectedNodes({
					source: "signal",
					sourceHandle: "out",
					target: "wait",
					targetHandle: null,
				}),
			}),
		).model
		expect(edgesOf(connected)).toEqual(["signal->wait"])
		// From a two-output node the edge names the port it left through.
		const fromPort = pageUpdate(
			connected,
			Message.GotCanvasMessage({
				message: Canvas.Message.ConnectedNodes({
					source: "wait",
					sourceHandle: "recovered",
					target: "wait",
					targetHandle: null,
				}),
			}),
		).model
		expect(edgesOf(fromPort)).toEqual(["signal->wait"])
		scene(
			{ update: pageUpdate, view },
			given(connected),
			paned(),
			expectView(text("Pick the rule this signal follows")).toExist(),
		)
		scene(
			{ update: pageUpdate, view },
			given(
				pageUpdate(
					connected,
					Message.GotCanvasMessage({
						message: Canvas.Message.ConnectedNodes({
							source: "wait",
							sourceHandle: "holds",
							target: "signal",
							targetHandle: null,
						}),
					}),
				).model,
			),
			paned(),
			expectView(
				text("Signals and incident events start paths, so nothing connects into them"),
			).toExist(),
		)
	})

	test("a connection from a branch path keeps its port, and renaming the path moves the edge", () => {
		const model = existing()
		const route = Arr.findFirst(model.graph.nodes, (node) => node.id === "route")
		expect(route._tag).toBe("Some")
		if (route._tag === "None" || route.value.kind !== "branch") return
		const renamed = {
			...route.value,
			paths: Arr.map(route.value.paths, (path) =>
				path.id === "upstream" ? { ...path, id: "provider" } : path,
			),
		}
		const next = pageUpdate(
			model,
			Message.RenamedBranchPath({ from: "upstream", to: "provider", node: renamed }),
		).model
		expect(edgesOf(next)).toContain("route.provider->tell_payments")
		expect(edgesOf(next)).not.toContain("route.upstream->tell_payments")
	})

	test("Enter in the picker takes the step named like the query, not one whose description holds it", () => {
		const searched = run(existing(), [
			Message.ClickedAddStep(),
			Message.ChangedPickerQuery({ value: "end" }),
		])
		const picked = pageUpdate(searched, Message.SubmittedPicker()).model
		const added = Arr.findFirst(picked.graph.nodes, (node) => node.id === picked.selectedId)
		expect(Option.map(added, (node) => node.kind)).toEqual(Option.some("end"))
	})

	test("a step added after a pinned step moves off a card already sitting below it", () => {
		const signal = {
			id: "signal",
			kind: "signal" as const,
			rule_id: FLOW.rule_ids[0] ?? UNSET_RULE,
			position: { x: 0, y: 0 },
		}
		const anchor = { nodeId: "signal", port: "out", before: null }
		const addAfter = (graph: Parameters<typeof existing>[0]) => {
			const opened = pageUpdate(existing(graph), Message.ClickedAddAt({ anchor })).model
			const added = pageUpdate(opened, Message.ClickedAddNode({ kind: "notify" })).model
			return Option.getOrNull(
				Option.flatMap(
					Arr.findFirst(added.graph.nodes, (node) => node.id === added.selectedId),
					(node) => Option.fromNullishOr(node.position),
				),
			)
		}
		// Where it lands with room below the signal; then a card pinned there.
		const free = addAfter({ nodes: [signal], edges: [] })
		expect(free).not.toBeNull()
		if (free === null) return
		const blocker = { id: "blocker", kind: "wait" as const, minutes: 3, recheck: true, position: free }
		const moved = addAfter({ nodes: [signal, blocker], edges: [] })
		expect(moved).not.toBeNull()
		if (moved === null) return
		const overlaps =
			Math.abs(moved.x - free.x) < CARD_SIZE.width && Math.abs(moved.y - free.y) < CARD_SIZE.height
		expect(overlaps).toBe(false)
	})

	test("a step added with no anchor lands where no card already sits", () => {
		const before = existing()
		const step = pageUpdate(before, Message.ClickedAddNode({ kind: "gate" }))
		const added = step.model
		// Beside laid-out cards it is not pinned: the layout places it, clear of the rest.
		expect(
			Option.map(
				Arr.findFirst(added.graph.nodes, (node) => node.id === added.selectedId),
				(node) => node.position,
			),
		).toEqual(Option.some(undefined))
		expect(names(step.commands)).toContain("LayoutAlertFlowGraph")
		const placed = placedNodes(added)
		const newcomer = Arr.findFirst(placed, (node) => node.id === added.selectedId)
		const overlaps = Option.exists(newcomer, ({ id, position }) =>
			Arr.some(
				placed,
				(other) =>
					other.id !== id &&
					Math.abs(other.position.x - position.x) < CARD_SIZE.width &&
					Math.abs(other.position.y - position.y) < CARD_SIZE.height,
			),
		)
		expect(Option.isSome(newcomer)).toBe(true)
		expect(overlaps).toBe(false)
	})

	test("edits made while a save is out stay on top of the saved flow", () => {
		const saving = pageUpdate(
			run(existing(), [Message.ChangedName({ value: "Checkout, v4" })]),
			Message.ClickedSave(),
		).model
		const typedMeanwhile = pageUpdate(saving, Message.ChangedName({ value: "Checkout, v5" })).model
		const done = pageUpdate(
			typedMeanwhile,
			Message.CompletedSave({ result: Result.succeed({ ...FLOW, name: "Checkout, v4" }) }),
		).model
		expect(done.name).toBe("Checkout, v5")
		expect(done.saved?.name).toBe("Checkout, v4")
		expect(saveBlock(done)).toBeNull()
	})

	test("a layout that failed keeps the cards where they were", () => {
		const laid = existing()
		const after = pageUpdate(laid, Message.CompletedLayout({ positions: {}, fit: false })).model
		expect(after.layout).toEqual(laid.layout)
	})

	test("a step rewritten by another control drops what was typed into its boxes", () => {
		const typedGroups = pageUpdate(
			pageUpdate(existing(), Message.ClickedNode({ nodeId: "both" })).model,
			Message.TypedField({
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
		).model
		expect(typedGroups.fieldText).toEqual({ "flow-node-both-groups": "http.route," })
		const rewritten = pageUpdate(
			typedGroups,
			Message.EditedNode({
				node: { id: "both", kind: "correlate", mode: "any", within_minutes: 10, match_groups_on: [] },
			}),
		).model
		expect(rewritten.fieldText).toEqual({})
	})

	test("a last run that failed to load says so and reads again on Try again", () => {
		const failed = pageUpdate(
			existing(),
			Message.CompletedFetchLastRun({ result: Result.fail(toLoadFailure(new Error("network"))) }),
		).model
		expect(failed.failedLists).toContain("lastRun")
		const retried = pageUpdate(failed, Message.ClickedRetryList({ list: "lastRun" }))
		expect(names(retried.commands)).toEqual(["FetchAlertFlowLastRun"])
		expect(retried.model.failedLists).not.toContain("lastRun")
	})

	test("a chain list that failed to load says so and reads again on Try again", () => {
		const failed = run(existing(), [
			Message.ClickedNode({ nodeId: "page" }),
			Message.CompletedFetchChains({ result: Result.fail(toLoadFailure(new Error("network"))) }),
		])
		scene(
			{ update: pageUpdate, view },
			given(failed),
			paned(),
			expectView(text("Couldn't load escalation chains")).toExist(),
			click(role("button", { name: "Try again" })),
			Command.resolve(FetchChains, Message.CompletedFetchChains({ result: Result.succeed(CHAINS) })),
			expectView(text("Couldn't load escalation chains")).not.toExist(),
		)
	})

	test("an inspector box keeps what was typed while it reads as nothing whole yet", () => {
		const correlate = pageUpdate(existing(), Message.ClickedNode({ nodeId: "both" })).model
		scene(
			{ update: pageUpdate, view },
			given(correlate),
			paned(),
			// A trailing comma and a second entry under way stay in the box.
			type(role("textbox", { name: "Match groups on" }), "http.route,"),
			Command.resolve(
				ValidateGraph,
				Message.CompletedValidate({
					seq: correlate.validationSeq + 1,
					result: Result.succeed(VALID),
				}),
			),
			expectView(role("textbox", { name: "Match groups on" })).toHaveValue("http.route,"),
			type(role("textbox", { name: "Match groups on" }), "http.route, service.name"),
			Command.resolve(
				ValidateGraph,
				Message.CompletedValidate({
					seq: correlate.validationSeq + 2,
					result: Result.succeed(VALID),
				}),
			),
			expectView(role("textbox", { name: "Match groups on" })).toHaveValue("http.route, service.name"),
		)
		const waiting = pageUpdate(existing(), Message.ClickedNode({ nodeId: "confirm" })).model
		scene(
			{ update: pageUpdate, view },
			given(waiting),
			paned(),
			// A cleared number box stays clear while the next number is typed.
			type(role("spinbutton", { name: "Wait minutes" }), ""),
			expectView(role("spinbutton", { name: "Wait minutes" })).toHaveValue(""),
		)
		const typedGroups = pageUpdate(
			correlate,
			Message.TypedField({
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
		).model
		const groups = Arr.findFirst(typedGroups.graph.nodes, (node) => node.id === "both")
		expect(Option.map(groups, (node) => (node.kind === "correlate" ? node.match_groups_on : []))).toEqual(
			Option.some(["http.route", "service.name"]),
		)
		// Another step selected: the box reads the graph again.
		const moved = pageUpdate(typedGroups, Message.ClickedNode({ nodeId: "confirm" })).model
		expect(moved.fieldText).toEqual({})
	})

	test("editing a node in the inspector changes the graph and asks the API to validate it again", () => {
		const selected = pageUpdate(existing(), Message.ClickedNode({ nodeId: "confirm" })).model
		scene(
			{ update: pageUpdate, view },
			given(selected),
			paned(),
			expectView(text("Wait minutes")).toExist(),
			type(role("spinbutton", { name: "Wait minutes" }), "7"),
			Command.resolve(
				ValidateGraph,
				Message.CompletedValidate({ seq: selected.validationSeq + 1, result: Result.succeed(VALID) }),
			),
			expectView(text("7m and recheck")).toExist(),
		)
		const edited = pageUpdate(
			selected,
			Message.EditedNode({ node: { id: "confirm", kind: "wait", minutes: 7, recheck: true } }),
		)
		expect(names(edited.commands)).toEqual(["ValidateAlertFlowGraph"])
		// Text that is not a whole number in range shows why and leaves the node as it was.
		scene(
			{ update: pageUpdate, view },
			given(selected),
			paned(),
			type(role("spinbutton", { name: "Wait minutes" }), "0"),
			expectView(text("Enter a whole number from 1 to 1440")).toExist(),
			expectView(text("3m and recheck")).toExist(),
		)
	})

	test("validation issues show on the node they point at, and Save stays off until they are fixed", () => {
		const broken = existing(BROKEN_GRAPH)
		scene(
			{ update: pageUpdate, view },
			given(broken),
			paned(),
			expectView(
				within(role("region", { name: "Inspector" }), text("Pick at least one destination")),
			).toExist(),
			expectView(role("button", { name: "Save" })).toBeDisabled(),
		)
		// The API's answer for this very graph replaces the local checks.
		const answered = pageUpdate(
			broken,
			Message.CompletedValidate({
				seq: broken.validationSeq,
				result: Result.succeed({
					object: "alert_flow_validation",
					valid: false,
					issues: [
						{
							code: "unknown_rule",
							message: "No rule with this id in your organization",
							node_id: "latency",
						},
					],
					warnings: [],
					summary: "",
				}),
			}),
		).model
		scene(
			{ update: pageUpdate, view },
			given(answered),
			paned(),
			expectView(text("No rule with this id in your organization")).toExist(),
		)
		// An answer for an older graph is dropped.
		const stale = pageUpdate(
			broken,
			Message.CompletedValidate({
				seq: broken.validationSeq - 1,
				result: Result.succeed({
					object: "alert_flow_validation",
					valid: true,
					issues: [],
					warnings: [],
					summary: "",
				}),
			}),
		).model
		expect(stale.remote).toBeNull()
	})

	test("the last run overlay marks the steps it took and how long each held the run", () => {
		const model = run(existing(), [
			Message.CompletedFetchLastRun({ result: Result.succeed([RUN]) }),
			Message.ChangedOverlay({ overlay: "last_run" }),
		])
		scene(
			{ update: pageUpdate, view },
			given(model),
			paned(),
			expectView(text("would send · 4s")).not.toExist(),
			expectView(text("sent · 4s")).toExist(),
			expectView(text("passed · 3m")).toExist(),
			expectView(role("button", { name: "Add step" })).not.toExist(),
			expectView(role("button", { name: /^Add a step/ })).not.toExist(),
		)
	})

	test("the backtest overlay replays the graph and shows runs per step against the rules alone", () => {
		const entered = existing()
		const asked = pageUpdate(entered, Message.ChangedOverlay({ overlay: "backtest" }))
		expect(names(asked.commands)).toEqual(["BacktestAlertFlowGraph"])
		const model = run(asked.model, [
			Message.CompletedBacktest({ seq: entered.validationSeq, result: Result.succeed(BACKTEST) }),
		])
		scene(
			{ update: pageUpdate, view },
			given(model),
			paned(),
			expectView(text(/3 incidents from this flow against 50 from its rules alone/)).toExist(),
			expectView(text("41 runs")).toExist(),
			expectView(role("button", { name: "Add step" })).not.toExist(),
			expectView(role("button", { name: /^Add a step/ })).not.toExist(),
		)
		// A graph edited since the replay is not shown with its old counts.
		const stale = pageUpdate(
			model,
			Message.CompletedBacktest({ seq: model.validationSeq + 1, result: Result.succeed(BACKTEST) }),
		)
		expect(stale.model.backtestSeq).toBe(entered.validationSeq)
	})

	test("saving a new flow creates it and opens it at its own address", () => {
		const draft = run(newFlow(), [
			Message.ClickedAddNode({ kind: "signal" }),
			Message.EditedNode({
				node: {
					id: "signal",
					kind: "signal",
					rule_id: FLOW.rule_ids[0] ?? FLOW.rule_ids[1] ?? UNSET_RULE,
				},
			}),
			Message.ClickedAddNode({ kind: "end" }),
			Message.GotCanvasMessage({
				message: Canvas.Message.ConnectedNodes({
					source: "signal",
					sourceHandle: null,
					target: "end",
					targetHandle: null,
				}),
			}),
		])
		const saved = pageUpdate(draft, Message.ClickedSave())
		expect(names(saved.commands)).toEqual(["SaveAlertFlow"])
		const done = pageUpdate(saved.model, Message.CompletedSave({ result: Result.succeed(FLOW) }))
		expect(done.outMessage).toMatchObject({
			_tag: "RequestedNavigation",
			toast: { title: "Alert flow created" },
		})
		// What Save sent is the draft: its signal wired to its end.
		const sent = saved.model.pendingSave
		expect(
			sent === null
				? []
				: Arr.map(sent.graph.edges, (edge) => `${parseEdge(edge).from}->${parseEdge(edge).to}`),
		).toEqual(["signal->end"])
		expect(done.model).toMatchObject({ saved: FLOW, isSaving: false })
	})

	test("a saved flow's Save stays off until something changes, and saving a change says so", () => {
		const loaded = existing()
		expect(saveBlock(loaded)).toBe("unchanged")
		const renamed = run(loaded, [Message.ChangedName({ value: "Checkout outage, paged" })])
		expect(saveBlock(renamed)).toBeNull()
		const saved = pageUpdate(renamed, Message.ClickedSave())
		const done = pageUpdate(
			saved.model,
			Message.CompletedSave({ result: Result.succeed({ ...FLOW, name: "Checkout outage, paged" }) }),
		)
		expect(done.outMessage).toMatchObject({
			_tag: "RequestedToast",
			title: "Saved Checkout outage, paged",
		})
		expect(saveBlock(done.model)).toBe("unchanged")
	})
})
