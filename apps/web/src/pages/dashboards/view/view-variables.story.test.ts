// Variables, ported from the Foldkit variables scene test: tiles waiting on or failing with a
// variable's options, and the variables manager from opening to its one write.
import { DashboardDocument } from "@maple/domain/http"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Result, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { dataStateOf } from "../model/kit/data-state"
import { VariablesManagerMessage } from "../kit/variables-manager/def"
import { VariablesManager } from "../kit/variables-manager/VariablesManager"
import { EDITOR, VIEW_NOW } from "../view-states"
import { viewFixtureProps } from "./fixtures"
import { ReadViewClock, ViewMessage } from "./messages"
import { gateOf, planContextOf, slotOf, timeRangeOf } from "./plan"
import { ViewPageNoDeps } from "./ViewPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const SERVICE = { name: "service", type: "query", source: { kind: "facet", facet: "service" } }

const boardOf = (variables: ReadonlyArray<unknown>, widgets: ReadonlyArray<unknown> = []) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "Vars",
		timeRange: { type: "relative", value: "6h" },
		widgets,
		variables,
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

/** A tile filtered by `$service`. */
const THROUGHPUT = {
	id: "throughput",
	visualization: "chart",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [
			{
				id: "q",
				name: "Throughput",
				dataSource: "traces",
				aggregation: "count",
				whereClause: 'service.name = "$service"',
				addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
				groupBy: [],
			},
		],
	},
	display: { title: "Throughput", chartId: "query-builder-area" },
	layout: { x: 0, y: 0, w: 6, h: 6 },
}

const entered = (document: DashboardDocument, search: { readonly mode?: "edit" } = { mode: "edit" }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ViewPageNoDeps, viewFixtureProps("org_story", { search }))
		s.resolve(ReadViewClock, ViewMessage.ReadClock({ nowMs: VIEW_NOW }))
		s.loaded("grants", EDITOR)
		s.keepPending("themeColors").keepPending("chartRuntime").keepPending("shares")
		s.loaded("board", { _tag: "Document", document })
		return s
	})

type Scene = Effect.Success<ReturnType<typeof entered>>

/** The throughput tile's gate as the page plans it now. */
const throughputGate = (s: Scene, document: DashboardDocument) => {
	const props = s.current.props
	const ctx = planContextOf(
		props,
		s.model,
		document,
		timeRangeOf(props, document, true),
		s.model.variableOptions,
	)
	const widget = document.widgets[0]
	assert.isDefined(widget)
	return { widget, gate: gateOf(ctx, slotOf(s.model, "throughput"), widget) }
}

describe("dashboard variables", () => {
	const board = boardOf([SERVICE], [THROUGHPUT])

	it("a failed options read makes its tiles say the variable is unavailable, not load forever", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered(board)
				s.send(ViewMessage.RevealedTile({ widgetId: "throughput" }))
				s.send(
					ViewMessage.ReadVariableOptions({
						name: "service",
						result: Result.fail({ title: null, message: "Warehouse timed out", kind: "runtime" }),
					}),
				)
				const { widget, gate } = throughputGate(s, board)
				assert.deepStrictEqual(dataStateOf({}, widget, gate), {
					_tag: "Error",
					title: "Variable $service unavailable",
					message: "Warehouse timed out",
					kind: null,
				})
			}),
		))
})

describe("dashboard variables in a previewed version", () => {
	it("a variable only the previewed version has gets its options", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered(boardOf([], []))
				s.send(ViewMessage.PickedMoreAction({ value: "history" }))
				s.loaded("versions", { rows: [], hasMore: false, listedAtMs: VIEW_NOW })
				s.send(ViewMessage.ClickedVersion({ versionId: "0192a3b4-0000-7000-8000-000000000002" }))
				s.loaded("versionSnapshot", boardOf([SERVICE], [THROUGHPUT]))
				s.send(ViewMessage.ReadVariableOptions({ name: "service", result: Result.succeed(["api"]) }))
				assert.strictEqual(s.model.variableOptions["service"]?.data._tag, "Success")
			}),
		))
})

describe("dashboard variables manager", () => {
	const props = { id: "dashboard-variables-dialog", open: true, variables: [] }

	it("a pick of Custom retypes the draft and keeps what was typed", async () => {
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(VariablesManager, props)
				s.send(VariablesManagerMessage.ChangedField({ field: "name", value: "env" }))
				s.send(VariablesManagerMessage.PickedSelect({ key: "typeSelect", value: "custom" }))
				assert.deepStrictEqual(s.model.drafts[0], { name: "env", type: "custom", options: [] })
				assert.strictEqual(s.model.fields.name.value, "env")
				s.send(VariablesManagerMessage.ChangedField({ field: "options", value: "prod, , staging" }))
				assert.deepStrictEqual(s.model.drafts[0], {
					name: "env",
					type: "custom",
					options: [{ value: "prod" }, { value: "staging" }],
				})
			}),
		)

		// moving a row carries its open form; deleting the open row closes it
		await run(
			Effect.gen(function* () {
				const s = yield* Story.make(VariablesManager, {
					...props,
					variables: [
						{ name: "a", type: "textbox" },
						{ name: "b", type: "textbox" },
					],
				})
				s.send(VariablesManagerMessage.ClickedEdit({ index: 0 }))
				s.send(VariablesManagerMessage.ClickedMove({ index: 0, delta: 1 }))
				assert.deepStrictEqual(
					Arr.map(s.model.drafts, (draft) => draft.name),
					["b", "a"],
				)
				assert.strictEqual(s.model.editingIndex, 1)
				s.send(VariablesManagerMessage.ClickedDelete({ index: 1 }))
				assert.strictEqual(s.model.editingIndex, null)
				assert.strictEqual(s.model.drafts.length, 1)
			}),
		)
	})
})
