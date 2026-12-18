/** Pure draft state and validation for the Error Tracking notification policy editor. */
import {
	AlertSeverity,
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationPolicyDocument,
	ErrorNotificationPolicyUpsertRequest,
	MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS,
	MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE,
} from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import { Array as Arr, Number as Num, Schema, String as Str } from "effect"

export const EnvironmentRouteDraft = Schema.Struct({
	id: Schema.String,
	environmentsText: Schema.String,
	destinationIds: Schema.Array(Schema.String),
})
export type EnvironmentRouteDraft = typeof EnvironmentRouteDraft.Type

export const ErrorNotificationDraft = Schema.Struct({
	enabled: Schema.Boolean,
	notifyOnFirstSeen: Schema.Boolean,
	notifyOnRegression: Schema.Boolean,
	notifyOnResolve: Schema.Boolean,
	minOccurrenceCountText: Schema.String,
	severity: AlertSeverity,
	destinationIds: Schema.Array(Schema.String),
	environmentRoutes: Schema.Array(EnvironmentRouteDraft),
})
export type ErrorNotificationDraft = typeof ErrorNotificationDraft.Type

export const draftOfNotificationPolicy = (
	policy: ErrorNotificationPolicyDocument,
): ErrorNotificationDraft => ({
	enabled: policy.enabled,
	notifyOnFirstSeen: policy.notifyOnFirstSeen,
	notifyOnRegression: policy.notifyOnRegression,
	notifyOnResolve: policy.notifyOnResolve,
	minOccurrenceCountText: String(policy.minOccurrenceCount),
	severity: policy.severity,
	destinationIds: [...policy.destinationIds],
	environmentRoutes: Arr.map(policy.environmentRoutes, (route, index) => ({
		id: `route-${Num.increment(index)}`,
		environmentsText: Arr.join(route.environments, ", "),
		destinationIds: [...route.destinationIds],
	})),
})

export const nextRouteId = (routes: ReadonlyArray<EnvironmentRouteDraft>): string => {
	const used = new Set(Arr.map(routes, (route) => route.id))
	let next = Num.increment(routes.length)
	while (used.has(`route-${next}`)) {
		next = Num.increment(next)
	}
	return `route-${next}`
}

export const parseEnvironmentNames = (text: string): ReadonlyArray<string> => {
	const seen = new Set<string>()
	const result: Array<string> = []
	for (const part of Str.split(",")(text)) {
		const trimmed = Str.trim(part)
		const key = Str.toLowerCase(trimmed)
		if (key === "" || seen.has(key)) continue
		seen.add(key)
		result.push(trimmed)
	}
	return result
}

const decodeDestinationIds = Schema.decodeUnknownSync(Schema.Array(AlertDestinationId))

export type NotificationDraftValidation =
	| { readonly _tag: "Valid"; readonly request: ErrorNotificationPolicyUpsertRequest }
	| { readonly _tag: "Invalid"; readonly message: string }

export const validateNotificationDraft = (draft: ErrorNotificationDraft): NotificationDraftValidation => {
	const trimmedCount = Str.trim(draft.minOccurrenceCountText)
	const parsedCount = Number(trimmedCount)
	if (trimmedCount === "" || !Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 100_000) {
		return {
			_tag: "Invalid",
			message: "Minimum occurrence count must be a whole number between 1 and 100,000.",
		}
	}

	const routes: Array<ErrorNotificationEnvironmentRoute> = []
	for (let index = 0; index < draft.environmentRoutes.length; index = Num.increment(index)) {
		const route = draft.environmentRoutes[index]
		if (route === undefined) continue
		const environments = parseEnvironmentNames(route.environmentsText)
		if (environments.length === 0) {
			return {
				_tag: "Invalid",
				message: `Environment route #${Num.increment(index)} needs at least one environment name.`,
			}
		}
		if (environments.length > MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE) {
			return {
				_tag: "Invalid",
				message: `Environment route #${Num.increment(index)} has too many environments (max ${MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE}).`,
			}
		}
		if (Arr.some(environments, (env) => env.length > MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS)) {
			return {
				_tag: "Invalid",
				message: `Environment names must be at most ${MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS} characters.`,
			}
		}
		routes.push(
			new ErrorNotificationEnvironmentRoute({
				environments,
				destinationIds: decodeDestinationIds(route.destinationIds),
			}),
		)
	}

	return {
		_tag: "Valid",
		request: new ErrorNotificationPolicyUpsertRequest({
			enabled: draft.enabled,
			destinationIds: decodeDestinationIds(draft.destinationIds),
			environmentRoutes: routes,
			notifyOnFirstSeen: draft.notifyOnFirstSeen,
			notifyOnRegression: draft.notifyOnRegression,
			notifyOnResolve: draft.notifyOnResolve,
			minOccurrenceCount: parsedCount,
			severity: draft.severity,
		}),
	}
}
