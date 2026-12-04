// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alert flow editor in an HtmlScene (or a Story) on fixture reads, for its tests. */
import { type AlertFlowGraph, alertFlowOutputPorts } from "@maple/domain/alert-flows"
import type { V2AlertFlow } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { definedFields } from "@maple/views/parity/render"
import { AttachConnectableFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { DEFAULT_GESTURES } from "@maple/views/service-map/xyflow/attach"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { Array as Arr, Effect, type Scope } from "effect"
import { ORG } from "../../../../model/kit/alert-test-rows"
import { CHAINS, DESTINATIONS, FLOW, RULES, STATUS_PAGES } from "../../../../model/alerts/flows/test-fixtures"
import { CloseRailSheet, LeavePage, Navigate, ShowToast } from "../../../../app-requests"
import { type Answer, FLOW_URL_ID, flowEditorFixtureProps, type FlowAnswers } from "./fixtures"
import { FlowEditorPageNoDeps } from "./FlowEditorPage"
import {
	BacktestFlowGraph,
	CARD_SIZE,
	FlowEditorMessage as Msg,
	FocusStepSearch,
	RefreshFlowChains,
	RefreshFlowReads,
	RefreshFlowStatusPages,
	RunFlowLayout,
	ValidateFlowGraph,
} from "./messages"
import type { FlowEditorProps } from "./def"
import type { FlowEditorModel } from "./model"
import { openedFrom, openingModel } from "./update"
import { EMPTY_GRAPH } from "../../../../model/alerts/flows/graph"
import { hasInput } from "../../../../model/alerts/flows/kinds"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const text = (value: string) => Locator.text(value)
export const inspector = (locator: Locator.Locator) =>
	Locator.inside(HtmlLocator.role("region", { name: "Inspector" }), locator)

/** The canvas's gesture limits, as the editor's Mount gets them. */
export const LIMITS = { minZoom: 0.25, maxZoom: 1.5, gestures: DEFAULT_GESTURES }

export const VALID = {
	object: "alert_flow_validation" as const,
	valid: true,
	issues: [],
	warnings: [],
	summary: "",
}

/** A new flow, with the org's lists synced. */
export const NEW: FlowAnswers = {
	rules: RULES,
	destinations: DESTINATIONS,
	chains: { ok: CHAINS },
	statusPages: { ok: STATUS_PAGES },
	runs: { ok: [] },
}

/** Editing the mockup's flow (`graph` swaps its graph), with the org's lists synced and no run yet. */
export const editing = (graph: V2AlertFlow["graph"] = FLOW.graph): FlowAnswers => ({
	...NEW,
	flowId: FLOW_URL_ID,
	existing: { ok: { ...FLOW, graph } },
})

const okOf = <A>(answer: Answer<A>): A | undefined =>
	answer !== undefined && "ok" in answer ? answer.ok : undefined

const queriesOf = (answers: FlowAnswers) =>
	definedFields({
		existing: answers.flowId === undefined ? undefined : okOf(answers.existing),
		lastRun: answers.flowId === undefined ? undefined : okOf(answers.runs),
		rules: answers.rules === undefined ? undefined : { _tag: "Rows" as const, rows: answers.rules },
		destinations: answers.destinations,
		chains: okOf(answers.chains),
		statusPages: okOf(answers.statusPages),
		grants: answers.grants ?? Policy.allPermissions,
	})

/** The Model the answers open on: an edited flow as its read opened it. */
export const seedOf = (answers: FlowAnswers): FlowEditorModel => {
	const flow = okOf(answers.existing)
	const opening = openingModel(flowEditorFixtureProps(ORG, answers))
	return answers.flowId !== undefined && flow !== undefined ? openedFrom(opening, flow) : opening
}

/** What the Mount measures for each card: its size, its input on top and its outputs along the bottom. */
export const measuredCards = (graph: AlertFlowGraph) =>
	CanvasMessage.MeasuredNodes({
		nodes: Arr.map(graph.nodes, (node) => {
			const ports = alertFlowOutputPorts(node)
			return {
				id: node.id,
				width: CARD_SIZE.width,
				height: CARD_SIZE.height,
				handles: [
					...(hasInput(node.kind)
						? [
								{
									type: "target" as const,
									position: "top" as const,
									x: 115,
									y: -5,
									width: 10,
									height: 10,
								},
							]
						: []),
					...Arr.map(ports, (port, index) => ({
						id: port,
						type: "source" as const,
						position: "bottom" as const,
						x: ((index + 1) * CARD_SIZE.width) / (ports.length + 1) - 5,
						y: CARD_SIZE.height - 5,
						width: 10,
						height: 10,
					})),
				],
			}
		}),
	})

/** The editor on `answers` (a load state, with no canvas), its Model `model` over what they open on. */
export const givenPage = (answers: FlowAnswers, model: Partial<FlowEditorModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(FlowEditorPageNoDeps, flowEditorFixtureProps(ORG, answers))
		s.given({ ...seedOf(answers), ...model }, queriesOf(answers))
		return s
	})

