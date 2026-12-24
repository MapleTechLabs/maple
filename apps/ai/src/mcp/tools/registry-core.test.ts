import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Schema } from "effect"
import { OrgId, RoleName, UserId, type TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { CurrentMcpTenant } from "../tenant"
import { CurrentDashboardLinks } from "../lib/dashboard-page"
import { executeRegisteredTool, type MapleToolDefinition, type McpToolLookup } from "./registry-core"

const definition = (name: string, next: ReadonlyArray<string>): MapleToolDefinition => ({
	name,
	title: name,
	description: name,
	schema: Schema.Struct({}),
	parseOptions: {},
	outputSchema: Schema.Unknown,
	hints: { readOnly: true },
	permission: "telemetry:read",
	aliases: {},
	valueAliases: {},
	audience: "public",
	phrases: [name],
	run: () =>
		Effect.succeed({
			doc: {
				title: `Ran ${name}`,
				blocks: [],
				next: next.map((tool) => ({ tool, args: {}, why: `then ${tool}` })),
			},
			structured: undefined,
		}),
})

// `echo` suggests a loadable tool and one whose module fails to import.
const lookup: McpToolLookup = {
	find: (name) =>
		name === "echo"
			? Effect.succeed(definition("echo", ["healthy", "broken"]))
			: name === "healthy"
				? Effect.succeed(definition("healthy", []))
				: name === "broken"
					? Effect.die(new Error("import failed"))
					: Effect.undefined,
	namesFor: () => ["echo", "healthy", "broken"],
}

const callerHolding = (permissions: Policy.Grants): TenantContext => ({
	orgId: Schema.decodeSync(OrgId)("org_registry"),
	userId: Schema.decodeSync(UserId)("user_registry"),
	roles: [Schema.decodeSync(RoleName)("org:custom")],
	permissions,
	authMode: "self_hosted",
})

// The registry's requirements name every tool's services; these tools reach none but the tenant.
const withoutUnreachedServices = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	tenant: TenantContext = callerHolding(["telemetry:read"]),
): Effect.Effect<A, E> =>
	Effect.provide(Effect.provideService(effect, CurrentMcpTenant, tenant), Context.makeUnsafe<R>(new Map()))

describe("executeRegisteredTool", () => {
	it.effect("refuses a caller without the tool's permission, saying which one", () =>
		Effect.gen(function* () {
			const refused = yield* executeRegisteredTool(lookup, "echo", {}, "mcp").pipe(
				(effect) => withoutUnreachedServices(effect, callerHolding(["dashboards:edit"])),
				Effect.flip,
			)
			expect(refused).toMatchObject({
				_tag: "@maple/mcp/errors/McpAuthInvalidError",
				message: Policy.denialFor("telemetry:read").message,
			})
		}),
	)

	it.effect("links a result to its page on the org's dashboard, only for a caller that gets links", () =>
		Effect.gen(function* () {
			const paged: McpToolLookup = {
				find: () =>
					Effect.succeed({
						...definition("echo", []),
						run: () =>
							Effect.succeed({
								doc: { title: "Trace abc", page: "/traces/abc", blocks: [] },
								structured: undefined,
							}),
					}),
				namesFor: () => ["echo"],
			}
			const text = executeRegisteredTool(paged, "echo", {}, "mcp").pipe(
				Effect.map((result) => result.content[0]?.text),
				withoutUnreachedServices,
			)
			const linked = yield* text.pipe(
				Effect.provideService(
					CurrentDashboardLinks,
					Effect.succeed({ name: "Hazel", baseUrl: "https://app.hazel.test" }),
				),
			)
			expect(linked).toContain("Open in Hazel: https://app.hazel.test/traces/abc")
			expect(yield* text).toBe("## Trace abc")
		}),
	)
})
