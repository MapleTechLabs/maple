/** Signed public ids: social previews of shares, alert chart images and chat chart images. */
import { createHmac, timingSafeEqual } from "node:crypto"
import type { AlertRuleId, OrgId } from "@maple/primitives"
import { ChartBreachSide, ChartUnit } from "@maple/domain/http"
import { Number as Num, Option, Result, Schema, String as Str } from "effect"

/**
 * A payload and its signature, as one URL-safe string.
 *
 * `label` is domain separation, so a signature minted for one purpose can never
 * be replayed as another. Same reasoning as the AAD label in
 * `SharedDashboardService` (`dashboard_shares:v1:{orgId}:{shareId}:token`).
 */
const signedId = (label: string, payload: string, hmacKey: string): string =>
	`${Buffer.from(payload, "utf8").toString("base64url")}.${signPayload(label, payload, hmacKey)}`

const signPayload = (label: string, payload: string, hmacKey: string): string =>
	createHmac("sha256", hmacKey).update(`${label}${payload}`, "utf8").digest("base64url")

/**
 * The payload inside a signed id, or `undefined` if the signature does not match.
 *
 * Constant-time, unlike `hashShareToken`: there the value is looked up by
 * equality in an index and no comparison happens in JS, whereas here a
 * candidate signature is compared against a computed one, which is exactly the
 * shape a timing oracle needs. A malformed id fails identically to a tampered
 * one — the caller gets no signal about which.
 */
const verifiedPayload = (label: string, id: string, hmacKey: string): string | undefined => {
	const found = Str.indexOf(".")(id)
	if (Option.isNone(found) || found.value === 0) return undefined
	const separator = found.value

	const head = Str.slice(0, separator)(id)
	const payload = Buffer.from(head, "base64url").toString("utf8")
	if (payload.length === 0) return undefined
	// The decoder skips characters outside the alphabet, so only the exact encoding this
	// repo mints is accepted: an alias would verify but land in a different rate-limit bucket.
	if (Buffer.from(payload, "utf8").toString("base64url") !== head) return undefined

	const presented = Buffer.from(Str.slice(Num.increment(separator))(id), "utf8")
	const expected = Buffer.from(signPayload(label, payload, hmacKey), "utf8")
	// `timingSafeEqual` throws on a length mismatch, which would itself be the
	// oracle it exists to remove.
	if (presented.length !== expected.length) return undefined
	return timingSafeEqual(presented, expected) ? payload : undefined
}

const SHARE_OG_ID_LABEL = "og:v1:"

/**
 * The public, opaque id of a share's social-preview image.
 *
 * A share token must never appear in a URL — every share endpoint takes it in
 * the request body, and `/share/` is served `Referrer-Policy: no-referrer`, so
 * the token reaches no access log, span attribute or `Referer` header. An
 * `og:image` is a URL by definition and travels further than any of those, so
 * it carries this instead: the share's **id**, which is not a credential and
 * cannot be turned back into the token.
 *
 * Signed rather than bare so the id is only usable in the shape this repo
 * minted it in. Ids are random UUIDs, so this is not the thing standing between
 * an attacker and enumeration — it is what makes a tampered id fail closed
 * rather than reaching a database lookup.
 */
export const shareOgId = (shareId: string, hmacKey: string): string =>
	signedId(SHARE_OG_ID_LABEL, shareId, hmacKey)

/** The share id inside an OG id, or `undefined` if the signature does not match. */
export const verifyShareOgId = (ogId: string, hmacKey: string): string | undefined =>
	verifiedPayload(SHARE_OG_ID_LABEL, ogId, hmacKey)

/**
 * Domain separation for the alert-chart id, distinct from `og:v1:` so a
 * signature minted for a dashboard preview can never be replayed to render an
 * alert chart, or the reverse.
 */
const ALERT_CHART_ID_LABEL = "alertchart:v1:"

/**
 * What an alert chart image is allowed to draw.
 *
 * The title, unit and threshold ride along with the window for the same reason
 * the window does: pinning them is what makes an image drawn today still true
 * next month. A rule that is renamed, re-thresholded or deleted afterwards does
 * not retroactively change what a delivered alert said — and it also means the
 * endpoint needs no rule lookup at all, only the series read.
 *
 * The window is part of the signed payload rather than a query parameter,
 * which is the whole reason this feature needs no snapshot table: `alert_checks`
 * is append-only with a year of retention, so a pinned window returns the same
 * rows forever and the image is deterministic without storing its points. It is
 * also what stops the URL becoming an arbitrary-range scan against the
 * warehouse — a caller cannot widen `fromMs` without invalidating the signature.
 */