/** The editor on `answers` with its canvas sized and every card measured. */
export const given = (answers: FlowAnswers, model: Partial<FlowEditorModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* givenPage(answers, model)
		s.expectMount(AttachConnectableFlowCanvas(LIMITS))
			.mounted(AttachConnectableFlowCanvas, CanvasMessage.ResizedPane({ width: 1100, height: 700 }))
			.mounted(AttachConnectableFlowCanvas, measuredCards({ ...seedOf(answers), ...model }.graph))
		return s
	})

/** The same as a Story: the Model and the requests, no DOM. */
export const story = (
	answers: FlowAnswers,
	model: Partial<FlowEditorModel> = {},
	props: Partial<FlowEditorProps> = {},
) =>
	Effect.gen(function* () {
		const s = yield* Story.make(FlowEditorPageNoDeps, {
			...flowEditorFixtureProps(ORG, answers),
			...props,
		})
		s.given({ ...seedOf(answers), ...model }, queriesOf(answers))
		return s
	})

export type S = Effect.Success<ReturnType<typeof given>>
export type StoryS = Effect.Success<ReturnType<typeof story>>

type Cursor = S | StoryS

/** The Commands the scene answers on its own, by name, with what the page would hear back. */
const answer = (s: Cursor): boolean => {
	const pending = s.pending[0]
	if (pending === undefined) return false
	const args = pending.command.args
	switch (pending.command.name) {
		case NAMES.layout:
			s.resolve(RunFlowLayout, Msg.CompletedLayout({ positions: {}, fit: false }))
			return true
		case NAMES.focus:
			s.resolve(FocusStepSearch, Component.noop)
			return true
		case NAMES.validate:
			s.resolve(ValidateFlowGraph, Msg.CompletedValidate({ seq: seqOf(args), validation: VALID }))
			return true
		default:
			return false
	}
}

const seqOf = (args: unknown): number =>
	typeof args === "object" && args !== null && "seq" in args && typeof args.seq === "number" ? args.seq : -1

/**
 * Answers the layout, focus and validation the last step asked for (a layout with no positions, a
 * valid graph), until something else is pending or nothing is.
 */
export const settle = (s: Cursor): void => {
	if (answer(s)) settle(s)
}

/** The names of the Commands now pending, oldest first. */
export const pendingNames = (s: Cursor): ReadonlyArray<string> => Arr.map(s.pending, (p) => p.command.name)

/** Each Command's name as a pending entry reports it. */
export const NAMES = {
	layout: RunFlowLayout.make({ graph: EMPTY_GRAPH, fit: false }).name,
	focus: FocusStepSearch.make({}).name,
	validate: ValidateFlowGraph.make({ seq: 0, graph: EMPTY_GRAPH }).name,
	backtest: BacktestFlowGraph.make({ seq: 0, graph: EMPTY_GRAPH }).name,
	refresh: RefreshFlowReads.make({}).name,
	refreshChains: RefreshFlowChains.make({}).name,
	refreshStatusPages: RefreshFlowStatusPages.make({}).name,
	navigate: Navigate.make({ url: "/", isReplace: false }).name,
	toast: ShowToast.make({ type: "success", title: "", description: "" }).name,
	leave: LeavePage.make({ url: "/", isReplace: false }).name,
	closeRail: CloseRailSheet.make({}).name,
} as const
