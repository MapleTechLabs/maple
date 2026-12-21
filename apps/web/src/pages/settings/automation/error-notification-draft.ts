/** Pure draft state and validation for the Error Tracking notification policy editor. */
import {
	AlertSeverity,
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationPolicyDocument,
	ErrorNotificationPolicyUpsertRequest,
	MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS,
	MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE,
	MAX_ERROR_NOTIFICATION_SCOPE_ITEMS,
	MAX_ERROR_NOTIFICATION_SCOPE_PATTERN_CHARS,
} from "@maple/domain/http"
import { AlertDestinationId } from "@maple/primitives"
import { Array as Arr, Number as Num, Option, Schema, String as Str } from "effect"

export type ScopeFieldKey = "environments" | "excludeEnvironments" | "serviceNames" | "excludeServiceNames"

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
	environmentsText: Schema.String,
	excludeEnvironmentsText: Schema.String,
	serviceNamesText: Schema.String,
	excludeServiceNamesText: Schema.String,
	/** Scope fields the user has edited; untouched lists are omitted from the save patch. */
	dirtyScopeFields: Schema.Array(
		Schema.Literals(["environments", "excludeEnvironments", "serviceNames", "excludeServiceNames"]),
	),
})
export type ErrorNotificationDraft = typeof ErrorNotificationDraft.Type

/** Escape literal commas and backslashes so saved patterns round-trip through comma-separated inputs. */
export const formatScopePatterns = (patterns: ReadonlyArray<string>): string =>
	Arr.join(
		Arr.map(patterns, (pattern) => Str.replace(/,/g, "\\,")(Str.replace(/\\/g, "\\\\")(pattern))),
		", ",
	)

/** Parse comma-separated scope patterns, unescaping `\,` and `\\` before trimming and deduplicating. */
export const parseScopePatterns = (text: string): ReadonlyArray<string> => {
	const parts: Array<string> = []
	const chars: Array<string> = []
	let escaped = false
	for (const ch of text) {
		if (escaped) {
			if (ch === "," || ch === "\\") {
				chars.push(ch)
			} else {
				chars.push("\\", ch)
			}
			escaped = false
		} else if (ch === "\\") {
			escaped = true
		} else if (ch === ",") {
			parts.push(Arr.join(chars, ""))
			chars.length = 0
		} else {
			chars.push(ch)
		}
	}
	if (escaped) chars.push("\\")
	parts.push(Arr.join(chars, ""))

	const seen = new Set<string>()
	const result: Array<string> = []
	for (const part of parts) {
		const trimmed = Str.trim(part)
		const key = Str.toLowerCase(trimmed)
		if (key === "" || seen.has(key)) continue
		seen.add(key)
		result.push(trimmed)
	}
	return result
}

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
	environmentsText: formatScopePatterns(policy.environments),
	excludeEnvironmentsText: formatScopePatterns(policy.excludeEnvironments),
	serviceNamesText: formatScopePatterns(policy.serviceNames),
	excludeServiceNamesText: formatScopePatterns(policy.excludeServiceNames),
	dirtyScopeFields: [],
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
	| {
			readonly _tag: "Invalid"
			readonly message: string
			readonly routeId?: string | undefined
			readonly field?: ScopeFieldKey | undefined
	  }

const validateScopeList = (
	field: ScopeFieldKey,
	label: string,
	text: string,
):
	| { readonly _tag: "Ok"; readonly values: ReadonlyArray<string> }
	| { readonly _tag: "Invalid"; readonly message: string; readonly field: ScopeFieldKey } => {
	const values = parseScopePatterns(text)
	if (values.length > MAX_ERROR_NOTIFICATION_SCOPE_ITEMS) {
		return {
			_tag: "Invalid",
			message: `${label} has too many entries (max ${MAX_ERROR_NOTIFICATION_SCOPE_ITEMS}).`,
			field,
		}
	}
	if (Arr.some(values, (entry) => entry.length > MAX_ERROR_NOTIFICATION_SCOPE_PATTERN_CHARS)) {
		return {
			_tag: "Invalid",
			message: `${label} has an entry longer than ${MAX_ERROR_NOTIFICATION_SCOPE_PATTERN_CHARS} characters.`,
			field,
		}
	}
	return { _tag: "Ok", values }
}

export const validateNotificationDraft = (draft: ErrorNotificationDraft): NotificationDraftValidation => {
	const trimmedCount = Str.trim(draft.minOccurrenceCountText)
	const parsedCount = Number(trimmedCount)
	if (trimmedCount === "" || !Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 100_000) {
		return {
			_tag: "Invalid",
			message: "Minimum occurrence count must be a whole number between 1 and 100,000.",
		}
	}

	const isDirty = (field: ScopeFieldKey) => draft.dirtyScopeFields.includes(field)
	const environmentsCheck = isDirty("environments")
		? validateScopeList("environments", "Only environments", draft.environmentsText)
		: undefined
	if (environmentsCheck?._tag === "Invalid") return environmentsCheck
	const excludeEnvironmentsCheck = isDirty("excludeEnvironments")
		? validateScopeList("excludeEnvironments", "Exclude environments", draft.excludeEnvironmentsText)
		: undefined
	if (excludeEnvironmentsCheck?._tag === "Invalid") return excludeEnvironmentsCheck
	const serviceNamesCheck = isDirty("serviceNames")
		? validateScopeList("serviceNames", "Only services", draft.serviceNamesText)
		: undefined
	if (serviceNamesCheck?._tag === "Invalid") return serviceNamesCheck
	const excludeServiceNamesCheck = isDirty("excludeServiceNames")
		? validateScopeList("excludeServiceNames", "Exclude services", draft.excludeServiceNamesText)
		: undefined
	if (excludeServiceNamesCheck?._tag === "Invalid") return excludeServiceNamesCheck

	const routes: Array<ErrorNotificationEnvironmentRoute> = []
	for (const route of draft.environmentRoutes) {
		const environments = parseEnvironmentNames(route.environmentsText)
		if (environments.length === 0) {
			return {
				_tag: "Invalid",
				message: "This environment route needs at least one environment name.",
				routeId: route.id,
			}
		}
		const label = Arr.join(environments, ", ")
		if (environments.length > MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE) {
			return {
				_tag: "Invalid",
				message: `Environment route "${label}" has too many environments (max ${MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE}).`,
				routeId: route.id,
			}
		}
		if (Arr.some(environments, (env) => env.length > MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS)) {
			return {
				_tag: "Invalid",
				message: `Environment route "${label}" has a name longer than ${MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS} characters.`,
				routeId: route.id,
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
			...Option.match(Option.fromUndefinedOr(environmentsCheck), {
				onNone: () => undefined,
				onSome: (check) => ({ environments: check.values }),
			}),
			...Option.match(Option.fromUndefinedOr(excludeEnvironmentsCheck), {
				onNone: () => undefined,
				onSome: (check) => ({ excludeEnvironments: check.values }),
			}),
			...Option.match(Option.fromUndefinedOr(serviceNamesCheck), {
				onNone: () => undefined,
				onSome: (check) => ({ serviceNames: check.values }),
			}),
			...Option.match(Option.fromUndefinedOr(excludeServiceNamesCheck), {
				onNone: () => undefined,
				onSome: (check) => ({ excludeServiceNames: check.values }),
			}),
			notifyOnFirstSeen: draft.notifyOnFirstSeen,
			notifyOnRegression: draft.notifyOnRegression,
			notifyOnResolve: draft.notifyOnResolve,
			minOccurrenceCount: parsedCount,
			severity: draft.severity,
		}),
	}
}
