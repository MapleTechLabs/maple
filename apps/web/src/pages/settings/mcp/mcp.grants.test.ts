import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf } from "../page/fixtures"
import { MCP_NOW, mcpConnections, mcpTools } from "./fixture-wire"
import { mcpFixtureProps } from "./fixtures"
import { McpPageMessage, McpPageNoDeps, ReadMcpClock } from "./McpPage"
import { McpTab, McpTabProps } from "./McpTab"

// With a session (Clerk), the settings nav and the clients list follow the session's grants.
const props = mcpFixtureProps("org_grants", true)
const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const link = (name: string) => HtmlLocator.role("link", { name })

/** Each gated nav row and whether `grants` shows it, as `page/settings/nav` decides. */
const gatedRows = (grants: ReadonlyArray<Policy.Permission>) =>
	[
		["Verified domains", Policy.can(grants, "organization:manage")],
		["Audit log", Policy.can(grants, "audit_log:read")],
		["AI", Policy.can(grants, "llm_keys:manage") || Policy.can(grants, "ai_triage:configure")],
	] as const

describe("/mcp page grants", () => {
	it("sees the settings rows their permissions open, and the tab gets their grants", async () => {
		for (const [_name, grants] of [
			["an admin", ADMIN],
			["a member", MEMBER],
			["an analyst", ANALYST],
		] as const) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(McpPageNoDeps, props)
						s.given({ nowMs: MCP_NOW }, { session: sessionOf(grants) })
						s.expect(link("MCP")).toExist()
						s.expect(link("General")).toExist()
						yield* Effect.forEach(gatedRows(grants), ([name, isShown]) =>
							Effect.sync(() =>
								isShown ? s.expect(link(name)).toExist() : s.expect(link(name)).toBeAbsent(),
							),
						)
						const tab = Arr.findFirst(Scene.children(s.view, McpTab), () => true)
						expect(
							Option.map(
								tab,
								(child) => Schema.decodeUnknownSync(McpTabProps)(child.props).grants,
							),
							String(_name),
						).toEqual(Option.some(grants))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("before the session answers, no gated row shows", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(McpPageNoDeps, props)
					s.expect(link("Audit log")).toBeAbsent()
					s.expect(link("Verified domains")).toBeAbsent()
					s.expect(link("Migrations")).toBeAbsent()
					s.resolve(ReadMcpClock, McpPageMessage.ReadClock({ nowMs: MCP_NOW }))
					s.loaded("session", sessionOf(ADMIN))
					s.expect(link("Migrations")).toExist()
					s.expect(link("Data sources")).toExist()
					s.expect(link("Audit log")).toExist()
					// An org outside the rollouts.
					s.loaded("session", { ...sessionOf(ADMIN), hasMigrations: false, hasDataSources: false })
					s.expect(link("Migrations")).toBeAbsent()
					s.expect(link("Data sources")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// only a viewer who sees every member's clients is told so
		const tabProps = (grants: ReadonlyArray<Policy.Permission>) => ({
			orgId: "org_grants",
			grants,
			nowMs: MCP_NOW,
			timeZone: "UTC",
		})
		await expect(
			scene(
				Effect.gen(function* () {
					const viewAll = [...MEMBER, "mcp_connections:view_all" as const]
					const all = yield* HtmlScene.make(McpTab, tabProps(viewAll))
					all.loaded("connections", mcpConnections())
					all.loaded("tools", mcpTools())
					all.expect(
						Locator.text("Clients that members approved with OAuth", { exact: false }),
					).toExist()
					const own = yield* HtmlScene.make(
						McpTab,
						tabProps(Arr.filter(MEMBER, (p) => p !== "mcp_connections:view_all")),
					)
					own.loaded("connections", mcpConnections())
					own.loaded("tools", mcpTools())
					own.expect(Locator.text("Clients you approved with OAuth", { exact: false })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
