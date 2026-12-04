// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The alert flow canvas editor as a viewer drives it (HtmlScene), as the Foldkit editor's scene tests held it.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { AttachConnectableFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Message as CanvasMessage } from "@maple/views/service-map/xyflow/canvas"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { FLOW_NOT_FOUND_CODE } from "../../../../model/alerts/flows/data"
import { SHADOW_MODE } from "../../../../model/alerts/flows/kinds"
import { BACKTEST, BROKEN_GRAPH, CHAINS, FLOW, RUN } from "../../../../model/alerts/flows/test-fixtures"
import { LeavePage } from "../../../../app-requests"
import { RIGHT_SHEET_ID } from "../../../../root/shell/state"
import { BacktestFlowGraph, FlowEditorMessage as Msg, RefreshFlowChains, RefreshFlowReads } from "./messages"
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
	it("a new flow starts from a signal or a template, with the first step open in the inspector", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(NEW)
					s.expect(text("Start with what should set this flow off")).toExist()
					s.expect(button("Add step")).toBeAbsent()
					s.expect(button(/^Correlated outage/u)).toExist()
					s.click(button("Add a signal"))
					s.expect(text("Start with what should set this flow off")).toBeAbsent()
					s.expect(inspector(text("Signal"))).toExist()
					s.expect(button("Delete step")).toExist()
					// A signal with no rule yet: there is nothing to save.
					s.expect(button("Create flow")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the + under a free output opens the step picker, and the step picked is wired from that output", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(NEW)
					s.click(button("Add a signal"))
					s.click(button("Add a step after When"))
					expect(pendingNames(s)).toEqual([NAMES.focus])
					settle(s)
					s.expect(text("Runs after Signal.")).toExist()
					// Nothing connects into a signal, so the picker does not offer one here.
					s.expect(button(/^Signal/u)).toBeAbsent()
					s.expect(button(/^Notify/u)).toExist()
					s.type(HtmlLocator.label("Search steps"), "recheck")
					s.expect(button(/^Notify/u)).toBeAbsent()
					s.click(button(/^Wait/u))
					s.expect(text("3m and recheck")).toExist()
					s.expect(text("Wait minutes")).toExist()
					s.expect(text("Runs after Signal.")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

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
	})

	it("the outline lists the steps, and picking one opens it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(inspector(button(/Wait/u)))
					s.expect(text("Wait minutes")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("N on the canvas opens the picker after the selected step, and Escape closes it", async () => {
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
	})

	it("a connection the graph refuses says why", async () => {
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
	})

	it("an inspector box keeps what was typed while it reads as nothing whole yet", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(card("both"))
					// A trailing comma and a second entry under way stay in the box.
					s.type(field("Match groups on"), "http.route,")
					settle(s)
					s.expect(field("Match groups on")).toHaveValue("http.route,")
					s.type(field("Match groups on"), "http.route, service.name")
					settle(s)
					s.expect(field("Match groups on")).toHaveValue("http.route, service.name")
					// A cleared number box stays clear while the next number is typed.
					s.click(card("confirm"))
					s.type(field("Wait minutes"), "")
					s.expect(field("Wait minutes")).toHaveValue("")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("editing a node in the inspector changes the graph and asks the API to validate it again", async () => {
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
				}),
			),
		).resolves.toBeUndefined()
	})

	it("validation issues show on the step they point at, and Save stays off until they are fixed", async () => {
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
	})

	it("the backtest overlay replays the graph and shows runs per step against the rules alone", async () => {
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

	it("a last run that failed to load says so and reads again on Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing(), { overlay: "last_run" })
					s.loadFailed("lastRun", toLoadFailure(new globalThis.Error("network")))
					s.expect(text("Couldn't load the last run.")).toExist()
					s.click(button("Try again"))
					s.resolve(RefreshFlowReads, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("renaming the flow edits its title in place", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.click(button("Rename"))
					s.type(field("Flow name"), "Checkout, paged")
					s.keydown(field("Flow name"), "Enter")
					s.expect(HtmlLocator.role("heading", { name: /Checkout, paged/u })).toExist()
					s.expect(button("Save")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("below lg the inspector is a sheet that a selection opens and its close shuts", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(editing())
					s.props((props) => ({ ...props, media: { ...props.media, isBelowLg: true } }))
					s.expect(field("Wait minutes")).toBeAbsent()
					s.click(card("confirm"))
					s.expect(field("Wait minutes")).toExist()
					s.childEmit(Dialog, RIGHT_SHEET_ID, DialogEvents.RequestedClose())
					s.expect(field("Wait minutes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("while a new flow is being created its draft reads as locked and Save shows it is working", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(NEW, {
						name: "Checkout outage",
						graph: FLOW.graph,
						isSaving: true,
						pendingSave: {
							name: "Checkout outage",
							mode: SHADOW_MODE,
							enabled: true,
							graph: FLOW.graph,
						},
					})
					s.expect(button("Create flow")).toHaveAttribute("aria-busy", "true")
					s.expect(button("Add step")).toBeAbsent()
					s.expect(button(/^Add a step/u)).toBeAbsent()
					s.expect(button("Rename")).toBeAbsent()
					s.expect(HtmlLocator.role("switch", { name: "Enabled" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(button("Live")).toBeDisabled()
					s.click(card("confirm"))
					s.expect(field("Wait minutes")).toBeDisabled()
					s.expect(button("Delete step")).toBeAbsent()
					s.expect(text("Your role can't change this")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("leaving with unsaved changes asks first; Discard leaves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(NEW, { isLeaveOpen: true, pendingLeaveUrl: "/alerts" })
					s.expect(
						text("This flow has changes you have not saved. Leave without saving them?"),
					).toExist()
					s.click(button("Discard changes"))
					s.expectExact(LeavePage)
					expect(s.pending[0]?.command.args).toEqual({ url: "/alerts", isReplace: false })
					s.resolve(LeavePage, Component.noop)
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
})