export interface AlertChartClaims {
	readonly orgId: OrgId
	readonly ruleId: AlertRuleId
	/** `null` for an ungrouped rule. */
	readonly groupKey: string | null
	readonly fromMs: number
	readonly toMs: number
	/** What the card is titled — the rule's measured quantity, as the message names it. */
	readonly title: string
	readonly unit: ChartUnit
	readonly threshold: number | null
	/** Which side of the threshold the renderer shades. */
	readonly breachSide: ChartBreachSide
}

/**
 * What comes back out of a chart id, which is **not** the same type that went in.
 *
 * The signature proves this repo minted the payload; it does not make the
 * strings inside it decoded entity ids. They arrived in a URL and came out of
 * `JSON.parse`, so they are named `raw*` and stay unbranded — the caller decodes
 * them at its boundary, and a value that fails to decode is a 404 rather than a
 * brand that was asserted into existence.
 */
export interface VerifiedAlertChartClaims extends Omit<AlertChartClaims, "orgId" | "ruleId"> {
	readonly rawOrgId: string
	readonly rawRuleId: string
}

/**
 * The signed payload, positionally.
 *
 * A tuple rather than an object because the bytes are what is signed: object
 * key order is insertion order, so two callers building the same claims in a
 * different order would produce different signatures for the same claims. The
 * positions are the format — appending is safe, reordering is a break.
 *
 * Declared as a schema so verification *decodes* rather than hand-checking
 * nine `typeof`s, and so `unit` and `breachSide` come back as their literal
 * unions instead of `string` the caller has to re-narrow.
 */
const AlertChartPayload = Schema.Tuple([
	Schema.String,
	Schema.String,
	Schema.NullOr(Schema.String),
	// Finite rather than plain numbers, which costs nothing — `JSON.stringify`
	// writes `null` for a non-finite, so no id this repo ever minted can carry
	// one — and states the invariant the response schema now relies on.
	Schema.Finite,
	Schema.Finite,
	Schema.String,
	ChartUnit,
	Schema.NullOr(Schema.Finite),
	ChartBreachSide,
])

// Claims are signed, so the encoding must stay plain `JSON.stringify` output.
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const decodeAlertChartPayload = Schema.decodeUnknownResult(Schema.fromJsonString(AlertChartPayload))

const encodeAlertChartClaims = (claims: AlertChartClaims): string =>
	encodeJson([
		claims.orgId,
		claims.ruleId,
		claims.groupKey,
		claims.fromMs,
		claims.toMs,
		claims.title,
		claims.unit,
		claims.threshold,
		claims.breachSide,
	])

/**
 * The public, opaque id of an alert notification's chart image.
 *
 * Unlike a share link this carries no credential at all — it is a rule id and a
 * time range, signed. Anyone holding the URL can see one metric series, which
 * is the same exposure a public dashboard share already accepts, and the
 * signature is what keeps it to *that* series over *that* window.
 */
export const alertChartId = (claims: AlertChartClaims, hmacKey: string): string =>
	signedId(ALERT_CHART_ID_LABEL, encodeAlertChartClaims(claims), hmacKey)

/** The claims inside an alert-chart id, or `undefined` if it does not verify. */
export const verifyAlertChartId = (id: string, hmacKey: string): VerifiedAlertChartClaims | undefined => {
	const payload = verifiedPayload(ALERT_CHART_ID_LABEL, id, hmacKey)
	if (payload === undefined) return undefined

	// Reached only for a payload this repo signed, so the shape is ours — but it
	// is decoded rather than trusted. A signature written by an older or newer
	// version of this format still verifies, and its payload still has to parse.
	const decoded = decodeAlertChartPayload(payload)
	if (Result.isFailure(decoded)) return undefined

	const [rawOrgId, rawRuleId, groupKey, fromMs, toMs, title, unit, threshold, breachSide] = decoded.success
	return { rawOrgId, rawRuleId, groupKey, fromMs, toMs, title, unit, threshold, breachSide }
}

/** Domain separation for the chart id that carries its own points. */
const ALERT_SERIES_CHART_ID_LABEL = "alertseries:v1:"
const MINUTE_MS = 60_000

/**
 * A minute-by-minute chart carried whole in its signed id. Maple AI Alerts keep no `alert_checks`
 * to read back, and with the points in the URL the picture shows what the alert saw for good.
 */
