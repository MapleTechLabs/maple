import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import {
	isoTimestamp,
	isoTimestampOrNull,
	MapleApiV2,
	paginateOffsetQuery,
	type V2Deployment,
	type V2DeploymentDetail,
} from "@maple/domain/http/v2"
import { Array as Arr, Effect, Option } from "effect"
import { timestampMs } from "@maple/backend-platform/time"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import {
	type DeploymentSummary,
	type RecordedDeployment,
	DeploymentsService,
} from "@maple/backend-observability/deployments/DeploymentsService"

const toV2Deployment = (row: DeploymentSummary | RecordedDeployment["row"]): V2Deployment => ({
	object: "deployment",
	id: row.id,
	stack: row.stack,
	stage: row.stage,
	environment: row.environment,
	release: row.release,
	services: row.services,
	outcome: row.outcome,
	ci_url: row.ciUrl,
	actor: row.actor,
	has_snapshot: "hasSnapshot" in row ? row.hasSnapshot : row.snapshot !== null,
	resource_count: row.resourceCount,
	edge_count: row.edgeCount,
	started_at: isoTimestampOrNull(row.startedAt),
	finished_at: isoTimestamp(row.finishedAt),
	created_at: isoTimestamp(row.createdAt),
})

export const HttpV2DeploymentsLive = HttpApiBuilder.group(MapleApiV2, "deployments", (handlers) =>
	Effect.gen(function* () {
		const deployments = yield* DeploymentsService

		return handlers
			.handle("record", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const { row, created } = yield* deployments.record(tenant.orgId, payload)
					// A retry that returned the first record is not a second deploy.
					if (!created) return toV2Deployment(row)
					yield* recordHttpAudit("deployment.recorded", {
						resourceId: row.id,
						metadata: {
							stack: row.stack,
							stage: row.stage,
							outcome: row.outcome,
							...(row.release === null ? undefined : { release: row.release }),
						},
					})
					return toV2Deployment(row)
				}),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
						deployments.list(tenant.orgId, {
							stack: query.stack,
							stage: query.stage,
							environment: query.environment,
							...Option.match(Option.fromUndefinedOr(query.finished_to), {
								onNone: () => undefined,
								onSome: (to) => ({ finishedTo: timestampMs(to) }),
							}),
							latestSnapshots: query.latest_snapshots === "true",
							limit,
							offset,
						}),
					)
					return { object: "list" as const, ...page, data: Arr.map(page.data, toV2Deployment) }
				}),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const detail = yield* deployments.get(tenant.orgId, params.id)
					return {
						...toV2Deployment(detail.row),
						snapshot: detail.row.snapshot,
						previous_id: Option.getOrNull(Option.map(detail.previous, (p) => p.id)),
						diff: detail.diff,
					} satisfies V2DeploymentDetail
				}),
			)
	}),
)
