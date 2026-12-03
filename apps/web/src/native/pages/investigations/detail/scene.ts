// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigation page's test steps: entered, synced, its writes' toasts and navigations. */
import type { V2Investigation } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { AgentTarget } from "@maple/web-data/investigations/agent-handoff"
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { AttachFlowCanvas } from "@maple/views/kit/flow/FlowCanvas"
import { DEFAULT_GESTURES } from "@maple/views/service-map/xyflow/attach"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, expect, it } from "vitest"
import type { InvestigationSearch } from "../../../../route/search"
import { Navigate, ShowToast } from "../../../app-requests"
import { tabOf } from "./derive"
import { ROW_ID } from "./fixture-row"
import { investigationFixtureProps } from "./fixtures"
import { graphOf } from "./graph"
import { InvestigationPageNoDeps } from "./InvestigationPage"
import { InvestigationMessage as Msg, ReadHandoff, ReadInvestigationClock } from "./messages"
import { MountNodeLinks } from "./view-canvas"

export const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) =>
	Effect.runPromise(Effect.scoped(steps))
export const NOW = Date.UTC(2026, 9, 1, 12)

type Search = typeof InvestigationSearch.Type
export type Options = Readonly<{
	search?: Search
	aiCardGate?: "trial"
	id?: string
	/** A session holding these grants; without, every permission (self-hosted). */
	grants?: ReadonlyArray<Policy.Permission>
	pinnedNamespace?: string
	/** The agent the reader picked before (local storage). */
	agent?: AgentTarget
}>

export const ORIGIN = "https://app.maple.dev"

export const propsOf = (options: Options) => {
	const props = investigationFixtureProps({
		id: options.id ?? ROW_ID,
		search: options.search,
		aiCardGate: options.aiCardGate,
		grants: options.grants,
	})
	return { ...props, context: { ...props.context, pinnedNamespace: options.pinnedNamespace ?? null } }
}

/** The page entered at `NOW` in a DOM, its clock and stored agent read, the live row not answered yet. */
export const entered = (options: Options = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(InvestigationPageNoDeps, propsOf(options))
		s.expectExact(ReadInvestigationClock, ReadHandoff)
		s.resolve(ReadInvestigationClock, Msg.ReadClock({ nowMs: NOW }))
		s.resolve(ReadHandoff, Msg.ReadHandoff({ target: options.agent ?? null, origin: ORIGIN }))
		if (options.grants !== undefined) s.loaded("grants", options.grants)
		return s
	})

export type S = Effect.Success<ReturnType<typeof entered>>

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
export const storied = (investigation: V2Investigation, options: Options = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(InvestigationPageNoDeps, propsOf(options))
		s.resolve(ReadInvestigationClock, Msg.ReadClock({ nowMs: NOW }))
		s.resolve(ReadHandoff, Msg.ReadHandoff({ target: options.agent ?? null, origin: ORIGIN }))
		if (options.grants !== undefined) s.loaded("grants", options.grants)
		s.loaded("sync", { _tag: "Ready", investigation })
		keepLaterReads(s)
		return s
	})

export type T = Effect.Success<ReturnType<typeof storied>>

export const expectToast = (
	s: S | T,
	toast: Readonly<{ type: "success" | "error"; title: string; description: string }>,
) => {
	s.expectExact(ShowToast)
	assert.deepStrictEqual(s.pending[0]?.command.args, toast)
	s.resolve(ShowToast, Component.noop)
}

export const expectNavigation = (s: S | T, url: string, isReplace: boolean) => {
	s.expectExact(Navigate)
	assert.deepStrictEqual(s.pending[0]?.command.args, { url, isReplace })
	s.resolve(Navigate, Component.noop)
}

/** A test whose steps run as a scene: its `expect` steps throw on a failed check, so a resolved run passes. */
export const scenario = (name: string, run: () => Promise<void>) =>
	it(name, () => expect(run()).resolves.toBeUndefined())
