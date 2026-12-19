import { HttpApiBuilder } from "effect/http-api"
import { HttpEffect, HttpServerResponse } from "effect/http"
import { Effect } from "effect"
import { CurrentTenant } from "@maple/domain/http"
import { probeReportScope } from "@maple/domain/policy"
import { MapleApiV2, V2InsufficientPermissions } from "@maple/domain/http/v2"
import { ProbeService } from "@maple/backend/services/org/ProbeService"

export const HttpV2ProbesLive = HttpApiBuilder.group(MapleApiV2, "probes", (handlers) =>
	Effect.gen(function* () {
		const probes = yield* ProbeService
		return handlers.handle("config", ({ query }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				yield* HttpEffect.appendPreResponseHandler((_request, response) =>
					Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
				)
				return yield* probes.get(tenant.orgId, query)
			}),
		)
	}),
)

export const HttpV2ProbeReportsLive = HttpApiBuilder.group(MapleApiV2, "probeReports", (handlers) =>
	Effect.gen(function* () {
		const probes = yield* ProbeService
		return handlers.handle("report", ({ payload }) =>
			Effect.gen(function* () {
				const tenant = yield* CurrentTenant.Context
				const scopes = tenant.scopes
				if (
					scopes &&
					!scopes.includes("*") &&
					!scopes.includes(probeReportScope(payload.service, payload.environment))
				)
					return yield* V2InsufficientPermissions.make(
						"This key cannot report probes for this service and environment.",
					)
				return yield* probes.report(tenant.orgId, payload)
			}),
		)
	}),
)
