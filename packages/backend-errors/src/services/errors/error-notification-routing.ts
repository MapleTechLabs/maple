import type { AlertDestinationId, ErrorNotificationEnvironmentRoute } from "@maple/domain/http"
import type { StoredErrorNotificationEnvironmentRoute } from "@maple/db/tables"
import { Array as Arr, Number as Num, Option, Order, String as Str } from "effect"
import { mergeVersions } from "./issue-versions"

export interface ErrorNotificationScope {
	readonly environments: ReadonlyArray<string>
	readonly excludeEnvironments: ReadonlyArray<string>
	readonly serviceNames: ReadonlyArray<string>
	readonly excludeServiceNames: ReadonlyArray<string>
}

export const EMPTY_ERROR_NOTIFICATION_SCOPE: ErrorNotificationScope = {
	environments: [],
	excludeEnvironments: [],
	serviceNames: [],
	excludeServiceNames: [],
}

export const hasAnyNotificationScope = (scope: ErrorNotificationScope): boolean =>
	scope.environments.length > 0 ||
	scope.excludeEnvironments.length > 0 ||
	scope.serviceNames.length > 0 ||
	scope.excludeServiceNames.length > 0

export interface ErrorEnvironmentObservation {
	readonly deploymentEnv: string
	/** Reporting service that emitted these occurrences (preserved across cross-service merges). */
	readonly serviceName?: string | undefined
	readonly count: number
	readonly serviceVersions: ReadonlyArray<string>
}

export interface ErrorNotificationTriggeringScope {
	readonly serviceName: string
	readonly deploymentEnv: string
}

export interface PlannedErrorNotification {
	readonly deploymentEnv: string | null
	readonly deliveryKey: string
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
	readonly count: number
}

export const normalizeEnvKey = (env: string): string => Str.toLowerCase(Str.trim(env))

/**
 * Clean user-supplied scope patterns before persisting: trim whitespace, drop blanks,
 * and deduplicate case-insensitively while preserving the first-seen casing.
 */
export const normalizeScopePatterns = (values: ReadonlyArray<string>): ReadonlyArray<string> => {
	const seen = new Set<string>()
	const result: Array<string> = []
	for (const raw of values) {
		const trimmed = Str.trim(raw)
		const key = Str.toLowerCase(trimmed)
		if (key === "" || seen.has(key)) continue
		seen.add(key)
		result.push(trimmed)
	}
	return result
}

/**
 * Case-insensitive whole-value glob matcher where `*` matches any run of characters
 * and everything else is literal. Linear-time segment scan so hostile patterns cannot backtrack.
 */
export const matchesScopePattern = (pattern: string, value: string): boolean => {
	const normalizedPattern = normalizeEnvKey(pattern)
	if (normalizedPattern === "") return false
	const normalizedValue = normalizeEnvKey(value)
	const segments = Str.split("*")(normalizedPattern)
	const first = segments[0] ?? ""
	const last = segments[Num.decrement(segments.length)] ?? ""
	if (segments.length === 1) return normalizedValue === first
	if (
		!Str.startsWith(first)(normalizedValue) ||
		normalizedValue.length < Num.sum(first.length, last.length)
	) {
		return false
	}
	const end = Num.subtract(normalizedValue.length, last.length)
	if (!Str.endsWith(last)(normalizedValue)) return false
	const middle = segments.slice(1, -1)
	const reached = Arr.reduce(middle, first.length as number | undefined, (at, segment) => {
		if (at === undefined) return undefined
		const found = Option.map(Str.indexOf(segment)(Str.slice(at)(normalizedValue)), (offset) =>
			Num.sum(at, offset),
		)
		return Option.isNone(found) || Num.sum(found.value, segment.length) > end
			? undefined
			: Num.sum(found.value, segment.length)
	})
	return reached !== undefined
}

/**
 * Whether `serviceName` is eligible to notify under `scope`.
 * - Empty `serviceNames` allows every service; non-empty requires a match (missing service fails closed).
 * - `excludeServiceNames` is applied afterwards and suppresses any matching service.
 */
