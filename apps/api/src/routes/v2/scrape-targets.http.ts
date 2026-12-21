import { HttpApiBuilder } from "effect/http-api"
import type { ScrapeTargetResponse } from "@maple/domain/http"
import {
	CreateScrapeTargetRequest,
	CurrentTenant,
	SCRAPE_TARGET_REDACTED_VALUE,
	UpdateScrapeTargetRequest,
} from "@maple/domain/http"
import {
	MapleApiV2,
	paginateArray,
	paginateOffsetQuery,
	scopeAllows,
	timestamp,
	V2InsufficientPermissions,
} from "@maple/domain/http/v2"
import { redactUrlCredentials } from "@maple/domain/url-redaction"
import type { V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { DateTime, Number as Num, Effect, Array as Arr, Option } from "effect"
import { auditDiff, redactAuditUrl } from "@/routes/v2/audit-changes"
import { toCamelKeys, toSnakeKeys } from "@/routes/v2/wire-keys"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { ScrapeTargetsService } from "@maple/backend-integrations/ScrapeTargetsService"
import {
	ScrapeTargetRuntimeService,
	createAndProbeScrapeTarget,
} from "@maple/backend-integrations/ScrapeTargetRuntimeService"
import * as Policy from "@maple/domain/policy"
import { timestampMs } from "@maple/backend-platform/time"

// Every write needs scrape_targets:manage: a scrape target stores credentials and makes
// Maple's infrastructure fetch an operator-chosen URL, so `probe` (which sends
// the stored credential on demand) is a write, not a read. Reads stay on the
// `scrape_targets:read` scope — they never expose the credential itself.

/** Whether the caller may manage scrape targets: the role, and for a scoped API key the write scope too. */
const canManageTargets = (tenant: CurrentTenant.TenantContext) =>
	Policy.can(tenant.permissions, "scrape_targets:manage") &&
	scopeAllows(tenant.scopes, { family: "scrape_targets", access: "write" })

/**
 * Callers who cannot manage targets read the URL without its userinfo and query values. The path
 * is shown to them, as it is in the audit log: a token belongs in the query or the credentials.
 */
const forReader = (target: V2ScrapeTarget, canManage: boolean): V2ScrapeTarget =>
	canManage ? target : { ...target, url: redactUrlCredentials(target.url, SCRAPE_TARGET_REDACTED_VALUE) }

const toV2ScrapeTarget = (target: ScrapeTargetResponse): V2ScrapeTarget => ({
	object: "scrape_target",
	...toSnakeKeys(target),
})

/** Update-payload fields diffable through the wire shape; credentials never appear. */
const targetAuditDiff = auditDiff({
	fields: [
		"name",
		"url",
		"organization",
		"include_branches",
		"exclude_branches",
		"scrape_interval_seconds",
		"labels_json",
		"auth_type",
		"service_name",
		"enabled",
	],
	// Scrape URLs may carry tokens in userinfo/query — audit only scheme/host/path.
	// Identical redacted values still mean the URL changed within the stripped part.
	redact: { url: redactAuditUrl },
	// Credentials are write-only: audit that they rotated, never their value.
	writeOnly: ["auth_credentials"],
})

export const HttpV2ScrapeTargetsLive = HttpApiBuilder.group(MapleApiV2, "scrapeTargets", (handlers) =>
	Effect.gen(function* () {
		const service = yield* ScrapeTargetsService
		const runtime = yield* ScrapeTargetRuntimeService

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* service.list(tenant.orgId)
					const canManage = canManageTargets(tenant)
					const page = yield* paginateArray(
						Arr.map(response.targets, (target) => forReader(toV2ScrapeTarget(target), canManage)),
						query,
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const target = yield* service.get(tenant.orgId, params.id)

					return forReader(toV2ScrapeTarget(target), canManageTargets(tenant))
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Policy.check(tenant.permissions, "scrape_targets:manage", (denial) =>
						V2InsufficientPermissions.make(denial.message),
					)
					const created = yield* createAndProbeScrapeTarget(
						service,
						runtime,
						tenant.orgId,
						new CreateScrapeTargetRequest(toCamelKeys(payload)),
					)

					yield* recordHttpAudit("scrape_target.created", {
						resourceId: created.id,
						metadata: { name: created.name },
					})

					return forReader(toV2ScrapeTarget(created), canManageTargets(tenant))
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Policy.check(tenant.permissions, "scrape_targets:manage", (denial) =>
						V2InsufficientPermissions.make(denial.message),
					)
					const current = yield* service.get(tenant.orgId, params.id)
					const updated = yield* service.update(
						tenant.orgId,
						params.id,
						new UpdateScrapeTargetRequest(toCamelKeys(payload)),
					)

					// Read-then-write with no CAS: a concurrent update can make `before`
					// reflect a state this update never saw. Accepted for audit purposes.
					yield* recordHttpAudit("scrape_target.updated", {
						resourceId: updated.id,
						changes: targetAuditDiff(
							payload,
							toV2ScrapeTarget(current),
							toV2ScrapeTarget(updated),
						),
						metadata: { name: updated.name },
					})

					return forReader(toV2ScrapeTarget(updated), canManageTargets(tenant))
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Policy.check(tenant.permissions, "scrape_targets:manage", (denial) =>
						V2InsufficientPermissions.make(denial.message),
					)
					const deleted = yield* service.delete(tenant.orgId, params.id)
					yield* recordHttpAudit("scrape_target.deleted", { resourceId: deleted.id })

					return { id: deleted.id, object: "scrape_target" as const, deleted: true as const }
				}),
			)
			.handle("probe", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* Policy.check(tenant.permissions, "scrape_targets:manage", (denial) =>
						V2InsufficientPermissions.make(denial.message),
					)
					const result = yield* runtime.probe(tenant.orgId, params.id)

					return {
						object: "scrape_target.probe_result" as const,
						success: result.success,
						last_scrape_at: result.lastScrapeAt,
						last_scrape_error: result.lastScrapeError,
					}
				}),
			)
			.handle("listChecks", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
						service
							.listChecks(tenant.orgId, params.id, {
								...Option.match(Option.fromUndefinedOr(query.since), {
									onNone: () => undefined,
									onSome: (since) => ({ startTime: timestampMs(since) }),
								}),
								...Option.match(Option.fromUndefinedOr(query.until), {
									onNone: () => undefined,
									onSome: (until) => ({ endTime: timestampMs(until) }),
								}),
								limit,
								offset,
							})
							.pipe(
								Effect.map((rows): ReadonlyArray<V2ScrapeTargetCheck> =>
									Arr.map(rows, (row) => ({
										object: "scrape_target.check" as const,
										timestamp: timestamp(
											DateTime.formatIso(DateTime.makeUnsafe(row.checkedAt)),
										),
										success: row.error === null,
										sub_target_key: row.subTargetKey === "" ? null : row.subTargetKey,
										duration_seconds:
											row.durationMs === null
												? null
												: Num.divideUnsafe(row.durationMs, 1000),
										samples_scraped: row.samplesScraped,
										samples_post_metric_relabeling: row.samplesPostRelabel,
										message: row.error,
									})),
								),
							),
					)
					return { object: "list" as const, ...page }
				}),
			)
	}),
)
