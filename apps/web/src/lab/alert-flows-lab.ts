import { OrgId } from "@maple/domain"
import { AlertFlowPublicId, AlertFlowRunPublicId } from "@maple/domain/http/v2"
import { Array as Arr, Effect, Option, Result, Schema } from "effect"
import { Command, type Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "foldkit/message"
import type { PageContext } from "../page/contract"
import { ORG } from "../page/kit/alert-test-rows"
import { FocusPicker, RunLayout } from "../page/alerts/flows/editor/command"
import * as EditorModel from "../page/alerts/flows/editor/model"
import { init as editorInit, update as editorUpdate } from "../page/alerts/flows/editor/update"
import { flowTitle, view as editorView } from "../page/alerts/flows/editor/view"
import * as ListModel from "../page/alerts/flows/list/model"
import { init as listInit, update as listUpdate } from "../page/alerts/flows/list/update"
import { view as listView } from "../page/alerts/flows/list/view"
import * as RunModel from "../page/alerts/flows/run/model"
import { init as runInit, update as runUpdate } from "../page/alerts/flows/run/update"
import { view as runView } from "../page/alerts/flows/run/view"
import {
	BROKEN_GRAPH,
	CHAINS,
	DESTINATIONS,
	BACKTEST,
	FLOW,
	FLOW_ID,
	FLOWS,
	RULES,
	RUN,
	STATUS_PAGES,
} from "../page/alerts/flows/shared/test-fixtures"
import type { Resources } from "../platform/resources"

// `/lab/alert-flows`: the alert flow pages over fixtures, no backend. `?state=` picks one:
// the list empty or populated, the editor, a new flow, a node selected, the step picker, a broken
// graph, the last run, the backtest, a run.

export const LabState = Schema.Literals([
	"list",
	"empty",
	"editor",
	"new",
	"selected",
	"picker",
	"invalid",
	"last-run",
	"backtest",
	"run",
])
export type LabState = typeof LabState.Type

export const Flags = Schema.Struct({ state: LabState })
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.sync(() => ({
	state: Option.getOrElse(
		Schema.decodeUnknownOption(LabState)(new URLSearchParams(window.location.search).get("state")),
		(): LabState => "editor",
	),
}))

export const Model = Schema.Struct({
	state: LabState,
	list: ListModel.Model,
	editor: EditorModel.Model,
	run: RunModel.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotListMessage: { message: ListModel.Message },
	GotEditorMessage: { message: EditorModel.Message },
	GotRunMessage: { message: RunModel.Message },
})
export type Message = typeof Message.Type

type Return = Update.Return<Model, Message, Resources>

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasAlertFlows: true,
}

/** The editor's ELK layout and its picker focus run here; every read and write goes nowhere. */
const editorKept = (
	commands: ReadonlyArray<Command.Command<EditorModel.Message, never, Resources>> | undefined,
) =>
	Arr.filter(
		commands ?? [],
		(command) => command.name === RunLayout.name || command.name === FocusPicker.name,
	)

const E = EditorModel.Message

const editorFor = (state: LabState) => {
	const entered = editorInit(
		state === "new"
			? { _tag: "AlertFlowNew", search: {} }
			: { _tag: "AlertFlow", flowId: Schema.encodeSync(AlertFlowPublicId)(FLOW_ID) },
		CONTEXT,
	).model
	const graph = state === "invalid" ? BROKEN_GRAPH : FLOW.graph
	const extra: ReadonlyArray<EditorModel.Message> =
		state === "selected"
			? [E.ClickedNode({ nodeId: "investigate" })]
			: state === "picker"
				? [E.ClickedAddAt({ anchor: { nodeId: "confirm", port: "holds", before: "context" } })]
				: state === "last-run"
					? [E.ChangedOverlay({ overlay: "last_run" }), E.ClickedNode({ nodeId: "confirm" })]
					: state === "backtest"
						? [
								E.ChangedOverlay({ overlay: "backtest" }),
								E.CompletedBacktest({
									seq: entered.validationSeq,
									result: Result.succeed(BACKTEST),
								}),
							]
						: []
	return Arr.reduce(
		[
			E.UpdatedRules({ orgId: ORG, rows: RULES }),
			E.UpdatedDestinations({ orgId: ORG, rows: DESTINATIONS }),
			E.CompletedFetchChains({ result: Result.succeed(CHAINS) }),
			E.CompletedFetchStatusPages({ result: Result.succeed(STATUS_PAGES) }),
			...(state === "new"
				? []
				: [
						E.CompletedFetchFlow({ result: Result.succeed({ ...FLOW, graph }) }),
						E.CompletedFetchLastRun({ result: Result.succeed([RUN]) }),
					]),
			...extra,
		],
		{ model: entered, commands: editorKept([]) },
		(current, message) => {
			const next = editorUpdate(current.model, message, CONTEXT)
			return { model: next.model, commands: [...current.commands, ...editorKept(next.commands)] }
		},
	)
}

