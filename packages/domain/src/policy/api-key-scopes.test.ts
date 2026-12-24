import { describe, expect, it } from "vitest"
import { Array as Arr, Option } from "effect"
import { type ApiKeyScopeFamily, apiKeyScopeFamilies, canGrantFamily, canGrantScopes } from "./api-key-scopes"
import type { Permission } from "./permissions"

/** What someone holding exactly `held` may put on a restricted key. */
const holding =
	(...held: ReadonlyArray<Permission>) =>
	(permission: Permission): boolean =>
		Arr.contains(held, permission)

const family = (id: ApiKeyScopeFamily["id"]): ApiKeyScopeFamily =>
	Option.getOrThrow(Arr.findFirst(apiKeyScopeFamilies, (one) => one.id === id))

it("canGrantFamily", () => {
	{
		// never offers a read fallback for write-only probe reports
		const reports = family("probe_reports")
		expect.soft(canGrantFamily(holding(), reports, "read")).toBe(false)
		expect.soft(canGrantFamily(holding("probes:report"), reports, "read")).toBe(false)
		expect.soft(canGrantFamily(holding("probes:report"), reports, "write")).toBe(true)
		expect.soft(canGrantScopes(holding(), ["probe_reports:read"])).toBe(false)
		const report = holding("probes:report")
		expect.soft(canGrantScopes(report, ["probe_reports:write"])).toBe(false)
		expect.soft(canGrantScopes(report, ["probe_reports~checkout~prod:write"])).toBe(true)
		expect.soft(canGrantScopes(holding(), ["probe_reports~checkout~prod:write"])).toBe(false)
	}
	// needs the family's read permission to grant read
	expect.soft(canGrantFamily(holding("telemetry:read"), family("dashboards"), "read")).toBe(true)
	expect.soft(canGrantFamily(holding("dashboards:edit"), family("dashboards"), "read")).toBe(false)

	// needs both the read and the write permission to grant write
	const dashboards = family("dashboards")
	expect.soft(canGrantFamily(holding("telemetry:read", "dashboards:edit"), dashboards, "write")).toBe(true)
	expect.soft(canGrantFamily(holding("telemetry:read"), dashboards, "write")).toBe(false)
	expect.soft(canGrantFamily(holding("dashboards:edit"), dashboards, "write")).toBe(false)

	// does not ask for a family's write permission to grant read
	expect.soft(canGrantFamily(holding("ingest_keys:view"), family("ingest_keys"), "read")).toBe(true)

	// leaves a family that names no permission for an access open
	// Read on a write-only family, and write on a read-only one.
	expect.soft(canGrantFamily(holding(), family("sources"), "read")).toBe(true)
	expect.soft(canGrantFamily(holding(), family("sources"), "write")).toBe(false)
	expect.soft(canGrantFamily(holding("telemetry:read"), family("traces"), "write")).toBe(true)
})

describe("canGrantScopes", () => {
	const engineer = holding("telemetry:read", "dashboards:edit", "alerts:manage")

	it("allows a list only when every scope in it may be granted", () => {
		expect.soft(canGrantScopes(engineer, ["dashboards:write", "alerts:read"])).toBe(true)
		expect.soft(canGrantScopes(engineer, ["dashboards:write", "api_keys:write"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["api_keys:write", "dashboards:write"])).toBe(false)

		// refuses a key that names no family: no scopes, an empty list
		expect.soft(canGrantScopes(engineer, null)).toBe(false)
		expect.soft(canGrantScopes(engineer, undefined)).toBe(false)
		expect.soft(canGrantScopes(engineer, [])).toBe(false)

		// allows a single scope
		expect.soft(canGrantScopes(engineer, ["dashboards:read"])).toBe(true)

		// a migration's agent may work with a key restricted to it
		expect.soft(canGrantScopes(holding("integrations:manage"), ["migrations:write"])).toBe(true)
		expect.soft(canGrantScopes(engineer, ["migrations:write"])).toBe(false)

		// refuses the wildcard, an unknown family and an access that is neither read nor write
		expect.soft(canGrantScopes(engineer, ["*"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["billing:read"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["dashboards:admin"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["dashboards"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["dashboards:read:extra"])).toBe(false)
		// Even beside scopes that are fine.
		expect.soft(canGrantScopes(engineer, ["dashboards:read", "dashboards:admin"])).toBe(false)
		expect.soft(canGrantScopes(engineer, ["dashboards:read", "billing:read"])).toBe(false)

		// reads the family from the scope, not from whichever family comes first
		expect.soft(canGrantScopes(holding("audit_log:read"), ["audit_log:read"])).toBe(true)
		expect.soft(canGrantScopes(holding("audit_log:read"), ["traces:read"])).toBe(false)
	})
})
