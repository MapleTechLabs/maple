import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertFlowRuns, AlertFlows, AlertFlowVersions } from "@maple/db/tables"
import type { AlertDestinationId, EscalationChainId, OrgId } from "@maple/domain/http"
import { Array as Arr, Effect, Schema } from "effect"

type FlowTarget =
	| { readonly kind: "notify"; readonly destination_ids: readonly [AlertDestinationId] }
	| { readonly kind: "page"; readonly escalation_chain_id: EscalationChainId }

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/**
 * Names of the enabled flows that send to `target`, in their saved graph or in the older version a
 * live run is still on. Call it under `lockOrgAlertRules`, which every flow write takes.
 */
export const flowsSendingTo = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId, target: FlowTarget) {
	const graph = encodeJson({ nodes: [target] })
	const versions = yield* db.run(
		PG.from(AlertFlowVersions)
			.select("flowId", "version")
			.where(($) => [$.orgId.eq(orgId), PG.sql.cond`${$.graphJson} @> ${graph}::jsonb`]),
	)
	const versionFlowIds = Arr.dedupe(Arr.map(versions, (row) => row.flowId))
	const liveRuns = Arr.isReadonlyArrayNonEmpty(versionFlowIds)
		? yield* db.run(
				PG.from(AlertFlowRuns)
					.select("flowId", "version")
					.where(($) => [
						$.orgId.eq(orgId),
						$.flowId.in_(...versionFlowIds),
						$.mode.eq("live"),
						$.status.in_("running", "incident_open"),
					]),
			)
		: []
	const sending = Arr.filter(liveRuns, (run) =>
		Arr.some(versions, (row) => row.flowId === run.flowId && row.version === run.version),
	)
	const sendingIds = Arr.dedupe(Arr.map(sending, (run) => run.flowId))
	const flows = yield* db.run(
		PG.from(AlertFlows)
			.select("name")
			.where(($) => {
				const saved = PG.sql.cond`${$.graphJson} @> ${graph}::jsonb`
				return [
					$.orgId.eq(orgId),
					$.enabled.eq(true),
					Arr.isReadonlyArrayNonEmpty(sendingIds) ? PG.or(saved, $.id.in_(...sendingIds)) : saved,
				]
			})
			.orderBy(["name", "asc"]),
	)
	return Arr.map(flows, (flow) => flow.name)
})
