import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, ModelProviderForbiddenError } from "@maple/domain/http"
import { Effect } from "effect"
import * as Policy from "@maple/domain/policy"
import { recordHttpAudit } from "@maple/backend/services/audit/AuditLogService"
import { OrgModelProviderService } from "@maple/backend/services/org/OrgModelProviderService"

/** The roles grant what the permission list may predate: a stale membership must not lock an admin
 * out of the org's own provider settings while the page shows them the cards.
 */
export const requireProviderAdmin = (
	tenant: Pick<CurrentTenant.TenantSchema, "permissions" | "roles">,
) =>
	Policy.check(
		[...new Set([...tenant.permissions, ...Policy.grantsOf(tenant.roles)])],
		"llm_keys:manage",
		(denial) => new ModelProviderForbiddenError({ message: denial.message }),
	)

export const HttpModelProviderLive = HttpApiBuilder.group(
	MapleInternalApi,
	"modelProvider",
	(handlers) =>
		Effect.gen(function* () {
			const providers = yield* OrgModelProviderService

			return handlers
				.handle("get", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						return yield* providers.get(tenant.orgId)
					}).pipe(Effect.withSpan("HttpModelProvider.get")),
				)
				.handle("set", ({ payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requireProviderAdmin(tenant)
						const document = yield* providers.set(tenant.orgId, tenant.userId, payload)
						yield* recordHttpAudit("ai_provider_key.updated", {
							metadata: {
								provider: document.provider,
								credential: document.credential,
								baseUrl: document.baseUrl,
								model: document.model,
								keyHint: document.keyHint,
							},
						})
						return document
					}).pipe(Effect.withSpan("HttpModelProvider.set")),
				)
				.handle("remove", () =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						yield* requireProviderAdmin(tenant)
						const document = yield* providers.remove(tenant.orgId)
						yield* recordHttpAudit("ai_provider_key.deleted", { metadata: { provider: "maple" } })
						return document
					}).pipe(Effect.withSpan("HttpModelProvider.remove")),
				)
		}),
)
