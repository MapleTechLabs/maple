/**
 * Tools whose data sits outside the families every MCP key must already read ask for that family's
 * scope, as the matching `/v2/<family>` routes do.
 */
import { expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import { Context, Effect, Layer, Schema, Array as Arr } from "effect"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const tenantWith = (scopes: ReadonlyArray<string>) =>
	Layer.succeed(CurrentMcpTenant, {
		orgId: Schema.decodeSync(OrgId)("org_scope_families"),
		userId: Schema.decodeSync(UserId)("user_scope_families"),
		roles: [Schema.decodeSync(RoleName)("org:admin")],
		permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
		authMode: "self_hosted",
		scopes,
	})

// A refused call stops at the registry, so none of the tools' services is ever reached.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, scopes: ReadonlyArray<string>) =>
	Effect.runPromise(
		executeRegisteredMcpToolUnscoped(name, {}, "mcp").pipe(
			Effect.provide(tenantWith(scopes)),
			Effect.result,
			withoutUnreachedServices,
		),
	)

/** A key that reads and writes every family the MCP server requires, and nothing beyond them. */
const BASELINE = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:write`)

const REQUIRED = [
	["list_slos", "slos:read"],
	["inspect_slo", "slos:read"],
	["create_slo", "slos:write"],
	["update_slo", "slos:write"],
	["delete_slo", "slos:write"],
	["list_uptime_monitors", "uptime_monitors:read"],
	["create_uptime_monitor", "uptime_monitors:write"],
	["update_uptime_monitor", "uptime_monitors:write"],
	["delete_uptime_monitor", "uptime_monitors:write"],
	["get_probe", "probes:read"],
	["list_probe_targets", "probes:read"],
	["verify_probe", "probes:read"],
	["create_probe", "probes:write"],
	["stop_probe", "probes:write"],
	["list_ingest_rules", "ingest_rules:read"],
	["preview_ingest_rule", "ingest_rules:read"],
	["create_ingest_rule", "ingest_rules:write"],
	["update_ingest_rule", "ingest_rules:write"],
	["delete_ingest_rule", "ingest_rules:write"],
	["list_data_sources", "data_sources:read"],
	["query_data_source", "data_sources:read"],
	["get_status_page", "status_pages:read"],
	["apply_status_page_config", "status_pages:write"],
	["create_status_page", "status_pages:write"],
	["publish_status_page", "status_pages:write"],
	["set_status_page_domain", "status_pages:write"],
	["post_status_page_update", "status_page_incidents:write"],
	["create_scrape_target", "scrape_targets:write"],
	["update_scrape_target", "scrape_targets:write"],
	["delete_scrape_target", "scrape_targets:write"],
	["onboarding_status_update", "onboarding:write"],
	["get_ingest_setup", "ingest_keys:write"],
	["get_migration", "migrations:write"],
	["report_migration_tools", "migrations:write"],
	["report_migration_services", "migrations:write"],
	["link_migration_items", "migrations:write"],
	["update_migration", "migrations:write"],
	["report_migration_pull_request", "migrations:write"],
	["report_migration_problem", "migrations:write"],
	["compare_migration_item", "migrations:write"],
	["finish_migration_check", "migrations:write"],
] as const

it("MCP tools outside the baseline scope families", async () => {
	{
		// refuse a scoped key that lacks their family, naming the scope to add
		const results = await Promise.all(
			Arr.map(REQUIRED, async ([name, scope]) => ({ name, scope, result: await call(name, BASELINE) })),
		)
		Arr.forEach(results, ({ name, scope, result }) => {
			expect(result._tag, name).toBe("Failure")
			if (result._tag === "Failure") {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_scope",
				})
				expect(result.failure.message).toContain(`\`${scope}\``)
			}
		})
	}
	{
		// ask for every family a tool reads
		const result = await call("get_status_page", [...BASELINE, "status_pages:read"])
		expect(result._tag).toBe("Failure")
		if (result._tag === "Failure") {
			expect(result.failure.message).toContain("`status_page_incidents:read`")
		}
	}
	{
		// refuse a read scope on a tool that changes data
		const result = await call("create_slo", [...BASELINE, "slos:read"])
		expect(result._tag).toBe("Failure")
		if (result._tag === "Failure") expect(result.failure.message).toContain("`slos:write`")
	}
})