export interface AlertSeriesChart {
	readonly title: string
	readonly unit: ChartUnit
	/** The first minute, epoch ms. */
	readonly startMs: number
	/** One value per minute from there on; null for a minute with nothing measured. */
	readonly values: ReadonlyArray<number | null>
	/** What the signal usually reads, drawn as a flat line; null when unknown. */
	readonly usual: number | null
}

const AlertSeriesPayload = Schema.Tuple([
	Schema.String,
	ChartUnit,
	Schema.Finite,
	Schema.Array(Schema.NullOr(Schema.Finite)),
	Schema.NullOr(Schema.Finite),
])
const decodeAlertSeriesPayload = Schema.decodeUnknownResult(Schema.fromJsonString(AlertSeriesPayload))

/** The public id of a chart that carries its own points. The start is written in minutes, to stay short. */
export const alertSeriesChartId = (chart: AlertSeriesChart, hmacKey: string): string =>
	signedId(
		ALERT_SERIES_CHART_ID_LABEL,
		encodeJson([
			chart.title,
			chart.unit,
			Math.floor(Num.divideUnsafe(chart.startMs, MINUTE_MS)),
			chart.values,
			chart.usual,
		]),
		hmacKey,
	)

/** The chart inside an id, or `undefined` if it does not verify. */
export const verifyAlertSeriesChartId = (id: string, hmacKey: string): AlertSeriesChart | undefined => {
	const payload = verifiedPayload(ALERT_SERIES_CHART_ID_LABEL, id, hmacKey)
	if (payload === undefined) return undefined
	const decoded = decodeAlertSeriesPayload(payload)
	if (Result.isFailure(decoded)) return undefined
	const [title, unit, startMinute, values, usual] = decoded.success
	return { title, unit, startMs: Num.multiply(startMinute, MINUTE_MS), values, usual }
}

/**
 * Domain separation for the chat-chart id, distinct from the two labels above.
 */
const CHAT_CHART_ID_LABEL = "chatchart:v1:"

/**
 * Which chart in which reply an image is allowed to draw.
 *
 * A reference, not the chart. The agent's own event log already holds the
 * reply and the fence inside it, so the id names them and the endpoint reads
 * them back — which is what keeps this URL a fixed length whatever the chart
 * plots. A chat platform caps how long a link it will unfurl, and a series with
 * two hundred points does not fit in one.
 *
 * `orgId` rides along although `sessionId` starts with it: it is the value the
 * endpoint scopes its read by, so the endpoint cross-checks the two rather than
 * parsing an org out of a string and trusting the halves to agree.
 *
 * `chartIndex` is the fence's position in the reply, counted by `chartFences`.
 */
export interface ChatChartClaims {
	readonly orgId: OrgId
	readonly sessionId: string
	readonly messageId: string
	readonly chartIndex: number
}

/**
 * What comes back out of a chat-chart id, which is **not** what went in — see
 * {@link VerifiedAlertChartClaims} for why the ids come back unbranded.
 */
export interface VerifiedChatChartClaims {
	readonly rawOrgId: string
	readonly rawSessionId: string
	readonly rawMessageId: string
	readonly chartIndex: number
}

/** Positional, for the same reason {@link AlertChartPayload} is. */
const ChatChartPayload = Schema.Tuple([
	Schema.String,
	Schema.String,
	Schema.String,
	Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
])

const decodeChatChartPayload = Schema.decodeUnknownResult(Schema.fromJsonString(ChatChartPayload))

const encodeChatChartClaims = (claims: ChatChartClaims): string =>
	encodeJson([claims.orgId, claims.sessionId, claims.messageId, claims.chartIndex])

/**
 * The public, opaque id of a chart an agent drew inside a reply.
 *
 * Carries no credential: a conversation id, a message id and a position in it,
 * signed. Anyone holding the URL sees the numbers behind one chart in one
 * reply — never the reply, the conversation, or anything else the org owns —
 * and the signature is what keeps it to *that* chart.
 */
export const chatChartId = (claims: ChatChartClaims, hmacKey: string): string =>
	signedId(CHAT_CHART_ID_LABEL, encodeChatChartClaims(claims), hmacKey)

/** The claims inside a chat-chart id, or `undefined` if it does not verify. */
export const verifyChatChartId = (id: string, hmacKey: string): VerifiedChatChartClaims | undefined => {
	const payload = verifiedPayload(CHAT_CHART_ID_LABEL, id, hmacKey)
	if (payload === undefined) return undefined

	const decoded = decodeChatChartPayload(payload)
	if (Result.isFailure(decoded)) return undefined

	const [rawOrgId, rawSessionId, rawMessageId, chartIndex] = decoded.success
	return { rawOrgId, rawSessionId, rawMessageId, chartIndex }
}