const listFor = (state: LabState): ListModel.Model => {
	const entered = listInit(undefined, CONTEXT).model
	const flows = state === "empty" ? [] : FLOWS
	const loaded = listUpdate(
		entered,
		ListModel.Message.CompletedFetchFlows({ result: Result.succeed(flows) }),
		CONTEXT,
	).model
	return listUpdate(
		loaded,
		ListModel.Message.CompletedFetchLastRuns({ runs: { [FLOW.id]: RUN, [FLOWS[1]?.id ?? ""]: null } }),
		CONTEXT,
	).model
}

const runFor = (): RunModel.Model => {
	const entered = runInit(
		{ _tag: "AlertFlowRun", runId: Schema.encodeSync(AlertFlowRunPublicId)(RUN.id) },
		CONTEXT,
	).model
	const fetched = runUpdate(
		entered,
		RunModel.Message.CompletedFetchRun({ result: Result.succeed(RUN) }),
		CONTEXT,
	).model
	return runUpdate(fetched, RunModel.Message.CompletedFetchFlow({ result: Result.succeed(FLOW) }), CONTEXT)
		.model
}

export const init = (flags: Flags): Return => {
	const editor = editorFor(flags.state)
	return {
		model: { state: flags.state, list: listFor(flags.state), editor: editor.model, run: runFor() },
		commands: Command.mapMessages(editor.commands, (message) => Message.GotEditorMessage({ message })),
	}
}

export const update = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotListMessage: ({ message: child }) => ({
			model: { ...model, list: listUpdate(model.list, child, CONTEXT).model },
		}),
		GotEditorMessage: ({ message: child }) => {
			const next = editorUpdate(model.editor, child, CONTEXT)
			return {
				model: { ...model, editor: next.model },
				commands: Command.mapMessages(editorKept(next.commands), (inner) =>
					Message.GotEditorMessage({ message: inner }),
				),
			}
		},
		GotRunMessage: ({ message: child }) => ({
			model: { ...model, run: runUpdate(model.run, child, CONTEXT).model },
		}),
	})

const isList = (state: LabState) => state === "list" || state === "empty"

export const currentPath = (model: Model): string =>
	isList(model.state)
		? "/alerts/flows"
		: model.state === "run"
			? "/alerts/flows/runs"
			: "/alerts/flows/edit"

export const breadcrumbs = (model: Model) => [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Flows", href: "/lab/alert-flows?state=list" },
	...(isList(model.state) ? [] : [{ label: model.state === "run" ? "Run" : flowTitle(model.editor) }]),
]

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	isList(model.state)
		? h.submodel({
				slotId: "lab-alert-flows-list",
				model: model.list,
				view: listView,
				viewInputs: { context: CONTEXT },
				toParentMessage: (message: ListModel.Message) => Message.GotListMessage({ message }),
			})
		: model.state === "run"
			? h.submodel({
					slotId: "lab-alert-flows-run",
					model: model.run,
					view: runView,
					viewInputs: { context: CONTEXT },
					toParentMessage: (message: RunModel.Message) => Message.GotRunMessage({ message }),
				})
			: h.submodel({
					slotId: "lab-alert-flows-editor",
					model: model.editor,
					view: editorView,
					viewInputs: { context: CONTEXT },
					toParentMessage: (message: EditorModel.Message) => Message.GotEditorMessage({ message }),
				})
