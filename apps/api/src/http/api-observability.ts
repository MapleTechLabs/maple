import { Layer, String as Str } from "effect"
import { Headers, HttpMiddleware, UrlParams } from "effect/http"
import { VCS_SYNC_BATCH_PATH } from "../worker/vcs-sync-dispatch"

// OAuth callbacks whose query string carries a provider-issued authorization
// `code` (exchangeable for an access token) plus the single-use connect `state`.
// `HttpMiddleware.tracer` stamps `url.full` and `url.query` verbatim on the
// server span — it redacts URL userinfo only, and `Headers.CurrentRedactedNames`
// covers headers, not query parameters — so tracing these requests would retain
// a live bearer credential in telemetry. There is no per-attribute lever, so the
// auto server span is suppressed for them; each callback handler carries its own
// span with safe attributes instead (see `IntegrationsCallbackRouter.*` and
// `ChatOAuth.callback`). The second alternative must stay in sync with the chat
// connector callback paths in `routes/chat-integration.http.ts`.
// `/oauth/authorize` is deliberately NOT here: its query carries no bearer
// credential, and `/oauth/token` + `/oauth/revoke` are POSTs (secrets in the body).
const OAUTH_CALLBACK_PATH =
	/^\/+(?:api\/+integrations\/+[^/?#]+\/+callback|oauth\/+chat\/+[^/?#]+(?:\/+identity)?\/+callback)(?:[?#]|$)/i

// The email unsubscribe link's `token` query is a signed, non-expiring credential
// for opting a subscriber out; `DigestService.unsubscribeByToken` owns the span.
const EMAIL_UNSUBSCRIBE_PATH = /^\/+api\/+email\/+unsubscribe(?:[?#]|$)/i

// An uptime heartbeat ping's path segment is the monitor's secret token. The ping routes
// (`UptimeHeartbeatRouter`: GET and POST on these two shapes) redact it. Any other method or path
// under `/hb/` matches no route, so nothing would. Only a segment in the token alphabet counts as
// routed: one with `%` can fail to decode before the router records the redacted path.
// `HEARTBEAT_PING_ROUTE` intentionally stays stricter than `HEARTBEAT_PATH` (canonical lowercase
// single-slash pings only) so mixed-case or repeated-slash spellings fail closed and stay untraced.
const HEARTBEAT_PATH = /^\/+hb\/+/i
const HEARTBEAT_PING_ROUTE = /^\/hb\/[A-Za-z0-9_-]+(?:\/fail)?(?:[?#]|$)/
const isUnroutedHeartbeat = (request: { url: string; method: string }) =>
	HEARTBEAT_PATH.test(request.url) &&
	!(HEARTBEAT_PING_ROUTE.test(request.url) && (request.method === "GET" || request.method === "POST"))

// An on-call calendar feed's path holds the feed's token, the only credential it has, and calendar
// apps poll it for as long as the link lives. The server span would keep that token in telemetry,
// so it is suppressed for the whole prefix; `OnCallCalendarRouter` carries its own span without it.
// The router matches without regard to case and collapses repeated slashes, so the filter does too.
const ONCALL_CALENDAR_PATH = /^\/+calendar\/+oncall(?:\/|$)/i

// Paths whose next segment is a credential: an on-call calendar link and a heartbeat ping. What
// logs a request path outside a span (a route graph that failed to build, a cause that escaped it)
// writes this form of it.
const CREDENTIAL_SEGMENT = /^(\/+(?:calendar\/+oncall|hb)\/+)[^/?#]+/i
export const loggablePath = (path: string): string => Str.replace(CREDENTIAL_SEGMENT, "$1[redacted]")(path)

// The Smart Alerts shadow worker reads an org's spans through this route. Its own spans would be
// among them for Maple's org: slow reads counted as this service's latency. The handler disables
// the tracer for everything below it and logs each read instead.
export const SMART_ALERTS_INTERNAL_PATH = "/api/internal/smart-alerts"

// The `TracerDisabledWhen` filter and the header-redaction list — both
// references `HttpMiddleware.tracer` reads regardless of which Tracer is
// active. The Worker registers this layer with alchemy's `Telemetry.layer`, so
// the bridge builds it into every event next to the SDK exporters: its tracer
// runs outside the app graph, which is why the references cannot live there.
export const ApiObservabilityLive = Layer.mergeAll(
	Layer.succeed(
		HttpMiddleware.TracerDisabledWhen,
		(request: { url: string; method: string }) =>
			request.url === "/health" ||
			// A VCS sync batch: its spans are `maple-vcs-sync`'s, and a minute-long server span here
			// would skew this service's latency.
			request.url === VCS_SYNC_BATCH_PATH ||
			request.url === SMART_ALERTS_INTERNAL_PATH ||
			request.method === "OPTIONS" ||
			OAUTH_CALLBACK_PATH.test(request.url) ||
			EMAIL_UNSUBSCRIBE_PATH.test(request.url) ||
			isUnroutedHeartbeat(request) ||
			ONCALL_CALENDAR_PATH.test(request.url) ||
			/\.(png|ico|jpg|jpeg|gif|css|js|svg|webp|woff2?)(\?.*)?$/i.test(request.url),
	),
	// Spans record only the allowlisted headers (`MapleHttpTracingLive`), none of
	// these; the list still redacts them wherever a `Headers` value is rendered or
	// logged. Effect's defaults cover the usual credential headers; the provider
	// webhook signatures are ours to add (a GitHub webhook HMAC is replayable
	// alongside its body, and there is no reason to retain it).
	Layer.succeed(Headers.CurrentRedactedNames, [
		"authorization",
		"cookie",
		"set-cookie",
		"x-api-key",
		"x-hub-signature",
		// The AWS connection's EventBridge key (`CloudSecurityEventsService`).
		"x-maple-events-key",
		"x-hub-signature-256",
		// Svix (Clerk / Autumn webhooks): replayable alongside its body within the tolerance window.
		"svix-signature",
		// PlanetScale webhook HMAC: replayable alongside its body within the tolerance window.
		"x-planetscale-signature",
		// RFC 9449 proofs: short-lived, but a captured one replays within its window.
		"dpop",
	]),
	// Query values the tracer writes as `<redacted>` in `url.full` and `url.query`. A custom
	// list replaces Effect's, so its defaults are kept. `actor` is an audit filter: an admin
	// types a member's email into it, and a span is read by more people than the audit log is.
	// `query` and `match[]` are PromQL text, whose matcher values can name a user or customer.
	Layer.succeed(UrlParams.CurrentRedactedNames, [
		...UrlParams.CurrentRedactedNames.defaultValue(),
		"actor",
		"query",
		"match[]",
	]),
)
