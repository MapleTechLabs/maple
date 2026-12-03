// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import type { McpServersSearch } from "../../../route/search"
import { Navigate } from "../../app-requests"
import { ServersArgs } from "../../queries/mcp"
import { MCP_NOW, MCP_WINDOW, SERVERS } from "./fixture-data"
import { mcpFixtureContext } from "./fixtures"
import { CompleteMcpServersReloadSpin, McpServersMessage, McpServersPageNoDeps } from "./McpServersPage"
import { OpenMcpConventions, RefreshMcp } from "./messages"

type Search = typeof McpServersSearch.Type
type Steps = Story.Steps<typeof McpServersPageNoDeps>

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The list entered on `search`, its window resolved. */
const list = (search: Search) =>
	Effect.gen(function* () {
		const s = yield* Story.make(McpServersPageNoDeps, { search, ...mcpFixtureContext("org_story") })
		s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
		s.keepPending("chartRuntime").keepPending("themeColors").keepPending("servers")
		return s
	})

const argsOf = <A>(s: Steps, name: string, schema: Schema.Decoder<A>): A | undefined =>
	Schema.decodeUnknownSync(Schema.UndefinedOr(schema))(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

const WindowArgs = Schema.Struct({
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	refreshVersion: Schema.Number,
})

/** The pending navigation, resolved: its URL and whether it replaces the entry. */
const navigated = (s: Steps) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args && "isReplace" in args
		? { url: decodeURIComponent(String(args.url)), isReplace: args.isReplace === true }
		: null
}

const isPending = (s: Steps, key: string) => Arr.some(s.pending, (run) => run.command.name === key)

describe("MCP servers reads", () => {
	it("reads the list over the resolved window and its bucket width", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* list({})
					assert.deepStrictEqual(argsOf(s, "servers", ServersArgs), {
						orgId: "org_story",
						...MCP_WINDOW,
						bucketSeconds: 900,
					})
					assert.propertyVal(argsOf(s, "window", WindowArgs), "preset", "24h")
				}),
			),
		).resolves.toBeUndefined())

	it("Reload reads the window up to now again and refreshes every MCP read", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* list({})
					s.send(McpServersMessage.ClickedReload())
					assert.isTrue(isPending(s, RefreshMcp.key))
					s.resolve(RefreshMcp, Component.noop)
					assert.propertyVal(argsOf(s, "window", WindowArgs), "refreshVersion", 1)
					s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW + 60_000 })
					assert.isTrue(s.model.isReloading)
					s.resolve(
						CompleteMcpServersReloadSpin,
						McpServersMessage.CompletedReloadSpin({ version: 1 }),
					)
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

describe("MCP servers navigation", () => {
	it("opens a server from the list with only the time range", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* list({ timePreset: "6h", client: "curl", q: "sql" })
					s.loaded("servers", { servers: SERVERS })
					s.send(McpServersMessage.ClickedOpenServer({ service: "docs-mcp" }))
					assert.deepStrictEqual(navigated(s), {
						url: "/mcp-servers/docs-mcp?timePreset=6h",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a picked range is a push; reset returns to the default preset", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* list({
						startTime: "2026-10-30 00:00:00",
						endTime: "2026-11-01 00:00:00",
					})
					s.send(
						McpServersMessage.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "1w" },
						}),
					)
					assert.deepStrictEqual(navigated(s), {
						url: "/mcp-servers?timePreset=1w",
						isReplace: false,
					})
					s.send(McpServersMessage.ClickedResetTimeRange())
					assert.deepStrictEqual(navigated(s), {
						url: "/mcp-servers?timePreset=24h",
						isReplace: false,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("the empty state's Instrument opens the MCP conventions", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* list({})
					s.loaded("servers", { servers: [] })
					s.send(McpServersMessage.ClickedInstrument())
					assert.isTrue(isPending(s, OpenMcpConventions.key))
					s.resolve(OpenMcpConventions, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
