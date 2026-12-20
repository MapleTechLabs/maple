import { expect, it } from "vitest"
import * as tables from "@maple/db/tables"
import { ORG_DELETE_REGISTRY } from "./OrganizationService"
import { Array as Arr, Record as Rec, Option } from "effect"

/**
 * The fix that stays fixed: org deletion missed four credential tables because
 * nothing connected "this table has an `org_id`" to "someone decided what
 * happens to it when the org dies". This test is that connection. A new
 * org-scoped table must be purged, purged by `approved_org_id`, or explicitly
 * named as deliberately kept — never simply forgotten.
 */

const ORG_COLUMN_NAMES = new Set(["org_id", "approved_org_id"])

const isTable = (value: unknown): value is (typeof tables.allTables)[number] =>
	Arr.some(tables.allTables, (table) => table === value)

const exportedTables = () =>
	Arr.flatMap(Rec.toEntries(tables), ([exportName, value]) =>
		isTable(value) ? [[exportName, value] as const] : [],
	)

const orgScopedTables = () => {
	const found = new Map<string, string>()
	for (const [exportName, table] of exportedTables()) {
		const column = Option.getOrUndefined(
			Arr.findFirst(table.ddl.columns, (item) => ORG_COLUMN_NAMES.has(item.name)),
		)
		if (column !== undefined) found.set(exportName, column.name)
	}
	return found
}

const registeredNames = (registered: ReadonlyArray<unknown>) => {
	const byTable = new Map<unknown, string>(
		Arr.map(exportedTables(), ([exportName, table]) => [table, exportName]),
	)
	return Arr.map(registered, (table) => byTable.get(table) ?? "<unexported table>")
}

it("org-scoped table registry", () => {
	{
		// classifies every table that carries an org column
		const classified = new Set<string>([
			...registeredNames(ORG_DELETE_REGISTRY.orgScoped),
			...registeredNames(ORG_DELETE_REGISTRY.approvedOrgScoped),
			...ORG_DELETE_REGISTRY.unpurged,
		])
		const unclassified = Arr.filter([...orgScopedTables().keys()], (name) => !classified.has(name)).sort()
		expect
			.soft(
				unclassified,
				"Every org-scoped table is purged unless UNPURGED_ORG_SCOPED_TABLES keeps it; one that is neither escaped the derivation.",
			)
			.toEqual([])
	}
	{
		// orders only tables it purges
		const purged = new Set([
			...registeredNames(ORG_DELETE_REGISTRY.orgScoped),
			...registeredNames(ORG_DELETE_REGISTRY.approvedOrgScoped),
		])
		const ignored = Arr.filter(ORG_DELETE_REGISTRY.purgeOrder, (name) => !purged.has(name))
		expect.soft(ignored, "PURGE_ORDER names a table delete does not purge").toEqual([])
	}
	{
		// registers nothing that no longer carries an org column
		const scoped = orgScopedTables()
		const stale = Arr.filter(
			[
				...registeredNames(ORG_DELETE_REGISTRY.orgScoped),
				...registeredNames(ORG_DELETE_REGISTRY.approvedOrgScoped),
				...ORG_DELETE_REGISTRY.unpurged,
			],
			(name) => !scoped.has(name),
		).sort()
		expect.soft(stale).toEqual([])
	}
	{
		// purges each table by the column it actually has
		const scoped = orgScopedTables()
		for (const name of registeredNames(ORG_DELETE_REGISTRY.orgScoped)) {
			expect.soft(scoped.get(name), `${name} is purged by org_id`).toBe("org_id")
		}
		for (const name of registeredNames(ORG_DELETE_REGISTRY.approvedOrgScoped)) {
			expect.soft(scoped.get(name), `${name} is purged by approved_org_id`).toBe("approved_org_id")
		}
	}
	{
		// purges the credential tables that outlive a deleted org
		const purged = new Set([
			...registeredNames(ORG_DELETE_REGISTRY.orgScoped),
			...registeredNames(ORG_DELETE_REGISTRY.approvedOrgScoped),
		])
		for (const name of [
			"ApiKeys",
			"McpOAuthRefreshTokens",
			"McpOAuthAuthorizations",
			"CliDeviceAuthorizations",
			"MobileDevices",
			// Public bearer token, encrypted inbound-webhook HMAC secrets, and live
			// APNs push tokens respectively — all resolvable after the org is gone.
			"DashboardShares",
			"PlanetscaleConnections",
			"PlanetscaleDatabases",
			"LiveActivities",
		]) {
			expect.soft(purged.has(name), `${name} must be purged on org deletion`).toBe(true)
		}
	}
	{
		// no table left unpurged holds secret, ciphertext, or encryption envelope columns
		const byName = new Map(exportedTables())
		const secretColumnPattern =
			/(secret|ciphertext|password|private_key|api_key|signing_key|access_token|refresh_token|bearer_token|token_hash|auth_token|_iv$|_tag$)/i
		const offenders = Arr.flatMap(ORG_DELETE_REGISTRY.unpurged, (name) => {
			const table = byName.get(name)
			if (table === undefined) return []
			return Arr.flatMap(table.ddl.columns, (column) =>
				secretColumnPattern.test(column.name) ? [`${name}.${column.name}`] : [],
			)
		})
		expect
			.soft(offenders, "UNPURGED_ORG_SCOPED_TABLES must never retain secret or ciphertext columns")
			.toEqual([])
	}
})
