import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema } from "effect"
import { CostServiceLinkId } from "@maple/primitives"
import { COST_FILTER_MAX_VALUE_LENGTH, CostLinkMatch, CostServiceName, costLinkText } from "../cost"
import { SessionAuthorization } from "./current-tenant"
import { HttpTaggedError } from "./error-policy"
import { CloudCostPersistenceError } from "./query-engine"
import { EndpointAccess, handlerChecks, requires } from "./endpoint-access"

// Which telemetry service a slice of cloud cost belongs to: rows whose resource, cloud service or
// account is `value` count toward `serviceName` wherever the Cost page groups or filters by service.

export const CostServiceLink = Schema.Struct({
	id: CostServiceLinkId,
	match: CostLinkMatch,
	value: Schema.String,
	serviceName: Schema.String,
	/** Epoch ms. */
	updatedAt: Schema.Finite,
})
export type CostServiceLink = typeof CostServiceLink.Type

/** Links `value` to the service, moving it if another service had it. */
export const CostServiceLinkPutRequest = Schema.Struct({
	match: CostLinkMatch,
	value: Schema.String.check(Schema.isMinLength(1), costLinkText(COST_FILTER_MAX_VALUE_LENGTH)),
	serviceName: CostServiceName,
})
export type CostServiceLinkPutRequest = typeof CostServiceLinkPutRequest.Type

export const CostServiceLinkListResponse = Schema.Struct({ links: Schema.Array(CostServiceLink) })
export type CostServiceLinkListResponse = typeof CostServiceLinkListResponse.Type

export const CostServiceLinkDeleteResponse = Schema.Struct({ id: CostServiceLinkId })
export type CostServiceLinkDeleteResponse = typeof CostServiceLinkDeleteResponse.Type

export class CostServiceLinkForbiddenError extends HttpTaggedError<CostServiceLinkForbiddenError>()(
	"@maple/http/errors/CostServiceLinkForbiddenError",
	{ message: Schema.String },
	{
		status: 403,
		code: "cost_service_link_forbidden",
		title: "Permission required",
		retry: "never",
		recovery: "request_access",
		exposure: "public_message",
	},
) {}

export class CostServiceLinkNotFoundError extends HttpTaggedError<CostServiceLinkNotFoundError>()(
	"@maple/http/errors/CostServiceLinkNotFoundError",
	{ linkId: CostServiceLinkId, message: Schema.String },
	{
		status: 404,
		code: "cost_service_link_not_found",
		title: "Link not found",
		message: "No such service link.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {}

/** The org already holds `COST_SERVICE_LINKS_MAX` links. */
export class CostServiceLinkLimitError extends HttpTaggedError<CostServiceLinkLimitError>()(
	"@maple/http/errors/CostServiceLinkLimitError",
	{ message: Schema.String },
	{
		status: 400,
		code: "cost_service_link_limit",
		title: "Too many service links",
		retry: "never",
		recovery: "fix_request",
		exposure: "public_message",
	},
) {}

export class CostServiceLinksApiGroup extends HttpApiGroup.make("costServiceLinks")
	.add(
		HttpApiEndpoint.get("list", "/", {
			success: CostServiceLinkListResponse,
			error: [CloudCostPersistenceError],
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.put("put", "/", {
			payload: CostServiceLinkPutRequest,
			success: CostServiceLink,
			error: [CloudCostPersistenceError, CostServiceLinkForbiddenError, CostServiceLinkLimitError],
		}),
	)
	.add(
		HttpApiEndpoint.delete("remove", "/:id", {
			params: { id: CostServiceLinkId },
			success: CostServiceLinkDeleteResponse,
			error: [CloudCostPersistenceError, CostServiceLinkForbiddenError, CostServiceLinkNotFoundError],
		}),
	)
	.prefix("/internal/cost/service-links")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, handlerChecks("integrations:manage")) {}
