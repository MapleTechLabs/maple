import type { AlertDestinationId, ErrorNotificationEnvironmentRoute } from "@maple/domain/http"
import type { StoredErrorNotificationEnvironmentRoute } from "@maple/db/tables"
import { Array as Arr, Number as Num, Order, String as Str } from "effect"
import { mergeVersions } from "./issue-versions"

export interface ErrorEnvironmentObservation {
	readonly deploymentEnv: string
	readonly count: number
	readonly serviceVersions: ReadonlyArray<string>
}

export interface PlannedErrorNotification {
	readonly deploymentEnv: string | null
	readonly deliveryKey: string
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
	readonly count: number
}

export const normalizeEnvKey = (env: string): string => Str.toLowerCase(Str.trim(env))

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
 * case-insensitive duplicates and summing their occurrence counts.
 */
export const mergeEnvironmentObservations = (
	left: ReadonlyArray<ErrorEnvironmentObservation>,
	right: ReadonlyArray<ErrorEnvironmentObservation>,
): ReadonlyArray<ErrorEnvironmentObservation> => {
	const merged = new Map<string, ErrorEnvironmentObservation>()
	for (const obs of [...left, ...right]) {
		const trimmed = Str.trim(obs.deploymentEnv)
		const key = Str.toLowerCase(trimmed)
		const prior = merged.get(key)
		merged.set(
			key,
			prior === undefined
				? {
						deploymentEnv: trimmed,
						count: obs.count,
						serviceVersions: mergeVersions([], obs.serviceVersions),
					}
				: {
						deploymentEnv: prior.deploymentEnv,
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
	readonly totalCount: number
	readonly observations: ReadonlyArray<ErrorEnvironmentObservation>
	readonly defaultDestinationIds: ReadonlyArray<AlertDestinationId>
	readonly environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>
}): ReadonlyArray<PlannedErrorNotification> => {
	const merged = mergeEnvironmentObservations(input.observations, [])
	const [single] = merged
	const observedSum = Num.sumAll(Arr.map(merged, (obs) => obs.count))
	// A candidate promoted after earlier below-threshold windows has an accumulated total
	// larger than this window's per-environment observations; report the accumulated total
	// so multi-env alerts do not display a count below the promotion threshold.
	const useTotalCount = observedSum < input.totalCount
	const targets: ReadonlyArray<{ readonly deploymentEnv: string | null; readonly count: number }> =
		single === undefined
			? [{ deploymentEnv: null, count: input.totalCount }]
			: merged.length === 1
				? [
						{
							deploymentEnv: single.deploymentEnv === "" ? null : single.deploymentEnv,
							count: input.totalCount,
						},
					]
				: Arr.map(merged, (obs) => ({
						deploymentEnv: obs.deploymentEnv === "" ? null : obs.deploymentEnv,
						count: useTotalCount ? input.totalCount : obs.count,
					}))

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
	readonly totalCount: number
	readonly deploymentEnvs: ReadonlyArray<string>
	readonly defaultDestinationIds: ReadonlyArray<AlertDestinationId>
	readonly environmentRoutes: ReadonlyArray<ErrorNotificationEnvironmentRoute>
}): ReadonlyArray<PlannedErrorNotification> => {
	const seen = new Set<string>()
	const envs: Array<string | null> = []
	for (const raw of input.deploymentEnvs) {
		const trimmed = Str.trim(raw)
		const key = Str.toLowerCase(trimmed)
		if (seen.has(key)) continue
		seen.add(key)
		envs.push(trimmed === "" ? null : trimmed)
	}
	const targets: ReadonlyArray<string | null> = envs.length === 0 ? [null] : envs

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
