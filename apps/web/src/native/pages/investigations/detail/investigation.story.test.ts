// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Investigation } from "@maple/domain/http/v2"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope, Stream } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { InvestigationSearch } from "../../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import { investigationFixtureProps } from "./fixtures"
import { investigationRow, rowInvestigation, ROW_ID } from "./fixture-row"
import { InvestigationPageNoDeps } from "./InvestigationPage"
import {
	InvestigationMessage as Msg,
	ReadHandoff,
	ReadInvestigationClock,
	ResolveInvestigation,
	RestartInvestigation,
} from "./messages"
import { withLoadWatchdog } from "./queries"
import { tabOf } from "./derive"
import { graphOf } from "./graph"
import { MountNodeLinks } from "./view-canvas"
import { AttachFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { DEFAULT_GESTURES } from "@maple/views/service-map/xyflow/attach"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const NOW = Date.UTC(2026, 9, 1, 12)
const down = toLoadFailure(new Error("down"))

type Search = typeof InvestigationSearch.Type
type Options = Readonly<{ search?: Search; aiCardGate?: "trial"; id?: string }>

const propsOf = (options: Options) =>
	investigationFixtureProps({
		id: options.id ?? ROW_ID,
		search: options.search,
		aiCardGate: options.aiCardGate,
	})

/** The page entered at `NOW` in a DOM, its clock and stored agent read, the live row not answered yet. */
export const entered = (options: Options = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(InvestigationPageNoDeps, propsOf(options))
		s.expectExact(ReadInvestigationClock, ReadHandoff)
		s.resolve(ReadInvestigationClock, Msg.ReadClock({ nowMs: NOW }))
		s.resolve(ReadHandoff, Msg.ReadHandoff({ target: null, origin: "https://app.maple.dev" }))
		return s
	})

type S = Effect.Success<ReturnType<typeof entered>>

/** The reads the page has issued: a query with no args is off. */
export const reads = (s: S | T) =>
	Arr.map(
		Arr.filter(s.queryInfo, (info) => info.args !== undefined),
		(info) => info.name,
	)

const LATER_READS = [
	"logs",
	"traces",
	"escalation",
	"repo",
	"knownServices",
	"chartRuntime",
	"themeColors",
] as const

/** The reads a synced row starts, left unanswered. */
const keepLaterReads = (s: S | T) =>
	Arr.forEach(LATER_READS, (name) => {
		if (Arr.contains(reads(s), name)) s.keepPending(name)
	})

/** What the canvas mounts: d3-zoom on the renderer, and the node links' click capture. */
const CANVAS_MOUNTS = [
	AttachFlowCanvas({
		minZoom: 0.3,
		maxZoom: 1.4,
		gestures: {
			...DEFAULT_GESTURES,
			zoomOnScroll: false,
			zoomOnDoubleClick: false,
			preventScrolling: false,
		},
	}),
	MountNodeLinks({}),
]

/** Whether the Overview draws the canvas (two cards or more) for `investigation`. */
const drawsCanvas = (investigation: V2Investigation, search: Search) =>
	tabOf(search) === "overview" &&
	Arr.filter(graphOf(investigation, "UTC").nodes, (node) => node.type !== "heading").length >= 2

/** The live row answered with `investigation`; what it then reads is kept pending, its canvas mounted. */
export const synced = (investigation: V2Investigation, options: Options = {}) =>
	Effect.map(entered(options), (s) => {
		s.loaded("sync", { _tag: "Ready", investigation })
		keepLaterReads(s)
		if (drawsCanvas(investigation, options.search ?? {}))
			Arr.forEach(CANVAS_MOUNTS, (mount) => s.expectMount(mount))
		return s
	})

/** The same page without a DOM, for what its update issues. */
const storied = (investigation: V2Investigation, options: Options = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(InvestigationPageNoDeps, propsOf(options))
		s.resolve(ReadInvestigationClock, Msg.ReadClock({ nowMs: NOW }))
		s.resolve(ReadHandoff, Msg.ReadHandoff({ target: null, origin: "https://app.maple.dev" }))
		s.loaded("sync", { _tag: "Ready", investigation })
		keepLaterReads(s)
		return s
	})

type T = Effect.Success<ReturnType<typeof storied>>

