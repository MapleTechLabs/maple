import { describe, expect, it } from "vitest"
import { Array as Arr, Option, Order, Record as Rec } from "effect"
import {
	filterFor,
	INTERNAL_READ_DATASOURCES,
	INTERNAL_READ_JWT_TTL_SECONDS,
	internalReadJwtPayload,
} from "./tinybird-scopes.ts"

describe("internalReadJwtPayload", () => {
	const payload = internalReadJwtPayload({
		workspaceId: "ws_123",
		internalOrgId: "org_maple",
		nowSeconds: 1_800_000_000,
	})

	it("names the token, its workspace and a 90 day expiry", () => {
		expect(payload.workspace_id).toBe("ws_123")
		expect(payload.name).toBe("maple-internal-dashboard")
		expect(payload.exp).toBe(1_800_000_000 + 90 * 86_400)
		expect(INTERNAL_READ_JWT_TTL_SECONDS).toBe(90 * 86_400)
	})

	it("grants read on exactly the listed datasources", () => {
		const resources = Arr.map(payload.scopes, (scope) => scope.resource)
		expect(Arr.sort(resources, Order.String)).toEqual(
			Arr.sort(Rec.keys(INTERNAL_READ_DATASOURCES), Order.String),
		)
		expect(Arr.dedupe(Arr.map(payload.scopes, (scope) => scope.type))).toEqual(["DATASOURCES:READ"])
	})

	it("reads counts for every org and Maple's own org only where rows hold content", () => {
		const filters = Rec.fromEntries(
			Arr.map(payload.scopes, (scope) => [scope.resource, scope.filter] as const),
		)
		expect(filters).toEqual({
			org_feature_usage_daily: "OrgId != ''",
			service_usage: "OrgId != ''",
			alert_checks: "OrgId != ''",
			product_events: "OrgId = 'org_maple'",
			traces: "OrgId = 'org_maple'",
		})
	})

	it("escapes the org id inside the filter", () => {
		expect(filterFor("internal", "o'rg\\x")).toBe("OrgId = 'o\\'rg\\\\x'")
		const evil = internalReadJwtPayload({
			workspaceId: "w",
			internalOrgId: "x' OR 1=1 --",
			nowSeconds: 0,
		})
		const traces = Arr.findFirst(evil.scopes, (scope) => scope.resource === "traces")
		expect(Option.map(traces, (scope) => scope.filter)).toEqual(Option.some("OrgId = 'x\\' OR 1=1 --'"))
	})
})