export const matchesServiceScope = (
	serviceName: string,
	scope: Pick<ErrorNotificationScope, "serviceNames" | "excludeServiceNames">,
): boolean => {
	const key = normalizeEnvKey(serviceName)
	if (scope.serviceNames.length > 0) {
		if (key === "") return false
		if (!Arr.some(scope.serviceNames, (pattern) => matchesScopePattern(pattern, key))) return false
	}
	if (
		key !== "" &&
		scope.excludeServiceNames.length > 0 &&
		Arr.some(scope.excludeServiceNames, (pattern) => matchesScopePattern(pattern, key))
	) {
		return false
	}
	return true
}

/**
 * Whether `deploymentEnv` is eligible to notify under `scope`.
 * - Empty `environments` allows every environment (including missing/null); non-empty requires
 *   a matching environment (missing/null fails closed).
 * - `excludeEnvironments` is applied afterwards and suppresses any matching environment.
 */
export const matchesEnvironmentScope = (
	deploymentEnv: string | null,
	scope: Pick<ErrorNotificationScope, "environments" | "excludeEnvironments">,
): boolean => {
	const key = deploymentEnv === null ? "" : normalizeEnvKey(deploymentEnv)
	if (scope.environments.length > 0) {
		if (key === "") return false
		if (!Arr.some(scope.environments, (pattern) => matchesScopePattern(pattern, key))) return false
	}
	if (
		key !== "" &&
		scope.excludeEnvironments.length > 0 &&
		Arr.some(scope.excludeEnvironments, (pattern) => matchesScopePattern(pattern, key))
	) {
		return false
	}
	return true
}

/**
 * Clean user-supplied environment routes before persisting: trim environment names,
 * deduplicate environments case-insensitively within each route, and deduplicate destination IDs.
 */
export const normalizeEnvironmentRoutes = (
	routes: ReadonlyArray<ErrorNotificationEnvironmentRoute>,
): ReadonlyArray<StoredErrorNotificationEnvironmentRoute> =>
	Arr.filter(
		Arr.map(routes, (route) => {
			const seen = new Set<string>()
			const environments: Array<string> = []
			for (const raw of route.environments) {
				const trimmed = Str.trim(raw)
				const key = Str.toLowerCase(trimmed)
				if (key === "" || seen.has(key)) continue
				seen.add(key)
				environments.push(trimmed)
			}
			return {
				environments,
				destinationIds: Arr.dedupe(route.destinationIds),
			}
		}),
		(route) => route.environments.length > 0,
	)

/**
 * Merge environment observations across redirected/grouped fingerprints, coalescing
 * case-insensitive duplicates per `(deploymentEnv, serviceName)` and summing their
 * occurrence counts. Keeping distinct reporting services separate ensures cross-service
 * merges still apply service scoping to the reporting service rather than the surviving owner.
 */
export const mergeEnvironmentObservations = (
	left: ReadonlyArray<ErrorEnvironmentObservation>,
	right: ReadonlyArray<ErrorEnvironmentObservation>,
): ReadonlyArray<ErrorEnvironmentObservation> => {
	const merged = new Map<string, ErrorEnvironmentObservation>()
	for (const obs of [...left, ...right]) {
		const trimmedEnv = Str.trim(obs.deploymentEnv)
		const envKey = Str.toLowerCase(trimmedEnv)
		const trimmedService = Option.map(Option.fromUndefinedOr(obs.serviceName), Str.trim)
		const serviceKey = Option.match(trimmedService, {
			onNone: () => "",
			onSome: (service) => Str.toLowerCase(service),
		})
		const key = `${envKey}\u0000${serviceKey}`
		const prior = merged.get(key)
		merged.set(
			key,
			prior === undefined
				? {
						deploymentEnv: trimmedEnv,
						...Option.match(trimmedService, {
							onNone: () => undefined,
							onSome: (serviceName) => ({ serviceName }),
						}),
						count: obs.count,
						serviceVersions: mergeVersions([], obs.serviceVersions),
					}
				: {
						deploymentEnv: prior.deploymentEnv,
						...Option.match(Option.fromUndefinedOr(prior.serviceName), {
							onNone: () => undefined,
							onSome: (serviceName) => ({ serviceName }),
						}),
						count: Num.sum(prior.count, obs.count),
						serviceVersions: mergeVersions(prior.serviceVersions, obs.serviceVersions),
					},
		)
	}
	return Arr.map(
		Arr.sort(
			[...merged.entries()],
			Order.mapInput(Order.String, ([key]: readonly [string, ErrorEnvironmentObservation]) => key),
		),
		([, value]) => value,
	)
}

