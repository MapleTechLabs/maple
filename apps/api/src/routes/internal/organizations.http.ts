import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi } from "@maple/domain/http"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { Env } from "@maple/backend/platform/Env"
import { productOfRequestOrigin } from "@maple/backend/platform/app-origins"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { OrganizationDeletionService } from "@maple/backend/services/org/OrganizationDeletionService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"

export const HttpOrganizationsLive = HttpApiBuilder.group(MapleInternalApi, "organizations", (handlers) =>
	Effect.gen(function* () {
		const organizationDeletion = yield* OrganizationDeletionService

		return handlers.handle("delete", () =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const deleted = yield* organizationDeletion.delete(tenant.orgId, tenant.permissions)
				// Recorded after the fact so a refused delete cannot leave an entry
				// claiming the org is gone. The entry outlives the org: the audit
				// log is never cascaded, which is the point of a trail. It names the
				// integrations whose access could not be ended at the vendor.
				yield* recordHttpAudit("organization.deleted", {
					metadata: { incompleteTeardowns: deleted.incompleteTeardowns ?? [] },
				})
				return deleted
			}),
		)
	}),
)

export const HttpOrganizationCreationLive = HttpApiBuilder.group(
	MapleInternalApi,
	"organizationCreation",
	(handlers) =>
		Effect.gen(function* () {
			const organizationService = yield* OrganizationService
			const env = yield* Env

			return handlers.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const { userId } = yield* CurrentTenant.CurrentUser
					// The app it was made from, by the browser's Origin; the client never names it.
					const request = yield* HttpServerRequest.HttpServerRequest
					const productId = productOfRequestOrigin(request.headers.origin, env)
					return yield* organizationService.create(userId, payload.name, payload.region, productId)
				}),
			)
		}),
)

export const HttpOrganizationRegionLive = HttpApiBuilder.group(
	MapleInternalApi,
	"organizationRegion",
	(handlers) =>
		Effect.gen(function* () {
			const organizationService = yield* OrganizationService

			return handlers.handle("choose", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const chosen = yield* organizationService.chooseRegion(
						tenant.orgId,
						tenant.permissions,
						payload.region,
					)
					yield* recordHttpAudit("organization.region_chosen")
					return chosen
				}),
			)
		}),
)
