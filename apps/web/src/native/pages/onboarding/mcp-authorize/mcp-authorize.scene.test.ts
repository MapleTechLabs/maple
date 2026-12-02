// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { nativeWorkspace } from "../parity-workspace"
import { LeaveForUrl } from "../workspace"
import { DecideMcpAuthorization, InspectMcpAuthorization, McpAuthorizeMessage } from "./messages"
import { McpAuthorizePageNoDeps } from "./McpAuthorizePage"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const info = { clientName: "Claude", returnsTo: "claude.ai", expiresAtLabel: "12:10:00 PM" }
const workspace = nativeWorkspace("self-hosted")
const approve = HtmlLocator.role("button", { name: "Approve" })
const deny = HtmlLocator.role("button", { name: "Deny" })

/** Entered with `mcpreq_1`, the inspect answered as pending: the ready card. */
const ready = Effect.gen(function* () {
	const s = yield* HtmlScene.make(McpAuthorizePageNoDeps, { requestId: "mcpreq_1", workspace })
	s.expectExact(InspectMcpAuthorization.make({ requestId: "mcpreq_1" }))
		.expect(HtmlLocator.role("status"))
		.toHaveText("Checking authorization…")
		.resolve(
			InspectMcpAuthorization,
			McpAuthorizeMessage.SucceededInspectMcpAuthorization({ info, isPending: true }),
		)
	return s
})

describe("MCP authorize", () => {
	it("a link without a request id fails at once and reads nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(McpAuthorizePageNoDeps, { requestId: "", workspace })
					s.expectExact()
						.expect(HtmlLocator.role("alert"))
						.toHaveText("This authorization link is incomplete.")
				}),
			),
		).resolves.toBeUndefined())

	it("a request that is no longer pending reads as already used", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(McpAuthorizePageNoDeps, {
						requestId: "mcpreq_1",
						workspace,
					})
					s.resolve(
						InspectMcpAuthorization,
						McpAuthorizeMessage.SucceededInspectMcpAuthorization({ info, isPending: false }),
					)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("This authorization request has already been used.")
						.expect(approve)
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed inspect shows the API's message", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(McpAuthorizePageNoDeps, {
						requestId: "mcpreq_1",
						workspace,
					})
					s.resolve(
						InspectMcpAuthorization,
						McpAuthorizeMessage.FailedInspectMcpAuthorization({ message: "Expired" }),
					)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Expired")
				}),
			),
		).resolves.toBeUndefined())

	it("approving returns to the client's redirect URI", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* ready
					s.expect(Locator.text("claude.ai"))
						.toExist()
						.click(approve)
						.expectExact(
							DecideMcpAuthorization.make({ requestId: "mcpreq_1", action: "approve" }),
						)
						.expect(HtmlLocator.role("status"))
						.toHaveText("Returning to your MCP client…")
						.resolve(
							DecideMcpAuthorization,
							McpAuthorizeMessage.SucceededDecideMcpAuthorization({
								redirectUri: "https://claude.ai/cb?code=1",
							}),
						)
						.expectExact(LeaveForUrl.make({ url: "https://claude.ai/cb?code=1" }))
						.resolve(LeaveForUrl, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a refused decision shows the API's message", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* ready
					s.click(deny)
						.expectExact(DecideMcpAuthorization.make({ requestId: "mcpreq_1", action: "deny" }))
						.resolve(
							DecideMcpAuthorization,
							McpAuthorizeMessage.FailedDecideMcpAuthorization({ message: "Already used" }),
						)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Already used")
				}),
			),
		).resolves.toBeUndefined())

	it("once a decision is sent the buttons are gone, so a second one sends nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* ready
					s.click(approve)
						.expect(approve)
						.toBeAbsent()
						.expect(deny)
						.toBeAbsent()
						.expectExact(
							DecideMcpAuthorization.make({ requestId: "mcpreq_1", action: "approve" }),
						)
						.resolve(
							DecideMcpAuthorization,
							McpAuthorizeMessage.FailedDecideMcpAuthorization({ message: "Down" }),
						)
				}),
			),
		).resolves.toBeUndefined())
})