/**
 * Distinct `(serviceName, deploymentEnv)` pairs that opened an incident, stored so
 * auto-resolve notifications apply service and environment scoping to the reporting
 * service even after cross-service issue merges.
 */
export const extractTriggeringScopes = (
	observations: ReadonlyArray<ErrorEnvironmentObservation>,
	fallbackServiceName: string,
): ReadonlyArray<ErrorNotificationTriggeringScope> => {
	const merged = mergeEnvironmentObservations(observations, [])
	const source: ReadonlyArray<ErrorNotificationTriggeringScope> =
		merged.length === 0
			? [{ serviceName: Str.trim(fallbackServiceName), deploymentEnv: "" }]
			: Arr.map(merged, (obs) => ({
					serviceName: Str.trim(obs.serviceName ?? fallbackServiceName),
					deploymentEnv: Str.trim(obs.deploymentEnv),
				}))
	const seen = new Set<string>()
	const result: Array<ErrorNotificationTriggeringScope> = []
	for (const entry of source) {
		const key = `${Str.toLowerCase(entry.serviceName)}\u0000${Str.toLowerCase(entry.deploymentEnv)}`
		if (seen.has(key)) continue
		seen.add(key)
		result.push(entry)
	}
	return result
}

export const mergeTriggeringScopes = (
	left: ReadonlyArray<ErrorNotificationTriggeringScope>,
	right: ReadonlyArray<ErrorNotificationTriggeringScope>,
): ReadonlyArray<ErrorNotificationTriggeringScope> => {
	const seen = new Set<string>()
	const result: Array<ErrorNotificationTriggeringScope> = []
	for (const entry of [...left, ...right]) {
		const normalized: ErrorNotificationTriggeringScope = {
			serviceName: Str.trim(entry.serviceName),
			deploymentEnv: Str.trim(entry.deploymentEnv),
		}
		const key = `${Str.toLowerCase(normalized.serviceName)}\u0000${Str.toLowerCase(normalized.deploymentEnv)}`
		if (seen.has(key)) continue
		seen.add(key)
		result.push(normalized)
	}
	return result
}

/**
 * For a regression on a resolved issue, keep only the environments whose occurrences in the
 * triggering tick came from a build not already running when the issue was resolved.
 * Falls back to all observations if none carry a differentiating version (never drops an alert).
 */
export const filterRegressingEnvironments = (
	observations: ReadonlyArray<ErrorEnvironmentObservation>,
	resolvedVersions: ReadonlyArray<string>,
): ReadonlyArray<ErrorEnvironmentObservation> => {
	if (observations.length === 0) return []
	const regressing = Arr.filter(
		observations,
		(obs) =>
			obs.serviceVersions.length === 0 ||
			Arr.some(obs.serviceVersions, (version) => !resolvedVersions.includes(version)),
	)
	return regressing.length > 0 ? regressing : observations
}

/**
 * Resolve which destinations should receive a notification for `deploymentEnv`.
 * - No environment routes configured: always use `defaultDestinationIds`.
 * - Missing or unmatched environment: fall back to `defaultDestinationIds`.
 * - Matched environment (case-insensitive): union destinations across matching routes,
 *   falling back to `defaultDestinationIds` if matched routes specify no destinations.
 */
export const resolveNotificationDestinations = (
	deploymentEnv: string | null,
	defaultDestinationIds: ReadonlyArray<AlertDestinationId>,
	environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>,
): ReadonlyArray<AlertDestinationId> => {
	if (environmentRoutes.length === 0) return Arr.dedupe(defaultDestinationIds)
	const key = deploymentEnv === null ? "" : normalizeEnvKey(deploymentEnv)
	if (key === "") return Arr.dedupe(defaultDestinationIds)
	const matched = Arr.filter(environmentRoutes, (route) =>
		Arr.some(route.environments, (env) => normalizeEnvKey(env) === key),
	)
	if (matched.length === 0) return Arr.dedupe(defaultDestinationIds)
	const routed = Arr.dedupe(Arr.flatMap(matched, (route) => route.destinationIds))
	return routed.length > 0 ? routed : Arr.dedupe(defaultDestinationIds)
}

