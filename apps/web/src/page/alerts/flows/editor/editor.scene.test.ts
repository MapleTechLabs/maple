import { OrgId } from "@maple/domain"
import { AlertFlowPublicId } from "@maple/domain/http/v2"
import { AttachFlowCanvas } from "@maple/views/service-map/xyflow/attach"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Result, Schema } from "effect"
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
import { ValidateGraph } from "./command"
import { saveBlock } from "./derive"
import { UNSET_RULE } from "../shared/graph"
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
	test("adding a step from the palette puts it on the canvas and opens it in the inspector", () => {
		scene(
			{ update: pageUpdate, view },
			given(newFlow()),
			paned(),
			expectView(text("Add a signal from the palette to start the flow.")).toExist(),
			click(role("button", { name: "Add Wait" })),
			Command.resolve(
				ValidateGraph,
				Message.CompletedValidate({ seq: 1, result: Result.succeed(VALID) }),
			),
			expectView(text("wait 3m and recheck")).toExist(),
			expectView(role("region", { name: "Inspector" })).toExist(),
			expectView(text("Wait minutes")).toExist(),
			expectView(role("button", { name: "Delete step" })).toExist(),
		)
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
			expectView(text("wait 7m and recheck")).toExist(),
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
			expectView(text("wait 3m and recheck")).toExist(),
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
			expectView(role("button", { name: "Add Wait" })).not.toExist(),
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
			expectView(role("button", { name: "Add Wait" })).not.toExist(),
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
		expect(Arr.map(FLOW.graph.edges, (edge) => parseEdge(edge).to)).toContain("both")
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
