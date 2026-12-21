import { Number as Num, pipe, Array as Arr, String as Str } from "effect"
import type { AuditAffectedEntity } from "@maple/domain/setup-audit"
import type { AuditEvaluation, WarehouseAuditInputs } from "./types"

/** How many affected entities a single finding carries; the rest are counted, not listed. */
export const AUDIT_AFFECTED_LIMIT = 20

/** Max characters of a provider error quoted into a finding, ellipsis included. */
const ERROR_EXCERPT_LIMIT = 160

/** Max characters of a log message or attribute value quoted into a finding, ellipsis included. */
const QUOTE_LIMIT = 80
/** A whole 24+ character run of token characters holding both a digit and a letter. */
const OPAQUE_RUN =
	/(?<![A-Za-z0-9+/_=.-])(?=[A-Za-z0-9+/_=.-]*\d)(?=[A-Za-z0-9+/_=.-]*[A-Za-z])[A-Za-z0-9+/_=.-]{24,}/g
/**
 * `<key>=<value>` where the key ends in a secret word, also as an identifier suffix (`refresh_token`,
 * `client_secret`). Plural `tokens` is a count (`output_tokens=40`), so only singular `token` counts.
 */
const SECRET_ASSIGNMENT =
	/(?<![A-Za-z0-9])([A-Za-z0-9_-]*?(?:passwords?|passwd|pwd|secrets?|token|api[_-]?keys?|credentials?))(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi
/** An authorization header value, scheme and credential both (`Basic dXNlcjpw`). */
const AUTHORIZATION = /\b((?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?:[A-Za-z]+\s+)?[^\s"',;&]+/gi
const BEARER = /\bbearer\s+[^\s"',;&]+/gi
const URL_CREDENTIALS = /\/\/[^/\s:@]+:[^/\s@]+@/g

export const PASS: AuditEvaluation = { status: "pass" }

export const fail = (detail: string, affected: ReadonlyArray<AuditAffectedEntity> = []): AuditEvaluation => ({
	status: "fail",
	detail,
	affected: affected.slice(0, AUDIT_AFFECTED_LIMIT),
	affectedCount: affected.length,
})

export const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
	`${count} ${count === 1 ? singular : pluralForm}`

/**
 * Subject-verb agreement for finding sentences, which always lead with a count. Without it every
 * multi-item finding reads as "3 services emits …".
 */
export const conj = (count: number, singular: string, pluralForm: string) =>
	count === 1 ? singular : pluralForm

export const formatAgo = (ms: number): string => {
	const minutes = Math.floor(Num.divideUnsafe(ms, 60_000))
	if (minutes < 60) return plural(Num.ReducerMax.combine(minutes, 1), "minute")
	const hours = Math.floor(Num.divideUnsafe(minutes, 60))
	if (hours < 48) return plural(hours, "hour")
	return plural(Math.floor(Num.divideUnsafe(hours, 24)), "day")
}

/** `raw` with credentials and long opaque runs masked and whitespace collapsed, uncapped. */
export function maskSecrets(raw: string): string {
	return pipe(
		Str.trim(raw),
		Str.replace(URL_CREDENTIALS, "//[redacted]@"),
		Str.replace(AUTHORIZATION, "$1$2[redacted]"),
		Str.replace(BEARER, "Bearer [redacted]"),
		Str.replace(SECRET_ASSIGNMENT, "$1$2[redacted]"),
		Str.replace(OPAQUE_RUN, "[redacted]"),
		Str.replace(/\s+/g, " "),
	)
}

/** A stored provider error with credentials masked, truncated so one message can't dominate the report. */
export const briefError = (message: string): string => {
	const masked = maskSecrets(message)
	return masked.length > ERROR_EXCERPT_LIMIT
		? `${Str.slice(0, Num.decrement(ERROR_EXCERPT_LIMIT))(masked)}…`
		: masked
}

/**
 * A log line or attribute value made safe to quote: credentials and long opaque runs (keys, JWTs,
 * hashes) are masked, then the result is capped. Long runs of plain words are kept.
 */
export const quoteSafely = (raw: string): string => {
	const masked = maskSecrets(raw)
	return masked.length > QUOTE_LIMIT ? `${Str.slice(0, Num.decrement(QUOTE_LIMIT))(masked)}…` : masked
}

export const percent = (numerator: number, denominator: number): string =>
	denominator === 0 ? "0%" : `${Num.round(Num.multiply(Num.divideUnsafe(numerator, denominator), 100), 0)}%`

/** Like `percent`, with two significant digits below 10% so a 0.1% threshold reads as one. */
export const sharePercent = (numerator: number, denominator: number): string => {
	const share = denominator === 0 ? 0 : Num.multiply(Num.divideUnsafe(numerator, denominator), 100)
	return share >= 10 ? `${Num.round(share, 0)}%` : `${Number(share.toPrecision(2))}%`
}

export const keysForScope = (warehouse: WarehouseAuditInputs, scope: string): Set<string> =>
	new Set(
		Arr.map(
			Arr.filter(warehouse.attributeKeys, (row) => row.scope === scope),
			(row) => row.key,
		),
	)

export const spanKeySet = (warehouse: WarehouseAuditInputs): Set<string> => keysForScope(warehouse, "span")

export const serviceList = (services: ReadonlyArray<string>): string =>
	`${Arr.join(Arr.take(services, 3), ", ")}${services.length > 3 ? ` and ${Num.subtract(services.length, 3)} more` : ""}`