export const hasAnyPolicyDestinations = (
	defaultDestinationIds: ReadonlyArray<AlertDestinationId>,
	environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>,
): boolean =>
	defaultDestinationIds.length > 0 ||
	Arr.some(environmentRoutes, (route) => route.destinationIds.length > 0)

export const deliveryKeyForErrorNotification = (
	orgId: string,
	incidentId: string,
	kind: "open" | "resolve",
	deploymentEnv: string | null,
): string => {
	const base = `err:${orgId}:${incidentId}:${kind}`
	const key = deploymentEnv === null ? "" : normalizeEnvKey(deploymentEnv)
	return key === "" ? base : `${base}:env:${encodeURIComponent(key)}`
}

export const planOpenErrorNotifications = (input: {
	readonly orgId: string
	readonly incidentId: string
	readonly serviceName?: string | undefined
	readonly totalCount: number
	readonly observations: ReadonlyArray<ErrorEnvironmentObservation>
	readonly defaultDestinationIds: ReadonlyArray<AlertDestinationId>
	readonly environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>
	readonly scope?: ErrorNotificationScope | undefined
}): ReadonlyArray<PlannedErrorNotification> => {
	const scope = input.scope ?? EMPTY_ERROR_NOTIFICATION_SCOPE
	const merged = mergeEnvironmentObservations(input.observations, [])
	if (merged.length === 0) {
		if (input.serviceName !== undefined && !matchesServiceScope(input.serviceName, scope)) {
			return []
		}
		if (!matchesEnvironmentScope(null, scope)) return []
		const destinationIds = resolveNotificationDestinations(
			null,
			input.defaultDestinationIds,
			input.environmentRoutes,
		)
		return destinationIds.length === 0
			? []
			: [
					{
						deploymentEnv: null,
						deliveryKey: deliveryKeyForErrorNotification(
							input.orgId,
							input.incidentId,
							"open",
							null,
						),
						destinationIds,
						count: input.totalCount,
					},
				]
	}

	const observedSum = Num.sumAll(Arr.map(merged, (obs) => obs.count))
	// A candidate promoted after earlier below-threshold windows has an accumulated total
	// larger than this window's per-environment observations; report the accumulated total
	// so multi-env alerts do not display a count below the promotion threshold.
	const useTotalCount = observedSum < input.totalCount

	const inScopeObservations = Arr.filter(merged, (obs) => {
		const reportingService = obs.serviceName ?? input.serviceName
		if (reportingService !== undefined && !matchesServiceScope(reportingService, scope)) {
			return false
		}
		const deploymentEnv = obs.deploymentEnv === "" ? null : obs.deploymentEnv
		return matchesEnvironmentScope(deploymentEnv, scope)
	})
	if (inScopeObservations.length === 0) return []

	// Coalesce surviving in-scope observations by deployment environment so multiple
	// reporting services merged into one issue still send one alert per environment.
	const byEnv = new Map<string, { readonly deploymentEnv: string | null; readonly count: number }>()
	for (const obs of inScopeObservations) {
		const envKey = normalizeEnvKey(obs.deploymentEnv)
		const deploymentEnv = envKey === "" ? null : obs.deploymentEnv
		const prior = byEnv.get(envKey)
		byEnv.set(
			envKey,
			prior === undefined
				? { deploymentEnv, count: obs.count }
				: { deploymentEnv: prior.deploymentEnv, count: Num.sum(prior.count, obs.count) },
		)
	}
	const targets = Arr.map(
		Arr.sort(
			[...byEnv.entries()],
			Order.mapInput(
				Order.String,
				([key]: readonly [
					string,
					{ readonly deploymentEnv: string | null; readonly count: number },
				]) => key,
			),
		),
		([, bucket]) => ({
			deploymentEnv: bucket.deploymentEnv,
			count: useTotalCount ? input.totalCount : bucket.count,
		}),
	)

	return Arr.filter(
		Arr.map(targets, (target) => ({
			deploymentEnv: target.deploymentEnv,
			deliveryKey: deliveryKeyForErrorNotification(
				input.orgId,
				input.incidentId,
				"open",
				target.deploymentEnv,
			),
			destinationIds: resolveNotificationDestinations(
				target.deploymentEnv,
				input.defaultDestinationIds,
				input.environmentRoutes,
			),
			count: target.count,
		})),
		(planned) => planned.destinationIds.length > 0,
	)
}

