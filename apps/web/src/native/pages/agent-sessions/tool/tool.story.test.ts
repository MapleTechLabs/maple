// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Tool page's reads, links and error modal, as the Foldkit `tool.scene` and `error-modal.scene`
// tests checked them.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { DetailArgs, SamplesArgs } from "../../../queries/agent-tool"
import { agentFixtureContext } from "../fixtures"
import { RefreshAgentSessions } from "../Parts"
import { type Search, ToolMessage } from "./messages"
import {
	CompleteToolReloadSpin,
	CopyToolErrorLink,
	modalKeyOf,
	ScrollToolErrorSample,
	ToolPageNoDeps,
} from "./ToolPage"
import { AppRoute, hrefOf } from "../../../../route"
import { errorDetailOf, TOOL_NOW, TOOL_WINDOW, toolErrorsOf } from "./states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const TOOL = "submit_candidate"
const props = (search: Search) => ({ toolName: TOOL, search, ...agentFixtureContext("org_story") })
const WINDOW = { window: TOOL_WINDOW, nowMs: TOOL_NOW }
const ERRORS = toolErrorsOf(TOOL)
const [FIRST, SECOND] = Arr.map(ERRORS, (row) => row.fingerprint)

type Steps = Story.Steps<typeof ToolPageNoDeps>

const argsOf = (s: Steps, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

/** The pending navigation's URL, resolved. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: null
}

/** The page's own URL for `search`, as the route spells it. */
const urlOf = (search: Search) =>
	decodeURIComponent(hrefOf(AppRoute.AgentSessionTool({ toolName: TOOL, search })))

const READS = ["series", "totals", "sessions", "facets", "chartRuntime", "themeColors"] as const

/** A story with its window resolved, the Errors read answered, and every other page read left out. */
const opened = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(ToolPageNoDeps, props(search))
		s.loaded("window", WINDOW)
		Arr.forEach(READS, (name) => s.keepPending(name))
		s.loaded("errors", { data: ERRORS })
		return s
	})

const samplesArgs = (s: Steps) => {
	const args = argsOf(s, "samples")
	return Arr.isArray(args) ? Arr.map(args, (entry) => Schema.decodeUnknownSync(SamplesArgs)(entry)) : []
}

describe("agent tool reads", () => {
	it("the window's reads go out with the tool pinned from the route", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ q: "ignored", model: "claude-sonnet-5" })
					const totals = argsOf(s, "totals")
					assert.include(JSON.stringify(totals), `"tool":"${TOOL}"`)
					assert.notInclude(JSON.stringify(totals), "ignored")
					assert.isUndefined(argsOf(s, "detail"))
				}),
			),
		).resolves.toBeUndefined())

	it("an error row opens its group through the URL, dropping the last group's narrowing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ session: "s1", variant: "v1" })
					s.send(ToolMessage.ClickedErrorRow({ fingerprint: "42" }))
					assert.strictEqual(navigated(s), urlOf({ error: "42" }))
				}),
			),
		).resolves.toBeUndefined())

	it("the errors table sorts locally and folds its long tail", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({})
					s.send(ToolMessage.ClickedErrorsSort({ key: "sessions" }))
					assert.deepStrictEqual(s.model.errorsSort, { key: "sessions", dir: "desc" })
					s.send(ToolMessage.ToggledErrorsExpanded())
					assert.isTrue(s.model.isErrorsExpanded)
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads the window and the open group's facts, and spins until its own version", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({})
					s.send(ToolMessage.ClickedReload())
					s.resolve(RefreshAgentSessions, Component.noop)
					assert.propertyVal(argsOf(s, "window"), "refreshVersion", 1)
					s.keepPending("window")
					s.resolve(CompleteToolReloadSpin, ToolMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

/** One sample: a failed call at `timestamp`. */
const sample = (spanId: string, timestamp: number) => ({
	timestamp,
	traceId: `trace-${spanId}`,
	spanId,
	sessionId: "s1",
	vendorId: "",
	agentName: "agent",
	model: "claude-sonnet-5",
	service: "maple-agent",
	errorType: "ToolError",
	message: "1 failed: expected 2 attempts, received 1",
	durationNs: 1_000_000,
	statusCode: "Error",
	arguments: "{}",
	argumentsBytes: 2,
	result: "",
	resultBytes: 0,
})

describe("agent tool error modal", () => {
	it("opens on the row the URL names, reading its facts and first page of samples once", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ error: FIRST })
					assert.strictEqual(
						Schema.decodeUnknownSync(DetailArgs)(argsOf(s, "detail")).fingerprint,
						FIRST,
					)
					const pages = samplesArgs(s)
					assert.lengthOf(pages, 1)
					assert.isUndefined(pages[0]?.before)
					s.keepPending("detail")
					s.keepPending("samples")
					s.send(ToolMessage.ClickedCopyLink())
					s.resolve(CopyToolErrorLink, ToolMessage.CompletedCopyLink({ isCopied: true }))
					assert.strictEqual(s.model.linkCopy, "copied")
				}),
			),
		).resolves.toBeUndefined())

	it("a stale ?error= the window no longer holds opens nothing and reads nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ error: "gone" })
					assert.isUndefined(argsOf(s, "detail"))
					assert.lengthOf(samplesArgs(s), 0)
				}),
			),
		).resolves.toBeUndefined())

	it("the next page is read past the last sample, and the open sample moves with j", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ error: FIRST })
					const first = samplesArgs(s)[0]
					if (first === undefined) return assert.fail("the first samples page was not read")
					s.loaded(
						"detail",
						errorDetailOf(TOOL, FIRST ?? "") ?? { sessions: [], variants: [], breakdown: [] },
					)
					s.loaded("samples", first, {
						occurrences: [sample("a", TOOL_NOW - 2000), sample("b", TOOL_NOW - 4000)],
						nextCursor: { timestamp: "2026-11-20 10:00:00", spanId: "b" },
					})
					s.send(ToolMessage.PressedModalKey({ key: "OlderSample" }))
					assert.strictEqual(s.model.selected, 1)
					s.resolve(ScrollToolErrorSample, Component.noop)
					s.send(ToolMessage.PressedModalKey({ key: "OlderSample" }))
					assert.lengthOf(samplesArgs(s), 2)
					assert.strictEqual(samplesArgs(s)[1]?.before?.spanId, "b")
					s.keepPending("samples")
				}),
			),
		).resolves.toBeUndefined())

	it("↓ opens the next group, dropping the narrowing; Close drops the group from the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened({ error: FIRST, session: "s1" })
					s.keepPending("detail")
					s.keepPending("samples")
					s.send(ToolMessage.PressedModalKey({ key: "StepDown" }))
					assert.strictEqual(navigated(s), urlOf({ error: SECOND }))
					s.send(ToolMessage.ClickedClose())
					assert.strictEqual(navigated(s), `/agent-sessions/tools/${TOOL}`)
				}),
			),
		).resolves.toBeUndefined())

	it("↑/↓ claim the key only when they step: past either end the scroll area keeps it", () => {
		assert.isUndefined(modalKeyOf("ArrowUp", 0, 2))
		assert.strictEqual(modalKeyOf("ArrowDown", 0, 2), "StepDown")
		assert.strictEqual(modalKeyOf("ArrowUp", 1, 2), "StepUp")
		assert.isUndefined(modalKeyOf("ArrowDown", 1, 2))
		assert.strictEqual(modalKeyOf("j", 0, 2), "OlderSample")
		assert.isUndefined(modalKeyOf("x", 0, 2))
	})
})
