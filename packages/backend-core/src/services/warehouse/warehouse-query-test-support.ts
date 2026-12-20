import * as Policy from "@maple/domain/policy"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { rawCompiledQuery } from "@maple/query-engine/ch"
import { Schema } from "effect"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

export const makeTenant = (): TenantContext => ({
	orgId: asOrgId("org_test"),
	userId: asUserId("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

// A scoped stand-in for the removed `sqlQuery(tenant, sql)` entry point: these
// tests exercise retry/routing/caching, not scope, so the SQL travels wrapped in
// a compiled query that declares it.
export const scopedSql = (sql: string) =>
	rawCompiledQuery<Record<string, unknown>>({
		sql,
		tenantScope: "single-tenant",
		reason: "test-fixture",
		justification: "Synthetic SQL asserting executor behaviour, not a product query.",
	})
