// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../app-requests"
import { MCP_NOW, MCP_WINDOW, NO_SESSIONS, SESSION, SESSIONS } from "./fixture-data"
import { mcpFixtureContext } from "./fixtures"
import { McpSessionMessage, McpSessionPageNoDeps } from "./McpSessionPage"
import { DebounceMcpSessionsSearch, McpSessionsMessage, McpSessionsPageNoDeps } from "./McpSessionsPage"
import { OpenMcpConventions } from "./messages"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The pending navigation's URL as sent, resolved; `undefined` when the step stayed put. */
const navigated = <C extends typeof McpSessionsPageNoDeps | typeof McpSessionPageNoDeps>(
	s: Story.Steps<C>,
): string | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key))
		?.command.args
	if (args === undefined) return undefined
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : undefined
}

const sessionsPage = (service: string, data = SESSIONS) =>
	Effect.gen(function* () {
		const s = yield* Story.make(McpSessionsPageNoDeps, {
			service,
			search: {},
			...mcpFixtureContext("org_story"),
		})
		s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
		s.loaded("sessions", data)
		s.keepPending("chartRuntime").keepPending("themeColors")
		return s
	})

const sessionPage = () =>
	Effect.gen(function* () {
		const s = yield* Story.make(McpSessionPageNoDeps, {
			service: "docs-mcp",
			sessionId: "7f3c",
			search: {},
			...mcpFixtureContext("org_story"),
		})
		s.loaded("window", { window: MCP_WINDOW, nowMs: MCP_NOW })
		s.loaded("session", SESSION)
		return s
	})

describe("the sessions list", () => {
	it("debounces the session-id search into the URL", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* sessionsPage("docs-mcp")
					s.send(McpSessionsMessage.ChangedSearchInput({ value: " 7f3c " }))
					s.resolve(
						DebounceMcpSessionsSearch,
						McpSessionsMessage.CompletedSearchDebounce({ version: 1 }),
					)
					assert.strictEqual(navigated(s), "/mcp-servers/docs-mcp/sessions?q=7f3c")
				}),
			),
		).resolves.toBeUndefined())

	it("a server with no sessions points at the MCP conventions", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* sessionsPage("docs-mcp", NO_SESSIONS)
					s.send(McpSessionsMessage.ClickedInstrument())
					assert.isTrue(Arr.some(s.pending, (run) => run.command.name === OpenMcpConventions.key))
					s.resolve(OpenMcpConventions, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("toggles failing-only in the URL", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* sessionsPage("docs-mcp")
					s.send(McpSessionsMessage.ToggledFailingOnly())
					assert.strictEqual(navigated(s), "/mcp-servers/docs-mcp/sessions?failing=true")
				}),
			),
		).resolves.toBeUndefined())
})

describe("one session", () => {
	it("opens the Agent Session that made a request", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* sessionPage()
					s.send(McpSessionMessage.ClickedOpenAgentSession({ sessionId: "trace:abc" }))
					assert.strictEqual(navigated(s), "/agent-sessions/trace%3Aabc")
				}),
			),
		).resolves.toBeUndefined())

	it("opens a tool's page on the server, and a request's trace", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* sessionPage()
					s.send(McpSessionMessage.ClickedOpenTool({ tool: "run_sql" }))
					assert.strictEqual(navigated(s), "/mcp-servers/docs-mcp/tools/run_sql")
					s.send(McpSessionMessage.ClickedOpenTrace({ traceId: "abc" }))
					assert.strictEqual(navigated(s), "/traces/abc")
				}),
			),
		).resolves.toBeUndefined())
})
