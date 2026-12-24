// The alert flow canvas editor as a viewer drives it (HtmlScene), as the Foldkit editor's scene tests held it.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"

import { AttachConnectableFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { FLOW_NOT_FOUND_CODE } from "../../model/flows/data"

import { BACKTEST, BROKEN_GRAPH, CHAINS, FLOW, RUN } from "../../model/flows/test-fixtures"

import { BacktestFlowGraph, FlowEditorMessage as Msg, RefreshFlowChains } from "./messages"
import {
	button,
	editing,
	given,
	givenPage,
	inspector,
	NAMES,
	NEW,
	pendingNames,
	run,
	settle,
	text,
} from "./scene"

const card = (id: string) => Locator.attr("data-id", id)
const field = (name: string) => HtmlLocator.label(name)

describe("alert flow canvas editor", () => {
	it("the + on an edge says the step goes between the edge's two ends", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(button("Add a step between Wait and Gather"))
					settle(s)
					s.expect(text("Runs between Wait, on holds and Gather.")).toExist()
					// Enter in the search takes the first step it lists.
					s.keydown(HtmlLocator.label("Search steps"), "Enter")
					settle(s)
					s.expect(text("Runs between Wait, on holds and Gather.")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// N on the canvas opens the picker after the selected step, and Escape closes it
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(card("both"))
					s.keydown(HtmlLocator.label("Flow canvas"), "n")
					settle(s)
					s.expect(text("Runs after Correlate, on not met.")).toExist()
					s.keydown(HtmlLocator.label("Flow canvas"), "Escape")
					s.expect(text("Runs after Correlate, on not met.")).toBeAbsent()
					s.expect(text("Within minutes")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a connection the graph refuses says why
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(NEW)
					s.click(button("Add a signal"))
					s.click(button("Add a step after When"))
					settle(s)
					s.click(button(/^Wait/u))
					s.expect(text("Pick the rule this signal follows")).toExist()
					s.mounted(
						AttachConnectableFlowCanvas,
						CanvasMessage.ConnectedNodes({
							source: "wait",
							sourceHandle: "holds",
							target: "signal",
							targetHandle: null,
						}),
					)
					s.expect(
						text("Signals and incident events start paths, so nothing connects into them"),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// editing a node in the inspector changes the graph and asks the API to validate it again
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(card("confirm"))
					s.type(field("Wait minutes"), "7")
					expect(pendingNames(s)).toEqual([NAMES.validate])
					settle(s)
					s.expect(text("7m and recheck")).toExist()
					// Text that is not a whole number in range shows why and leaves the node as it was.
					s.type(field("Wait minutes"), "0")
					s.expect(text("Enter a whole number from 1 to 1440")).toExist()
					s.expect(text("7m and recheck")).toExist()
					// Save would store 7, not the 0 on screen, so it waits; another step's inspector drops the 0.
					s.expect(button(/^Save/u)).toHaveAttribute("title", "Fix the problems first")
					s.click(card("both"))
					s.expect(Locator.attr("title", "Fix the problems first")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// validation issues show on the step they point at, and Save stays off until they are fixed
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing(BROKEN_GRAPH))
					s.expect(inspector(text("Pick at least one destination"))).toExist()
					s.expect(button("Save")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
		// The API's answer for this very graph replaces the local checks.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing(BROKEN_GRAPH), {
						remote: {
							seq: 0,
							result: {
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
							},
						},
					})
					s.expect(inspector(text("No rule with this id in your organization"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the last run overlay marks the steps it took and how long each held the run", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...editing(), runs: { ok: [RUN] } }, { overlay: "last_run" })
					s.expect(text("would send · 4s")).toBeAbsent()
					s.expect(text("sent · 4s")).toExist()
					s.expect(text("passed · 3m")).toExist()
					s.expect(button("Add step")).toBeAbsent()
					s.expect(button(/^Add a step/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// the backtest overlay replays the graph and shows runs per step against the rules alone
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(button("Backtest 7d"))
					s.expect(text("Replaying the last 7 days of checks…")).toExist()
					s.resolve(BacktestFlowGraph, Msg.CompletedBacktest({ seq: 0, backtest: BACKTEST }))
					s.expect(text("3 incidents from this flow against 50 from its rules alone")).toExist()
					s.expect(text("41 runs")).toExist()
					s.expect(button("Add step")).toBeAbsent()
					s.expect(button(/^Add a step/u)).toBeAbsent()
					// An edit made here is replayed too, and a replay that fails can be asked for again.
					s.click(card("confirm"))
					s.type(field("Wait minutes"), "7")
					s.expect(text("Replaying the last 7 days of checks…")).toExist()
					s.resolve(BacktestFlowGraph, Msg.CompletedBacktest({ seq: 1, backtest: null }))
					s.expect(text("The backtest could not run.")).toExist()
					s.click(button("Try again"))
					s.resolve(BacktestFlowGraph, Msg.CompletedBacktest({ seq: 1, backtest: BACKTEST }))
					s.expect(text("41 runs")).toExist()
					settle(s)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("destinations still loading never read as deleted", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...editing(), destinations: undefined })
					s.keepPending("destinations").click(card("tell_payments"))
					s.expect(text("A deleted destination")).toBeAbsent()
					s.expect(button("Remove Loading…")).toExist()
					// A sync that gave up says so instead of loading for good.
					s.loaded("destinations", { _tag: "Unavailable" })
					s.expect(button("Remove Unknown destination")).toExist()
					s.expect(text("Couldn't load destinations")).toExist()
					s.expect(text("Save first, then reload the page.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain list that failed to load says so and reads again on Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(card("page"))
					s.loadFailed("chains", toLoadFailure(new globalThis.Error("network")))
					s.expect(text("Couldn't load escalation chains")).toExist()
					s.click(button("Try again"))
					s.resolve(RefreshFlowChains, Component.noop)
					s.loaded("chains", CHAINS)
					s.expect(text("Couldn't load escalation chains")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a viewer who may not change flows reads the flow, and cannot start one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...editing(), grants: ["telemetry:read"] })
					s.expect(text("Your role can't change this")).toExist()
					s.expect(button("Save")).toBeAbsent()
					s.expect(button("Add step")).toBeAbsent()
					s.expect(button(/^Add a step/u)).toBeAbsent()
					s.click(card("confirm"))
					s.expect(field("Wait minutes")).toBeDisabled()
					s.expect(button("Delete step")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ ...NEW, grants: ["telemetry:read"] })
					s.expect(text("Your role can't change this")).toExist()
					s.expect(text("Start with what should set this flow off")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a flow that is gone, or an id that is no flow's, says so; a failed read offers Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ ...editing(), existing: undefined })
					s.expect(button("Create flow")).toBeAbsent()
					s.loadFailed("existing", {
						...toLoadFailure(new globalThis.Error("gone")),
						code: FLOW_NOT_FOUND_CODE,
					})
					s.expect(text("This alert flow is unavailable")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ ...NEW, runs: undefined, flowId: "not-a-flow" })
					s.expect(text("This alert flow is unavailable")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ ...editing(), existing: undefined })
					s.loadFailed("existing", toLoadFailure(new globalThis.Error("network")))
					s.expect(text("Couldn't load this flow")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("only someone who may change a saved flow is offered Delete", async () => {
		const offered = (answers: Parameters<typeof given>[0], isOffered: boolean) =>
			run(
				Effect.gen(function* () {
					const s = yield* given(answers)
					if (!isOffered) s.expect(button("Delete flow")).toBeAbsent()
					else {
						s.click(button("Delete flow"))
						s.expect(text(`Delete ${FLOW.name}?`)).toExist()
					}
				}),
			)
		await expect(offered(editing(), true)).resolves.toBeUndefined()
		await expect(offered(NEW, false)).resolves.toBeUndefined()
		await expect(offered({ ...editing(), grants: ["telemetry:read"] }, false)).resolves.toBeUndefined()
	})
})
