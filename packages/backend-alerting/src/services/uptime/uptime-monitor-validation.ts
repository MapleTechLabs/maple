import {
	UNGROUPED_GROUP_KEY,
	UptimeMonitorNotFoundError,
	UptimeMonitorValidationError,
} from "@maple/domain/http"
import { UptimeIntervalSeconds, type UptimeMonitorId, type UptimeMonitorKind } from "@maple/primitives"
import {
	heartbeatDeadline,
	headersProblem,
	multiStepConfigProblem,
	variablesIn,
	UPTIME_CERTIFICATE_GROUP_KEY,
	UPTIME_REDACTED_HEADER_VALUE,
	StoredUptimeMonitorConfig,
	UptimeMonitorConfig,
} from "@maple/domain/uptime"
import { urlHoldsRedaction } from "@maple/domain/url-redaction"
import {
	Array as Arr,
	Clock,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { isPrivateAddress, validateExternalUrl } from "@maple/safe-fetch"

export const DEFAULT_INTERVAL_SECONDS = UptimeIntervalSeconds.make(60)
export const DEFAULT_FAILURES_TO_DOWN = 2
const MAX_FAILURES_TO_DOWN = 10
const HOST_PATTERN = /^[A-Za-z0-9.:-]+$/u
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/u

export const invalid = (message: string) => new UptimeMonitorValidationError({ message })

export const notFound = (monitorId: UptimeMonitorId) =>
	new UptimeMonitorNotFoundError({ monitorId, message: "Uptime monitor not found" })

const validateUrl = (url: string) =>
	validateExternalUrl(url).pipe(
		Effect.asVoid,
		Effect.mapError((error) => invalid(error.message)),
	)

/** A TCP/DNS host: a public name or IP, judged like a URL host. */
const validateHost = (host: string) => {
	const bare = Str.replace(/^\[|\]$/gu, "")(Str.trim(host))
	if (!HOST_PATTERN.test(bare))
		return Effect.fail(invalid(`'${host}' is not a valid hostname or IP address`))
	const isIp = Str.includes(":")(bare) || IPV4_PATTERN.test(bare)
	if (isIp && isPrivateAddress(bare)) {
		return Effect.fail(invalid(`Host '${host}' is not allowed (loopback, private, or metadata range)`))
	}
	return validateUrl(`http://${Str.includes(":")(bare) ? `[${bare}]` : bare}/`)
}

export const decodeConfig = Schema.decodeUnknownEffect(UptimeMonitorConfig)
/** A row's config: read without the size limits, which a monitor saved before them may exceed. */
export const decodeStoredConfig = Schema.decodeUnknownEffect(StoredUptimeMonitorConfig)

/**
 * A URL read back from a response that hid its query values would save the marker as the value.
 * Unlike a header or a body it is refused, not restored: the stored URL may no longer be this one.
 */
const refuseRedactedUrl = (url: string) =>
	urlHoldsRedaction(url, UPTIME_REDACTED_HEADER_VALUE)
		? Effect.fail(
				invalid(
					`The URL holds a hidden value (${UPTIME_REDACTED_HEADER_VALUE}). Send the real value, or leave the config out of the update.`,
				),
			)
		: Effect.void

/** The config as stored: schema checks, the kind it belongs to, and hosts Maple may reach. */
export const validateConfig = Effect.fnUntraced(function* (
	kind: UptimeMonitorKind,
	raw: UptimeMonitorConfig,
) {
	const config = yield* decodeConfig(raw).pipe(
		Effect.mapError((error) => invalid(`Invalid config: ${error.message}`)),
	)
	if (config._tag !== kind)
		return yield* invalid(`config.type '${config._tag}' does not match kind '${kind}'`)
	switch (config._tag) {
		case "http": {
			if (config.body !== undefined && config.method !== "POST") {
				return yield* invalid("A request body needs the POST method")
			}
			const headerIssue = headersProblem(config.headers)
			if (headerIssue !== null) return yield* invalid(headerIssue)
			yield* refuseRedactedUrl(config.url)
			yield* validateUrl(config.url)
			break
		}
		case "tcp":
			yield* validateHost(config.host)
			break
		case "dns":
			yield* validateHost(config.hostname)
			break
		case "multistep": {
			const problem =
				multiStepConfigProblem(config) ??
				Option.getOrNull(
					Arr.findFirst(
						Arr.map(config.steps, (step, index) => {
							// A {{name}} is checked once filled in; the literal around it must already be sendable.
							const literal = Rec.map(step.headers, (value) =>
								Str.replace(/\{\{[^}]*\}\}/gu, "")(value),
							)
							const issue = headersProblem(literal)
							return issue === null
								? null
								: `Step ${Num.increment(index)} (${step.name}): ${issue}`
						}),
						(issue): issue is string => issue !== null,
					),
				)
			if (problem !== null) return yield* invalid(problem)
			yield* Effect.forEach(config.steps, (step) => refuseRedactedUrl(step.url), { discard: true })
			// A URL built from a variable is checked when it is sent; the scraper refuses private hosts then.
			yield* Effect.forEach(
				Arr.filter(config.steps, (step) => variablesIn(step.url).length === 0),
				(step) => validateUrl(step.url),
				{ discard: true },
			)
			break
		}
		case "heartbeat":
			// The alert evaluator computes deadlines from this schedule, so it must have a next run.
			if (config.schedule._tag === "cron") {
				const nowMs = yield* Clock.currentTimeMillis
				if (Option.isNone(heartbeatDeadline(config, nowMs))) {
					return yield* invalid(
						`'${config.schedule.expression}' in ${config.schedule.timezone} is not a valid cron schedule, or never runs`,
					)
				}
			}
			break
	}
	return config
})

