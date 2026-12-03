// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Scene } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { CreateKeyEvents, CreateKeyProps } from "../keys/create-key"
import { CreateKeyDialog } from "../keys/CreateKeyDialog"
import { MCP_NOW, mcpConnections, mcpTools } from "./fixture-wire"
import { MCP_TAB_ENTRY, McpTab, McpTabMessage, RevokeMcpConnection } from "./McpTab"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const props = { orgId: "org_acme", grants: Policy.allPermissions, nowMs: MCP_NOW, timeZone: "UTC" }
const button = (name: string) => HtmlLocator.role("button", { name })

const loaded = (tools = mcpTools(), connections = mcpConnections().slice(0, 1)) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(McpTab, props)
		s.loaded("connections", connections)
		s.loaded("tools", tools)
		return s
	})

describe("MCP tab", () => {
	it("lists the connection and revokes it after confirming, then toasts", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.expect(Locator.text("david@acme.com")).toExist()
					s.expect(HtmlLocator.role("heading", { name: "Tools · 12" })).toExist()
					s.click(button("Revoke"))
					s.expect(Locator.text("Revoke this client?")).toExist()
					s.click(button("Revoke client")).expectExact(RevokeMcpConnection)
					expect(s.pending[0]?.command.args).toEqual({ connectionId: mcpConnections()[0]?.id })
					// The confirm is locked while the revoke runs, so a second one starts nothing.
					s.expect(button("Revoke client")).toBeDisabled()
					s.resolve(RevokeMcpConnection, McpTabMessage.SucceededRevoke())
					s.expect(button("Revoke client")).toBeAbsent()
					s.expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toEqual({
						type: "success",
						title: "Client signed out",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused revoke keeps the dialog open and toasts why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.click(button("Revoke"))
					s.click(button("Revoke client")).resolve(
						RevokeMcpConnection,
						McpTabMessage.FailedRevoke({ failure: toLoadFailure(new Error("Forbidden")) }),
					)
					s.expect(Locator.text("Revoke this client?")).toExist()
					s.expect(button("Revoke client")).toBeDisabled(false)
					s.expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't revoke the client",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a tool search with no match says so, and clearing it shows the groups again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.type(Locator.attr("id", "mcp-tools-search"), "zzz")
					s.expect(Locator.text("No tools match these filters")).toExist()
					s.type(Locator.attr("id", "mcp-tools-search"), "")
					s.expect(Locator.text("Errors")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an empty tool catalog says no tools are registered, not that a search missed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded([])
					s.expect(Locator.text("No tools are registered yet")).toExist()
					s.expect(Locator.text("No tools match these filters")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a group past the preview shows the rest on request; a collapsed group hides its tools", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded()
					// The connection, then the first three groups open: Errors (4 of 6), Alerts (2), Dashboards (1).
					s.expect(HtmlLocator.role("listitem")).toHaveCount(1 + 4 + 2 + 1)
					s.click(button("Show 2 more"))
					s.expect(button("Show 2 more")).toBeAbsent()
					s.expect(HtmlLocator.role("listitem")).toHaveCount(1 + 6 + 2 + 1)
					s.click(HtmlLocator.role("button", { name: /^Errors/ }))
					s.expect(Locator.text("list_error_issues", { exact: true })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Create an MCP key opens the dialog; the created secret lands in the snippets", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* loaded()
					const dialog = () => Arr.findFirst(Scene.children(s.view, CreateKeyDialog), () => true)
					const isOpen = () =>
						Option.map(
							dialog(),
							(child) => Schema.decodeUnknownSync(CreateKeyProps)(child.props).open,
						)
					expect(isOpen()).toEqual(Option.some(false))
					s.click(button("Create an MCP key"))
					expect(isOpen()).toEqual(Option.some(true))
					// The dialog's new secret becomes the tab's.
					expect(
						Option.map(dialog(), (child) =>
							child.onEmit(CreateKeyEvents.CreatedKey({ secret: "maple_mcp_secret" })),
						),
					).toEqual(Option.some(McpTabMessage.CreatedKey({ secret: "maple_mcp_secret" })))
					s.given(
						{ ...MCP_TAB_ENTRY, createdSecret: "maple_mcp_secret" },
						{ connections: mcpConnections(), tools: mcpTools() },
					)
					s.expect(
						Locator.text("Key created and added to the snippets above. Manage it in"),
					).toExist()
					s.expect(Locator.text("maple_mcp_secret")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
