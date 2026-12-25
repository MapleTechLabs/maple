import { McpInvalidInputError, McpUnavailableError, type McpToolRegistrar } from "./types"
import { Effect, Option, Schema, Array as Arr } from "effect"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { policyOutput, renderPolicy } from "../lib/error-notification-policy"
import { persistenceFailed } from "./error-issue-shared"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { AlertSeverity, ErrorNotificationPolicyUpsertRequest } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import {
	EarlyPromotionsPerDay,
	PROMOTION_MIN_OCCURRENCES,
} from "@maple/backend-errors/error-tick-persistence"

const EARLY = EarlyPromotionsPerDay.defaultValue()
const THRESHOLD = PROMOTION_MIN_OCCURRENCES

const decodePatch = Schema.decodeEffect(ErrorNotificationPolicyUpsertRequest)

export function registerUpdateErrorNotificationPolicyTool(server: McpToolRegistrar) {
	server.define({
		name: "update_error_notification_policy",
		title: "Update Error Notification Policy",
		description: `Configure the org-wide error notification policy: whether error incidents (first seen, regression, auto-resolve) are delivered to alert destinations, which environments and services are in scope or excluded, and which destinations receive them. Org admins and engineers only. Omit a field to leave it unchanged; get_error_notification_policy reads the current policy. Scope filters (environments, exclude_environments, services, exclude_services) gate notifications before destination routing and support case-insensitive '*' wildcards (e.g. 'preview-*'). A new error becomes an issue (and can notify) on its first occurrence while the org has opened fewer than ${EARLY} error issues in the last day, and after ${THRESHOLD} occurrences past that; min_occurrence_count cannot lower the ${THRESHOLD}.`,
		parameters: Schema.Struct({
			enabled: P.optionalFlag("Enable notifications overall"),
			destination_ids: P.optionalResourceIdList(
				"alertDestination",
				"Default alert destinations (from list_alert_destinations) to deliver to, replacing the current ones. Used for all environments when environment_routes is empty, or as the fallback route for missing/unmatched environments. Pass [] to clear them",
			),
			environment_routes: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						environments: Schema.Array(Schema.String).annotate({
							description:
								"Deployment environment names to match (case-insensitive, e.g. ['qa'] or ['uat', 'prod'])",
						}),
						destination_ids: Schema.Array(Schema.String).annotate({
							description:
								"Alert destination UUIDs or REST ids (dest_...) for these environments; empty falls back to default destination_ids",
						}),
					}),
				).annotate({
					description:
						"Optional deployment-environment routing rules replacing the current ones. Pass [] to clear and use destination_ids for all environments",
				}),
			),
			environments: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					description:
						"Optional deployment.environment allowlist (case-insensitive, supports '*' wildcards, e.g. ['production']). When non-empty, only matching environments notify (missing environment is suppressed). Pass [] to clear and allow all environments",
				}),
			),
			exclude_environments: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					description:
						"Optional deployment.environment denylist (case-insensitive, supports '*' wildcards, e.g. ['qa', 'preview-*']). Applied after environments; matching environments never notify. Pass [] to clear",
				}),
			),
			services: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					description:
						"Optional service.name allowlist (case-insensitive, supports '*' wildcards, e.g. ['checkout-api']). When non-empty, only matching services notify. Pass [] to clear and allow all services",
				}),
			),
			exclude_services: Schema.optionalKey(
				Schema.Array(Schema.String).annotate({
					description:
						"Optional service.name denylist (case-insensitive, supports '*' wildcards, e.g. ['noisy-worker', 'cron-*']). Applied after services; matching services never notify. Pass [] to clear",
				}),
			),
			notify_on_first_seen: P.optionalFlag("Notify when a new error becomes an issue"),
			notify_on_regression: P.optionalFlag("Notify when a resolved issue re-occurs"),
			notify_on_resolve: P.optionalFlag(
				"Notify when an incident resolves, after the silence window or because its issue is marked done",
			),
			min_occurrence_count: P.optionalNumber(
				`Only notify when an incident opens with at least this many occurrences, checked once when it opens. Past the day's ${EARLY} early promotions new errors need ${THRESHOLD} to become an issue, so values of ${THRESHOLD} or less then only affect regressions`,
			),
			severity: P.optionalOneOf(AlertSeverity.literals, "Severity label carried on the notifications"),
		}),
		// Setting the same fields again changes nothing; omitted fields are left as they are.
		hints: { readOnly: false, destructive: false, idempotent: true },
		aliases: { service_names: "services", exclude_service_names: "exclude_services" },
		permission: "error_policy:manage",
		phrases: ["Updating the notification policy"],
		handler: Effect.fn("McpTool.updateErrorNotificationPolicy")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const policies = yield* ErrorPolicyService

			const destinationIds =
				params.destination_ids === undefined
					? undefined
					: yield* Effect.forEach(
							params.destination_ids,
							P.decodeResourceId("alertDestination", "destination_ids"),
						)

			const environmentRoutes =
				params.environment_routes === undefined
					? undefined
					: yield* Effect.forEach(params.environment_routes, (route) =>
							Effect.forEach(
								route.destination_ids,
								P.decodeResourceId("alertDestination", "environment_routes"),
							).pipe(
								Effect.map((ids) => ({
									environments: route.environments,
									destinationIds: ids,
								})),
							),
						)

			const patch = yield* decodePatch({
				...Option.match(Option.fromUndefinedOr(params.enabled), {
					onNone: () => undefined,
					onSome: (enabled) => ({ enabled }),
				}),
				...Option.match(Option.fromUndefinedOr(destinationIds), {
					onNone: () => undefined,
					onSome: (ids) => ({ destinationIds: ids }),
				}),
				...Option.match(Option.fromUndefinedOr(environmentRoutes), {
					onNone: () => undefined,
					onSome: (routes) => ({ environmentRoutes: routes }),
				}),
				...Option.match(Option.fromUndefinedOr(params.environments), {
					onNone: () => undefined,
					onSome: (environments) => ({ environments }),
				}),
				...Option.match(Option.fromUndefinedOr(params.exclude_environments), {
					onNone: () => undefined,
					onSome: (excludeEnvironments) => ({ excludeEnvironments }),
				}),
				...Option.match(Option.fromUndefinedOr(params.services), {
					onNone: () => undefined,
					onSome: (serviceNames) => ({ serviceNames }),
				}),
				...Option.match(Option.fromUndefinedOr(params.exclude_services), {
					onNone: () => undefined,
					onSome: (excludeServiceNames) => ({ excludeServiceNames }),
				}),
				...Option.match(Option.fromUndefinedOr(params.notify_on_first_seen), {
					onNone: () => undefined,
					onSome: (notifyOnFirstSeen) => ({ notifyOnFirstSeen }),
				}),
				...Option.match(Option.fromUndefinedOr(params.notify_on_regression), {
					onNone: () => undefined,
					onSome: (notifyOnRegression) => ({ notifyOnRegression }),
				}),
				...Option.match(Option.fromUndefinedOr(params.notify_on_resolve), {
					onNone: () => undefined,
					onSome: (notifyOnResolve) => ({ notifyOnResolve }),
				}),
				...Option.match(Option.fromUndefinedOr(params.min_occurrence_count), {
					onNone: () => undefined,
					onSome: (minOccurrenceCount) => ({ minOccurrenceCount }),
				}),
				...Option.match(Option.fromUndefinedOr(params.severity), {
					onNone: () => undefined,
					onSome: (severity) => ({ severity }),
				}),
			}).pipe(
				Effect.mapError((error) => {
					const parameter = error.message.includes("excludeEnvironments")
						? "exclude_environments"
						: error.message.includes("environmentRoutes")
							? "environment_routes"
							: error.message.includes("environments")
								? "environments"
								: error.message.includes("excludeServiceNames")
									? "exclude_services"
									: error.message.includes("serviceNames")
										? "services"
										: "min_occurrence_count"
					return new McpInvalidInputError({
						message: `Invalid notification policy: ${error.message}`,
						parameter,
					})
				}),
			)

			const policy = yield* policies
				.upsertNotificationPolicy(tenant.orgId, tenant.userId, tenant.permissions, patch)
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorForbiddenError": (error) =>
							Effect.fail(
								new McpUnavailableError({ message: error.message, capability: "org_admin" }),
							),
						"@maple/http/errors/ErrorPersistenceError": persistenceFailed(
							"update_error_notification_policy",
						),
						"@maple/http/errors/ErrorNotificationUnknownDestinationError": (error) =>
							Effect.fail(
								new McpInvalidInputError({
									message: `No alert destination ${Arr.join(
										Arr.map(
											error.destinationIds,
											(id) =>
												`${id} (${encodePublicId(PublicIdPrefixes.alertDestination, id)})`,
										),
										", ",
									)} in this org. list_alert_destinations lists them. Nothing was changed.`,
									parameter: "destination_ids",
								}),
							),
					}),
				)

			return yield* policyOutput(tenant.orgId, policy, "update_error_notification_policy")
		}),
		render: (output) => renderPolicy("Error notification policy updated", output),
	})
}