/** The alert groups a monitor's rule reserves: a service of that name would share its incidents. */
const RESERVED_SERVICE_NAMES: ReadonlySet<string> = new Set([
	UNGROUPED_GROUP_KEY,
	UPTIME_CERTIFICATE_GROUP_KEY,
])

export const validateServiceName = (serviceName: string | null) =>
	serviceName !== null && RESERVED_SERVICE_NAMES.has(serviceName)
		? Effect.fail(invalid(`'${serviceName}' is reserved and cannot name a service`))
		: Effect.succeed(serviceName)

export const validateName = (name: string) => {
	const trimmed = Str.trim(name)
	return trimmed.length === 0 ? Effect.fail(invalid("Name is required")) : Effect.succeed(trimmed)
}

export const validateFailuresToDown = (value: number) =>
	Number.isInteger(value) && value >= 1 && value <= MAX_FAILURES_TO_DOWN
		? Effect.succeed(value)
		: Effect.fail(invalid(`failures_to_down must be an integer between 1 and ${MAX_FAILURES_TO_DOWN}`))

/** One header map's `[redacted]` values taken back from `stored`; a name with none stored is refused. */
const keepRedactedIn = (
	stored: Readonly<Record<string, string>>,
	next: Readonly<Record<string, string>>,
): Effect.Effect<Record<string, string>, UptimeMonitorValidationError> => {
	const entries = Rec.toEntries(next)
	const orphan = Arr.findFirst(
		entries,
		([name, value]) => value === UPTIME_REDACTED_HEADER_VALUE && stored[name] === undefined,
	)
	if (Option.isSome(orphan)) {
		return Effect.fail(
			invalid(`Header ${orphan.value[0]} has no stored value to keep; send its real value`),
		)
	}
	return Effect.succeed(
		Rec.fromEntries(
			Arr.map(entries, ([name, value]) => [
				name,
				value === UPTIME_REDACTED_HEADER_VALUE ? (stored[name] ?? value) : value,
			]),
		),
	)
}

/** A `[redacted]` body takes the stored body back; with none stored it is refused. */
const keepRedactedBody = (stored: string | undefined, next: string | undefined, label: string) => {
	if (next !== UPTIME_REDACTED_HEADER_VALUE) return Effect.succeed(next)
	return stored === undefined
		? Effect.fail(invalid(`${label} has no stored body to keep; send the real body`))
		: Effect.succeed(stored)
}

const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : url)

/** An update's `[redacted]` header values and bodies take the stored value back; one with none stored is refused. */
export const keepRedacted = (current: UptimeMonitorConfig, next: UptimeMonitorConfig) => {
	if (next._tag === "multistep") {
		const storedSteps = current._tag === "multistep" ? current.steps : []
		// A stored value goes back only to the step it was entered for: the same name at the same
		// literal origin, wherever the step now sits. A host built from a variable keeps nothing.
		return Effect.map(
			Effect.forEach(next.steps, (step, index) => {
				const origin = originOf(step.url)
				const stored = Str.includes("{{")(origin)
					? undefined
					: Arr.findFirst(
							storedSteps,
							(candidate) => candidate.name === step.name && originOf(candidate.url) === origin,
						).pipe(Option.getOrUndefined)
				return Effect.all({
					headers: keepRedactedIn(stored?.headers ?? {}, step.headers),
					body: keepRedactedBody(
						stored?.body,
						step.body,
						`Step ${Num.increment(index)} (${step.name})`,
					),
				}).pipe(
					Effect.map(({ headers, body }) => ({
						...step,
						headers,
						...Option.match(Option.fromUndefinedOr(body), {
							onNone: () => undefined,
							onSome: (body) => ({ body }),
						}),
					})),
				)
			}),
			(steps) => ({ ...next, steps }),
		)
	}
	if (next._tag !== "http") return Effect.succeed(next)
	const stored = current._tag === "http" ? current : undefined
	return Effect.all({
		headers: keepRedactedIn(stored?.headers ?? {}, next.headers),
		body: keepRedactedBody(stored?.body, next.body, "The request"),
	}).pipe(
		Effect.map(({ headers, body }) => ({
			...next,
			headers,
			...Option.match(Option.fromUndefinedOr(body), {
				onNone: () => undefined,
				onSome: (body) => ({ body }),
			}),
		})),
	)
}

const keepsRedacted = (headers: Readonly<Record<string, string>>) =>
	Arr.some(Rec.values(headers), (value) => value === UPTIME_REDACTED_HEADER_VALUE)

/** A stored header value or body goes only to the origin it was entered for; a new origin needs them re-entered. */
export const refuseRedactedForNewOrigin = (current: UptimeMonitorConfig, next: UptimeMonitorConfig) =>
	current._tag === "http" &&
	next._tag === "http" &&
	originOf(next.url) !== originOf(current.url) &&
	(keepsRedacted(next.headers) || next.body === UPTIME_REDACTED_HEADER_VALUE)
		? Effect.fail(
				invalid(
					"The URL now points at a different origin; re-enter the header values and the body instead of keeping the hidden ones",
				),
			)
		: Effect.void
