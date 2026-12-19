import { McpInvalidInputError, McpUnavailableError, type McpToolRegistrar } from "./types"
import { Effect, Option, Schema, Array as Arr } from "effect"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { policyOutput, renderPolicy } from "../lib/error-notification-policy"
import { persistenceFailed } from "./error-issue-shared"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
import { AlertSeverity, ErrorNotificationPolicyUpsertRequest } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import {
	EarlyPromotionsPerDay,
	PROMOTION_MIN_OCCURRENCES,
} from "@maple/backend/services/errors/error-tick-persistence"

const EARLY = EarlyPromotionsPerDay.defaultValue()
const THRESHOLD = PROMOTION_MIN_OCCURRENCES

const decodePatch = Schema.decodeEffect(ErrorNotificationPolicyUpsertRequest)

export function registerUpdateErrorNotificationPolicyTool(server: McpToolRegistrar) {
	server.define({
		name: "update_error_notification_policy",
		title: "Update Error Notification Policy",
		description: `Configure the org-wide error notification policy: whether error incidents (first seen, regression, auto-resolve) are delivered to alert destinations, and which ones. Org admins and engineers only. Omit a field to leave it unchanged; get_error_notification_policy reads the current policy. A new error becomes an issue (and can notify) on its first occurrence while the org has opened fewer than ${EARLY} error issues in the last day, and after ${THRESHOLD} occurrences past that; min_occurrence_count cannot lower the ${THRESHOLD}.`,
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
			notify_on_first_seen: P.optionalFlag("Notify when a new error becomes an issue"),
			notify_on_regression: P.optionalFlag("Notify when a resolved issue re-occurs"),
			notify_on_resolve: P.optionalFlag(
				"Notify when an incident is auto-resolved after the silence window",
			),
			min_occurrence_count: P.optionalNumber(
				`Only notify when an incident opens with at least this many occurrences, checked once when it opens. Past the day's ${EARLY} early promotions new errors need ${THRESHOLD} to become an issue, so values of ${THRESHOLD} or less then only affect regressions`,
			),
			severity: P.optionalOneOf(AlertSeverity.literals, "Severity label carried on the notifications"),
		}),
		// Setting the same fields again changes nothing; omitted fields are left as they are.
		hints: { readOnly: false, destructive: false, idempotent: true },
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
				Effect.mapError(
					(error) =>
						new McpInvalidInputError({
							message: `Invalid notification policy: ${error.message}`,
							parameter: "min_occurrence_count",
						}),
				),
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