export const planResolveErrorNotifications = (input: {
	readonly orgId: string
	readonly incidentId: string
	readonly serviceName?: string | undefined
	readonly totalCount: number
	readonly deploymentEnvs: ReadonlyArray<string>
	readonly triggeringScopes?: ReadonlyArray<ErrorNotificationTriggeringScope> | undefined
	readonly defaultDestinationIds: ReadonlyArray<AlertDestinationId>
	readonly environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>
	readonly scope?: ErrorNotificationScope | undefined
}): ReadonlyArray<PlannedErrorNotification> => {
	const scope = input.scope ?? EMPTY_ERROR_NOTIFICATION_SCOPE
	const targets: Array<string | null> = []
	const seen = new Set<string>()
	if (input.triggeringScopes !== undefined && input.triggeringScopes.length > 0) {
		for (const entry of input.triggeringScopes) {
			if (!matchesServiceScope(entry.serviceName, scope)) continue
			const trimmedEnv = Str.trim(entry.deploymentEnv)
			const deploymentEnv = trimmedEnv === "" ? null : trimmedEnv
			if (!matchesEnvironmentScope(deploymentEnv, scope)) continue
			const envKey = Str.toLowerCase(trimmedEnv)
			if (seen.has(envKey)) continue
			seen.add(envKey)
			targets.push(deploymentEnv)
		}
	} else {
		if (input.serviceName !== undefined && !matchesServiceScope(input.serviceName, scope)) {
			return []
		}
		const envs: Array<string | null> = []
		for (const raw of input.deploymentEnvs) {
			const trimmed = Str.trim(raw)
			const key = Str.toLowerCase(trimmed)
			if (seen.has(key)) continue
			seen.add(key)
			envs.push(trimmed === "" ? null : trimmed)
		}
		for (const env of envs.length === 0 ? [null] : envs) {
			if (matchesEnvironmentScope(env, scope)) targets.push(env)
		}
	}

	return Arr.filter(
		Arr.map(targets, (deploymentEnv) => ({
			deploymentEnv,
			deliveryKey: deliveryKeyForErrorNotification(
				input.orgId,
				input.incidentId,
				"resolve",
				deploymentEnv,
			),
			destinationIds: resolveNotificationDestinations(
				deploymentEnv,
				input.defaultDestinationIds,
				input.environmentRoutes,
			),
			count: input.totalCount,
		})),
		(planned) => planned.destinationIds.length > 0,
	)
}

/**
 * Formats the error notification title (`ruleName`), prefixing `[ENV]` when a deployment
 * environment is present (e.g. `[QA] TypeError in checkout-api`) and leaving it unchanged
 * when absent.
 */
export const formatErrorNotificationTitle = (input: {
	readonly exceptionType: string
	readonly serviceName: string
	readonly deploymentEnv?: string | null | undefined
}): string => {
	const base = `${input.exceptionType} in ${input.serviceName}`
	const key = input.deploymentEnv == null ? "" : normalizeEnvKey(input.deploymentEnv)
	return key === "" ? base : `[${Str.toUpperCase(key)}] ${base}`
}

export const formatErrorNotificationGroupKey = (input: {
	readonly serviceName: string
	readonly deploymentEnv?: string | null | undefined
}): string => {
	const key = input.deploymentEnv == null ? "" : normalizeEnvKey(input.deploymentEnv)
	return key === "" ? input.serviceName : `${input.serviceName} (${key})`
}

export const formatErrorNotificationDedupeKey = (input: {
	readonly orgId: string
	readonly issueId: string
	readonly deploymentEnv?: string | null | undefined
}): string => {
	const base = `error:${input.orgId}:${input.issueId}`
	const key = input.deploymentEnv == null ? "" : normalizeEnvKey(input.deploymentEnv)
	return key === "" ? base : `${base}:${key}`
}
