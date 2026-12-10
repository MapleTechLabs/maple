import { HttpApiBuilder } from "effect/http-api"
import { CostServiceLinkForbiddenError, CurrentTenant, MapleInternalApi } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { CostServiceLinksService } from "@maple/backend/services/cost/CostServiceLinksService"
import { Effect } from "effect"

export const HttpCostServiceLinksLive = HttpApiBuilder.group(
	MapleInternalApi,
	"costServiceLinks",
	(handlers) =>
		Effect.gen(function* () {
			const links = yield* CostServiceLinksService
			// Attribution is part of setting up cost sources: the role that manages integrations writes it.
			const asIntegrationsManager = Effect.flatMap(CurrentTenant.Context, (tenant) =>
				Effect.as(
					Policy.check(
						tenant.permissions,
						"integrations:manage",
						(denial) => new CostServiceLinkForbiddenError({ message: denial.message }),
					),
					tenant,
				),
			)

			return handlers
				.handle("list", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return { links: yield* links.list(tenant.orgId) }
					}).pipe(Effect.withSpan("HttpCostServiceLinks.list")),
				)
				.handle("put", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* asIntegrationsManager
						const link = yield* links.put(tenant.orgId, payload, tenant.userId)
						yield* recordHttpAudit("cost_service_link.updated", {
							metadata: {
								linkId: link.id,
								match: link.match,
								value: link.value,
								serviceName: link.serviceName,
							},
						})
						return link
					}).pipe(Effect.withSpan("HttpCostServiceLinks.put")),
				)
				.handle("remove", ({ params }) =>
					Effect.gen(function* () {
						const tenant = yield* asIntegrationsManager
						const id = yield* links.remove(tenant.orgId, params.id)
						yield* recordHttpAudit("cost_service_link.deleted", { metadata: { linkId: id } })
						return { id }
					}).pipe(Effect.withSpan("HttpCostServiceLinks.remove")),
				)
		}),
)
