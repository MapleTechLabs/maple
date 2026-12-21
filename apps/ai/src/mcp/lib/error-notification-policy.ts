/**
 * The error notification policy as the get and update tools report it: destinations joined to
 * their names, both id forms, and the occurrence count a new error's first notification waits for.
 */
import { Number as Num, Effect, Option, Array as Arr } from "effect"
import type { AlertDestinationId, ErrorNotificationPolicyDocument, OrgId } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import type { ErrorNotificationPolicyOutput } from "@maple/domain/mcp-outputs"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import {
	EarlyPromotionsPerDay,
	PROMOTION_MIN_OCCURRENCES,
} from "@maple/backend-errors/error-tick-persistence"
import { doc, type ToolDoc } from "./tool-doc"

type PolicyOutput = typeof ErrorNotificationPolicyOutput.Type

export const policyOutput = Effect.fn("McpTool.errorNotificationPolicyOutput")(function* (
	orgId: OrgId,
	policy: ErrorNotificationPolicyDocument,
	tool: string,
) {
	const alerts = yield* AlertDestinationsService
	// Names are a convenience: a failed lookup must not turn an already saved write into a failure.
	const lookup = yield* alerts.listDestinations(orgId).pipe(
		Effect.map((result) => result.destinations),
		Effect.tapError((error) =>
			Effect.logWarning("Alert destination lookup failed").pipe(
				Effect.annotateLogs({ tool, error: error._tag }),
			),
		),
		Effect.option,
	)
	const byId = new Map(
		Arr.map(
			Option.getOrElse(lookup, () => []),
			(d) => [d.id, d],
		),
	)
	const mapDestination = (id: AlertDestinationId) => {
		const found = byId.get(id)
		return {
			id,
			publicId: encodePublicId(PublicIdPrefixes.alertDestination, id),
			name: found?.name ?? null,
			type: found?.type ?? null,
			enabled: found?.enabled ?? false,
		}
	}
	const output: PolicyOutput = {
		enabled: policy.enabled,
		destinationIds: policy.destinationIds,
		...(Option.isNone(lookup) ? { destinationNamesUnavailable: true } : undefined),
		destinations: Arr.map(policy.destinationIds, mapDestination),
		environmentRoutes: Arr.map(policy.environmentRoutes, (route) => ({
			environments: route.environments,
			destinationIds: route.destinationIds,
			destinations: Arr.map(route.destinationIds, mapDestination),
		})),
		environments: policy.environments,
		excludeEnvironments: policy.excludeEnvironments,
		serviceNames: policy.serviceNames,
		excludeServiceNames: policy.excludeServiceNames,
		notifyOnFirstSeen: policy.notifyOnFirstSeen,
		notifyOnRegression: policy.notifyOnRegression,
		notifyOnResolve: policy.notifyOnResolve,
		minOccurrenceCount: policy.minOccurrenceCount,
		firstNotificationThreshold: policy.minOccurrenceCount,
		severity: policy.severity,
		updatedAt: policy.updatedAt,
		updatedBy: policy.updatedBy,
	}
	return output
})

const yesNo = (value: boolean): string => (value ? "yes" : "no")

const destinationLabel = (d: PolicyOutput["destinations"][number], namesUnavailable: boolean): string =>
	d.name === null
		? `${d.id} / ${d.publicId} (${namesUnavailable ? "name unavailable" : "deleted: delivers nothing"})`
		: `${d.name} (${d.type}${d.enabled ? "" : ", disabled"}): ${d.id} / ${d.publicId}`

/** The policy as a field list, with what min_occurrence_count does and does not control. */
export const renderPolicy = (title: string, output: PolicyOutput): ToolDoc => ({
	title,
	blocks: [
		doc.fields([
			["Enabled", yesNo(output.enabled)],
			[
				"Destinations",
				output.destinations.length === 0
					? "none: nothing is delivered"
					: Arr.join(
							Arr.map(output.destinations, (d) =>
								destinationLabel(d, output.destinationNamesUnavailable === true),
							),
							"; ",
						),
			],
			[
				"Environment routes",
				output.environmentRoutes.length === 0
					? "none (default destinations apply to all environments)"
					: Arr.join(
							Arr.map(output.environmentRoutes, (route) => {
								const dests =
									route.destinations.length === 0
										? "default destinations"
										: Arr.join(
												Arr.map(route.destinations, (d) =>
													destinationLabel(
														d,
														output.destinationNamesUnavailable === true,
													),
												),
												", ",
											)
								return `${Arr.join(route.environments, ", ")} -> ${dests}`
							}),
							"; ",
						),
			],
			[
				"Environment scope",
				output.environments.length === 0 ? "all environments" : Arr.join(output.environments, ", "),
			],
			[
				"Excluded environments",
				output.excludeEnvironments.length === 0 ? "none" : Arr.join(output.excludeEnvironments, ", "),
			],
			[
				"Service scope",
				output.serviceNames.length === 0 ? "all services" : Arr.join(output.serviceNames, ", "),
			],
			[
				"Excluded services",
				output.excludeServiceNames.length === 0 ? "none" : Arr.join(output.excludeServiceNames, ", "),
			],
			["First seen", yesNo(output.notifyOnFirstSeen)],
			["Regression", yesNo(output.notifyOnRegression)],
			["Resolve", yesNo(output.notifyOnResolve)],
			["Min occurrence count", output.minOccurrenceCount],
			["Severity", output.severity],
			[
				"Last changed",
				output.updatedBy === "system"
					? "never (defaults)"
					: `${output.updatedAt} by ${output.updatedBy}`,
			],
		]),
		doc.text(
			`A new error becomes an issue on its first occurrence while the org has opened fewer than ${EarlyPromotionsPerDay.defaultValue()} error issues in the last day; past that, only after ${PROMOTION_MIN_OCCURRENCES} occurrences, whatever this policy says. min_occurrence_count is checked once, against the occurrences an incident opens with: a first-seen notification needs at least ${output.firstNotificationThreshold} (at least ${Num.ReducerMax.combine(PROMOTION_MIN_OCCURRENCES, output.firstNotificationThreshold)} once the day's early promotions are spent), and an incident that opens with fewer sends none (later occurrences do not send it). For a regression the count applies as set.`,
		),
	],
})
