import type { OrgId } from "@maple/primitives"
import { Context, Effect, Layer, Struct } from "effect"
import { type SecurityAuditOrgStore, SecurityAuditStore } from "./SecurityAuditStore"

const runQueries = (store: SecurityAuditOrgStore) =>
	Struct.pick(store, [
		"listTargets",
		"listRuns",
		"getRun",
		"countRunFindings",
		"listUnitSummaries",
		"listRunFindingViews",
		"listEvents",
		"orgSpendUsd",
		"getSettings",
	])

export type SecurityAuditRunQueries = ReturnType<typeof runQueries>

/** The queries for listing and inspecting audit runs. The write-capable store stays behind the layer. */
export class SecurityAuditRunReader extends Context.Service<
	SecurityAuditRunReader,
	{ readonly forOrg: (orgId: OrgId) => SecurityAuditRunQueries }
>()("@maple/backend/services/security-audit/SecurityAuditRunReader", {
	make: Effect.map(SecurityAuditStore, (store) => ({
		forOrg: (orgId: OrgId) => runQueries(store.forOrg(orgId)),
	})),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SecurityAuditStore.layer))
}