const expectToast = (
	s: S | T,
	toast: Readonly<{ type: "success" | "error"; title: string; description: string }>,
) => {
	s.expectExact(ShowToast)
	assert.deepStrictEqual(s.pending[0]?.command.args, toast)
	s.resolve(ShowToast, Component.noop)
}

const expectNavigation = (s: S | T, url: string, isReplace: boolean) => {
	s.expectExact(Navigate)
	assert.deepStrictEqual(s.pending[0]?.command.args, { url, isReplace })
	s.resolve(Navigate, Component.noop)
}

const RUNNING = { status: "investigating", report_json: null, diagnosed_at: null }
const FAILED = { status: "failed", report_json: null, diagnosed_at: null }

describe("investigation detail", () => {
	it("entry reads the clock and waits on the live shape", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				assert.include(reads(s), "sync")
				s.keepPending("sync")
				s.expect(HtmlLocator.role("img", { name: "Loading the provenance graph" })).toExist()
			}),
		))

	it("a malformed id is not found without a request", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ id: "not-a-uuid" })
				assert.notInclude(reads(s), "sync")
				s.expect(Locator.text("This investigation is unavailable")).toExist()
			}),
		))

	it("a lost live connection offers a retry, which reads the shape again on a fresh collection", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.loaded("sync", { _tag: "Failed" })
				s.expect(Locator.text("Couldn't load this investigation")).toExist()
				s.click(HtmlLocator.role("button", { name: "Try again" }))
				// A fresh attempt is a new read of the shape: it shows loading again until it answers.
				assert.deepStrictEqual(
					Arr.findFirst(s.queryInfo, (info) => info.name === "sync").pipe((found) =>
						found._tag === "Some" ? found.value.args : undefined,
					),
					{ orgId: "org_parity", id: ROW_ID, attempt: 1 },
				)
				s.expect(HtmlLocator.role("img", { name: "Loading the provenance graph" })).toExist()
				s.keepPending("sync")
			}),
		))

	it("a lost shape (nothing synced within 30 s) becomes Failed, a synced one is mirrored", async () => {
		const timedOut = await Effect.runPromise(
			Stream.runCollect(withLoadWatchdog(Stream.never, "failed", "5 millis")),
		)
		expect(timedOut).toEqual(["failed"])
		const live = await Effect.runPromise(
			Stream.runCollect(withLoadWatchdog(Stream.make("ready", "changed"), "failed", "1 second")),
		)
		expect(live).toEqual(["ready", "changed"])
	})

	it("a diagnosis renders the verdict and reads the signals card's two series", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				assert.includeMembers(reads(s), ["logs", "traces"])
				s.expect(Locator.text("Suspected cause")).toExist()
				s.expect(
					HtmlLocator.role("application", { name: "Investigation provenance graph" }),
				).toExist()
				s.expect(HtmlLocator.role("button", { name: "Resolve" })).toExist()
			}),
		))

	it("the traces row follows the investigation's service over the same window's overview", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.loaded("traces", [
					{ serviceName: "checkout-api", spanCount: 457, p95LatencyMs: 12, errorRate: 0 },
					{ serviceName: "payment-svc", spanCount: 731, p95LatencyMs: 40, errorRate: 0 },
				])
				s.expect(Locator.text("457")).toExist()
				const before = s.queryInfo
				// The evidence moves to payment-svc: the same window's rows answer for it, with no new read.
				const evidence = [
					{
						traceIds: [],
						logPatterns: [],
						relatedServices: ["payment-svc"],
						note: "Pool wait dominates.",
					},
				]
				s.loaded("sync", {
					_tag: "Ready",
					investigation: rowInvestigation({
						report_json: { ...investigationRow({}).report_json, evidence },
					}),
				})
				assert.deepStrictEqual(
					Arr.filter(s.queryInfo, (info) => info.name === "traces"),
					Arr.filter(before, (info) => info.name === "traces"),
				)
				s.expect(Locator.text("731")).toExist()
				s.expect(Locator.text("457")).toBeAbsent()
				// The logs row is per service, so it reads payment-svc's.
				s.keepPending("logs")
			}),
		))

	it("the Evidence tab reads no signals and lists the findings", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(), { search: { tab: "evidence" } })
				assert.notInclude(reads(s), "logs")
				assert.notInclude(reads(s), "traces")
				s.expect(Locator.text("Pool wait dominates.")).toExist()
			}),
		))

	it("Resolve writes once and toasts; a refusal says so and frees the buttons", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.send(Msg.ClickedPrimary()).expectExact(ResolveInvestigation)
				assert.deepStrictEqual(s.pending[0]?.command.args, { id: ROW_ID })
				// A second click while the write runs starts nothing.
				s.keepPending(ResolveInvestigation)
					.send(Msg.ClickedPrimary())
					.expectExact(ResolveInvestigation)
				s.resolve(ResolveInvestigation, Msg.SucceededResolve())
				assert.isNull(s.model.busy)
				expectToast(s, { type: "success", title: "Investigation resolved", description: "" })
				s.send(Msg.ClickedPrimary()).resolve(
					ResolveInvestigation,
					Msg.FailedResolve({ failure: down }),
				)
				assert.isNull(s.model.busy)
				expectToast(s, {
					type: "error",
					title: "Couldn't resolve investigation",
					description: down.message,
				})
			}),
		))

	it("a run still in flight offers no resolve, which the server would refuse", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(RUNNING))
				s.expect(HtmlLocator.role("button", { name: "Resolve" })).toBeDisabled()
			}),
		))

	it("a failed run's primary action restarts it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation(FAILED))
				s.click(HtmlLocator.role("button", { name: "Run again" })).expectExact(RestartInvestigation)
				s.resolve(RestartInvestigation, Msg.SucceededRestart())
				expectToast(s, { type: "success", title: "Investigation restarted", description: "" })
			}),
		))

	it("on the no-card trial, Run again and Reopen ask for a card, while Resolve stays", () =>
		story(
			Effect.gen(function* () {
				const restartable = [rowInvestigation(FAILED), rowInvestigation({ status: "resolved" })]
				yield* Effect.forEach(restartable, (investigation) =>
					Effect.map(synced(investigation, { aiCardGate: "trial" }), (s) => {
						s.expect(HtmlLocator.role("button", { name: "Run again" })).toBeAbsent()
						s.expect(HtmlLocator.role("button", { name: "Reopen" })).toBeAbsent()
						s.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toExist()
					}),
				)
				// Resolving runs no AI, so a diagnosed run keeps its button.
				const diagnosed = yield* synced(rowInvestigation(), { aiCardGate: "trial" })
				diagnosed.expect(HtmlLocator.role("button", { name: "Resolve" })).toExist()
				diagnosed.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toBeAbsent()
			}),
		))

	it("a proposed action opens its panel through the URL, and a stale index opens nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* storied(rowInvestigation())
				s.send(Msg.ClickedAction({ index: 0 }))
				expectNavigation(s, `/investigations/${ROW_ID}?action=0`, true)
				const opened = yield* synced(rowInvestigation(), { search: { action: 0 } })
				opened
					.expect(HtmlLocator.role("dialog", { name: "Roll payment-svc back to 3.4.1" }))
					.toExist()
				const stale = yield* synced(rowInvestigation(), { search: { action: 3 } })
				stale.expect(HtmlLocator.role("dialog")).toBeAbsent()
			}),
		))

	it("the action panel opens only on Overview, and closing it drops `?action=`", () =>
		story(
			Effect.gen(function* () {
				const offTab = yield* synced(rowInvestigation(), { search: { tab: "evidence", action: 0 } })
				offTab.expect(HtmlLocator.role("dialog")).toBeAbsent()
				const early = yield* entered({ search: { action: 0 } })
				early.expect(HtmlLocator.role("dialog")).toBeAbsent()
				early.keepPending("sync")
				const opened = yield* synced(rowInvestigation(), { search: { action: 0 } })
				opened.expect(HtmlLocator.role("dialog")).toExist()
				const closing = yield* storied(rowInvestigation(), { search: { action: 0 } })
				closing.send(Msg.ClosedActionSheet())
				expectNavigation(closing, `/investigations/${ROW_ID}`, true)
			}),
		))

	it("the follow-up composer hands the question to the Chat tab", () =>
		story(
			Effect.gen(function* () {
				const s = yield* synced(rowInvestigation())
				s.click(HtmlLocator.role("button", { name: /Ask a follow-up/ }))
				expectNavigation(s, `/investigations/${ROW_ID}?tab=chat`, false)
			}),
		))
})
