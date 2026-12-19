import { HttpApiBuilder } from "effect/http-api"
import type { IngestAttributeMapping, IngestAttributeMappingId, OrgId } from "@maple/domain/http"
import {
	CreateIngestAttributeMappingRequest,
	CurrentTenant,
	IngestAttributeMappingForbiddenError,
	IngestAttributeMappingNotFoundError,
	UpdateIngestAttributeMappingRequest,
} from "@maple/domain/http"
import { MapleApiV2, paginateArray } from "@maple/domain/http/v2"
import type { V2AttributeMapping } from "@maple/domain/http/v2"
import { Array as Arr, Effect } from "effect"
import * as Policy from "@maple/domain/policy"
import { diffAuditChanges, pickPresentFields } from "@/routes/v2/audit-changes"
import { toCamelKeys, toSnakeKeys } from "@/routes/v2/wire-keys"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { IngestAttributeMappingService } from "@maple/backend/services/org/IngestAttributeMappingService"

const toV2AttributeMapping = (mapping: IngestAttributeMapping): V2AttributeMapping => ({
	object: "attribute_mapping",
	...toSnakeKeys(mapping),
})

/** Update-payload fields that are diffable through the wire shape. */
const mappingAuditKeys: ReadonlyArray<
	"name" | "source_context" | "source_key" | "target_key" | "operation" | "enabled"
> = ["name", "source_context", "source_key", "target_key", "operation", "enabled"]

export const HttpV2AttributeMappingsLive = HttpApiBuilder.group(MapleApiV2, "attributeMappings", (handlers) =>
	Effect.gen(function* () {
		const service = yield* IngestAttributeMappingService

		// A mapping rewrites every ingested span for the whole org, so the writes
		// need attribute_mappings:manage; the reads stay open to any member.
		const requireMappingWrite = (tenant: CurrentTenant.TenantSchema) =>
			Policy.check(
				tenant.permissions,
				"attribute_mappings:manage",
				(denial) =>
					new IngestAttributeMappingForbiddenError({
						message: denial.message,
					}),
			)

		const listMappings = (orgId: OrgId) => service.list(orgId)

		const findMapping = (orgId: OrgId, id: IngestAttributeMappingId) =>
			listMappings(orgId).pipe(
				Effect.flatMap((response) =>
					Effect.fromOption(
						Arr.findFirst(response.mappings, (candidate) => candidate.id === id),
						() =>
							new IngestAttributeMappingNotFoundError({
								mappingId: id,
								message: "No such attribute mapping.",
							}),
					),
				),
			)

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* listMappings(tenant.orgId)
					const page = yield* paginateArray(Arr.map(response.mappings, toV2AttributeMapping), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const mapping = yield* findMapping(tenant.orgId, params.id)
					return toV2AttributeMapping(mapping)
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* requireMappingWrite(tenant)
					const created = yield* service.create(
						tenant.orgId,
						new CreateIngestAttributeMappingRequest(toCamelKeys(payload)),
					)

					yield* recordHttpAudit("attribute_mapping.created", {
						resourceId: created.id,
						metadata: { name: created.name },
					})

					return toV2AttributeMapping(created)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* requireMappingWrite(tenant)
					const current = yield* findMapping(tenant.orgId, params.id)
					const updated = yield* service.update(
						tenant.orgId,
						params.id,
						new UpdateIngestAttributeMappingRequest(toCamelKeys(payload)),
					)

					const changes = diffAuditChanges(
						pickPresentFields(mappingAuditKeys, payload, toV2AttributeMapping(current)),
						pickPresentFields(mappingAuditKeys, payload, toV2AttributeMapping(updated)),
					)
					yield* recordHttpAudit("attribute_mapping.updated", {
						resourceId: updated.id,
						changes,
						metadata: { name: updated.name },
					})

					return toV2AttributeMapping(updated)
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					yield* requireMappingWrite(tenant)
					const deleted = yield* service.delete(tenant.orgId, params.id)
					yield* recordHttpAudit("attribute_mapping.deleted", {
						resourceId: deleted.id,
					})

					return { id: deleted.id, object: "attribute_mapping" as const, deleted: true as const }
				}),
			)
	}),
)
