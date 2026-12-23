/**
 * The unauthenticated share surface, served at `/v2/share`.
 *
 * Deliberately has no authorization middleware — the only group on `MapleApiV2`
 * without one; see `packages/domain/src/http/v2/share.ts` for what that costs
 * and why it is still right. A public link must resolve with no credential at
 * all, and an org-only link needs the session resolved *optionally*: middleware
 * would reject an anonymous caller before any handler could see which mode the
 * link is, so the page could never tell "sign in to view this" from "this link
 * does not exist".
 *
 * Note this means the v2 API-key rate limiter never runs for these routes.
 * `enforceRateLimit` below is not a supplement to it — it is the only limiter
 * on this path.
 *
 * Uniformity is the security property throughout: an unknown token, a revoked
 * token, and a token whose dashboard was deleted all take the same path and
 * produce the same body, so nothing here is an oracle for whether a given token
 * ever existed.
 */
import { HttpApiBuilder } from "effect/http-api"
import { HttpServerRequest } from "effect/http"
import {
	ChartTimeseries,
	AlertRuleId,
	OrgId,
	SHARE_NOT_FOUND_MESSAGE,
	ShareForbiddenError,
	ShareNotConfiguredError,
	ShareNotFoundError,
	ShareOgCardResponse,
	SharePersistenceError,
	ShareOgMetaResponse,
	ShareRateLimitedError,
	ShareSignInRequiredError,
	ShareWidgetDataResponse,
	SharedDashboardResponse,
	ShareWrongOrgError,
} from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { DashboardId } from "@maple/primitives"
import { MAX_LIST_RANGE_SECONDS, MAX_QUERY_RANGE_SECONDS } from "@maple/query-engine"
import { hashShareToken } from "@maple/backend-platform/credential-tokens"
import {
	type AlertSeriesChart,
	shareOgId,
	verifyAlertChartId,
	verifyAlertSeriesChartId,
	verifyChatChartId,
	verifyShareOgId,
} from "@maple/backend-platform/signed-ids"
import { ChatSessions } from "@maple/backend-platform/bindings"
import { DashboardDocument, redactForShare, variablesForWidget } from "@maple/widgets/dashboard"
import { Number as Num, Effect, Option, Redacted, Schema, Array as Arr, String as Str } from "effect"
import { Env } from "@maple/backend-platform/Env"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { ApiV2RateLimiter, shareOgRateLimitKey } from "@maple/backend-core/auth/ApiV2RateLimiter"
import { ShareRateLimiter } from "@maple/backend-core/auth/ShareRateLimiter"
import { readChartSeries } from "@maple/backend-alerting/alert-chart-series"
import { chatChartFrom, chatChartSession } from "@maple/backend-notifications/chat/chat-chart"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { DashboardWidgetDataService } from "@maple/backend-observability/dashboards/DashboardWidgetDataService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import {
	ogDescription,
	ogSubtitle,
	ogTiles,
	ogTitle,
} from "@maple/backend-observability/dashboards/share-og-card"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"

const decodeOrgId = Schema.decodeUnknownEffect(OrgId)
const decodeAlertRuleId = Schema.decodeUnknownEffect(AlertRuleId)

/** Uniform "no such link", used for every reason a token might not resolve. */
const notFound = Effect.fail(new ShareNotFoundError({ message: SHARE_NOT_FOUND_MESSAGE }))

/** The measured signal over its usual level, which is what the alert is about. */
const alertSeriesChart = (chart: AlertSeriesChart): ChartTimeseries => {
	const minuteOf = (index: number) => Num.sum(chart.startMs, Num.multiply(index, 60_000))
	const points = Arr.flatMap(chart.values, (value, index) =>
		value === null ? [] : [[minuteOf(index), value] as const],
	)
	const { usual } = chart
	return new ChartTimeseries({
		kind: "area",
		title: chart.title,
		unit: chart.unit,
		series: [
			{ name: "Now", points },
			...(usual === null
				? []
				: [{ name: "Usual", points: Arr.map(points, ([minute]) => [minute, usual] as const) }]),
		],
		threshold: null,
		breachSide: "none",
	})
}

export const HttpV2SharePublicLive = HttpApiBuilder.group(MapleApiV2, "sharePublic", (handlers) =>
	Effect.gen(function* () {
		const auth = yield* AuthService
		const env = yield* Env
		const rateLimiter = yield* ApiV2RateLimiter
		const shareRateLimiter = yield* ShareRateLimiter
		const organizations = yield* OrganizationService
		const shares = yield* SharedDashboardService
		const persistence = yield* DashboardPersistenceService
		const widgetData = yield* DashboardWidgetDataService
		const warehouse = yield* WarehouseQueryService

		// A dashboard deleted (or no longer decodable) under a live share reads as
		// "no such link", identical to an unknown token; a database failure stays a 503.
		const sharedDocument = (orgId: OrgId, dashboardId: DashboardId) =>
			persistence.get(orgId, dashboardId).pipe(
				Effect.map((stored) => stored.document),
				Effect.catchTags({
					"@maple/http/errors/DashboardNotFoundError": () => notFound,
					"@maple/http/errors/DashboardStoredConfigInvalidError": () => notFound,
					"@maple/http/errors/DashboardPersistenceError": (error) =>
						Effect.fail(new SharePersistenceError({ message: error.message, cause: error })),
				}),
			)

		/**
		 * Two keys, both must pass: per token, so a leaked link cannot be scraped
		 * without bound, and per client IP, so one actor cannot fan out across many
		 * links. The token bucket is the larger one (`ShareRateLimiter`), so one
		 * client cannot exhaust a link for everyone else. Fails open, like the v2
		 * limiter: a limiter outage must not take every shared dashboard down with it.
		 */
		const enforceRateLimit = Effect.fn("HttpV2SharePublic.rateLimit")(function* (tokenHash: string) {
			const request = yield* HttpServerRequest.HttpServerRequest
			const ip = request.headers["cf-connecting-ip"]
			// No `cf-connecting-ip` means this is not behind Cloudflare — self-hosted
			// behind another proxy, or local. Bucketing those under a literal
			// "unknown" key would put every viewer in the world in one bucket, so one
			// person could rate-limit everyone. Skip the IP limit there; the per-token
			// limit still applies, and it is the one that bounds a leaked link.
			const outcome = yield* shareRateLimiter.check({
				tokenHashPrefix: Str.slice(0, 24)(tokenHash),
				ip,
			})
			if (outcome === "limited") {
				return yield* new ShareRateLimitedError({
					message: "This shared dashboard is receiving too many requests. Try again shortly.",
				})
			}
		})

		/**
		 * The preview path's own bucket, per share rather than per viewer.
		 *
		 * No IP key here, deliberately: the callers are crawlers and chat clients
		 * scattered across the internet plus this deployment's own page worker, so
		 * an IP bucket would either be meaningless (one request each) or would put
		 * every share page load behind a single key. The per-share bound is the one
		 * that matters, and it is kept separate from `enforceRateLimit` so unfurl
		 * traffic can never exhaust the bucket protecting the people reading the
		 * board.
		 */
		const enforceOgRateLimit = Effect.fn("HttpV2SharePublic.ogRateLimit")(function* (shareKey: string) {
			const outcome = yield* rateLimiter.check(shareOgRateLimitKey(Str.slice(0, 24)(shareKey)))
			if (outcome === "limited") {
				return yield* new ShareRateLimitedError({
					message: "This shared dashboard is receiving too many requests. Try again shortly.",
				})
			}
		})

		/**
		 * The bucket a signed chart id falls in: its **signature**, not its head.
		 *
		 * A chart id is `<base64url payload>.<signature>` and every payload starts
		 * with the org, so the first 24 characters of two charts in one org are the
		 * same string. Keying on those put every chart image an org had posted into
		 * one bucket — and, because this runs before verification, let anyone who
		 * knew an org id fill that bucket with ids that never verify. The signature
		 * is a digest of the whole payload, so it differs from the first character.
		 */
		const enforceChartRateLimit = Effect.fn("HttpV2SharePublic.chartRateLimit")(function* (
			chartId: string,
		) {
			const signature = Option.match(Str.indexOf(".")(chartId), {
				onNone: () => chartId,
				onSome: (dot) => Str.slice(Num.increment(dot))(chartId),
			})
			const outcome = yield* rateLimiter.check(shareOgRateLimitKey(Str.slice(0, 24)(signature)))
			if (outcome === "limited") {
				return yield* new ShareRateLimitedError({
					message: "This shared dashboard is receiving too many requests. Try again shortly.",
				})
			}
		})

		/**
		 * The HMAC key, or the configuration failure.
		 *
		 * `openShare` treats an absent key as "skip the rate limit and let
		 * `resolveByToken` report it", which works because that call fails with
		 * `ShareNotConfiguredError` a line later. The OG handlers need the key for
		 * themselves — to mint and to verify an image id — so they demand it up
		 * front rather than deriving one from nothing.
		 */
		const requireHmacKey = Effect.suspend(() =>
			Option.match(env.MAPLE_SHARE_TOKEN_HMAC_KEY, {
				onNone: () =>
					Effect.fail(
						new ShareNotConfiguredError({
							message: "Dashboard sharing is not configured on this deployment.",
						}),
					),
				onSome: (key) => Effect.succeed(Redacted.value(key)),
			}),
		)

		/**
		 * Who the card says shared the board.
		 *
		 * Best-effort by design: the directory is a third party, and a Clerk
		 * outage — or a self-hosted deployment with no directory at all — must
		 * cost the card its byline, not its render. Only the org's public
		 * identity is read; nothing here reaches for the person who made the link.
		 */
		const ogOrg = Effect.fn("HttpV2SharePublic.ogOrg")(function* (orgId: OrgId) {
			const info = yield* Effect.option(organizations.retrieve(orgId))
			if (Option.isNone(info)) return undefined

			// Self-hosted has no directory, so the name comes back null and the card
			// simply carries no byline.
			const rawName = info.value.name
			const name = rawName === null || rawName === undefined ? undefined : Str.trim(rawName)
			if (name === undefined || name.length === 0) return undefined

			const imageUrl = info.value.imageUrl
			return imageUrl === null ? { name } : { name, imageUrl }
		})

		/**
		 * Resolve a token to its share, enforce the mode, and load the dashboard.
		 *
		 * The single funnel every handler goes through, so mode enforcement cannot
		 * be forgotten on one endpoint and present on another.
		 */
		const openShare = Effect.fn("HttpV2SharePublic.open")(function* (token: string) {
			const hmacKey = Option.map(env.MAPLE_SHARE_TOKEN_HMAC_KEY, Redacted.value)
			// Rate-limited on the hash, so the raw token never becomes a limiter key.
			if (Option.isSome(hmacKey)) yield* enforceRateLimit(hashShareToken(token, hmacKey.value))

			const resolved = yield* shares.resolveByToken(token)
			const { share, orgId } = resolved

			if (share.mode === "org") {
				const request = yield* HttpServerRequest.HttpServerRequest
				const tenant = yield* Effect.option(
					auth.resolveTenant(request.headers as Record<string, string>),
				)

				if (Option.isNone(tenant)) {
					// No org name here: the caller is anonymous, and naming the owning
					// org would tell them something the link itself does not.
					return yield* new ShareSignInRequiredError({
						message: "This dashboard is shared with its organization only.",
					})
				}

				// Only the org that owns the board. Note an API key cannot reach this
				// branch at all: `AuthService.resolveTenant` accepts session tokens
				// only, so a machine credential resolves to `None` above and is told to
				// sign in — which is right, since "a member of the org" is a statement
				// about a person, not about an org-scoped key.
				if (tenant.value.orgId !== orgId) {
					return yield* new ShareWrongOrgError({
						message: "This dashboard belongs to a different organization.",
					})
				}
				// The link shows the org's telemetry, so the viewer's role must read it.
				yield* Policy.check(
					tenant.value.permissions,
					"telemetry:read",
					(denial) => new ShareForbiddenError({ message: denial.message }),
				)
			}

			const document = yield* sharedDocument(orgId, share.dashboardId)

			return { share, orgId, document }
		})

		return handlers
			.handle("resolve", ({ payload }) =>
				Effect.gen(function* () {
					const { share, document } = yield* openShare(payload.token)

					const dashboard = redactForShare(document, share.widgetId ?? null)
					if (dashboard === null) {
						// The share names a widget the board no longer has. Same uniform
						// answer: from outside, an emptied link and an unknown one are the
						// same thing.
						return yield* notFound
					}

					return new SharedDashboardResponse({
						mode: share.mode,
						scope: share.widgetId === undefined ? "dashboard" : "widget",
						dashboard,
						limits: {
							maxRangeSeconds: MAX_QUERY_RANGE_SECONDS,
							maxListRangeSeconds: MAX_LIST_RANGE_SECONDS,
						},
						// Only a public single-chart link may be framed by a third party:
						// an org-only link cannot carry a session across origins anyway,
						// and a whole board is not what anyone embeds.
						embeddable: share.mode === "public" && share.widgetId !== undefined,
					})
				}),
			)
			.handle("widgetData", ({ payload }) =>
				Effect.gen(function* () {
					const { share, orgId, document } = yield* openShare(payload.token)
					// A widget-scoped link answers for its own widget and nothing else.
					// Without that, a chart share would be a board share with extra steps.
					// That includes the board's variables: only the widget's own resolve.
					const sharedWidget =
						share.widgetId === undefined
							? Option.none()
							: Arr.findFirst(document.widgets, (widget) => widget.id === share.widgetId)
					// A chart link whose widget is gone gets no variables, not the board's.
					const scoped =
						share.widgetId === undefined || document.variables === undefined
							? document
							: new DashboardDocument({
									...document,
									variables: Option.isNone(sharedWidget)
										? []
										: variablesForWidget(document.variables, sharedWidget.value),
								})
					const { results, variables } = yield* widgetData.resolveBatch(orgId, scoped, {
						requests: Arr.map(payload.requests, (request) => ({
							widgetId: request.widgetId,
							source: request.source ?? "primary",
							...Option.match(Option.fromUndefinedOr(request.maxDataPoints), {
								onNone: () => undefined,
								onSome: (maxDataPoints) => ({ maxDataPoints }),
							}),
						})),
						window: payload.timeRange,
						variableValues: payload.variableValues ?? {},
						...Option.match(Option.fromUndefinedOr(share.widgetId), {
							onNone: () => undefined,
							onSome: (widgetId) => ({ onlyWidgetId: widgetId }),
						}),
						// Minting a share already required reading all of its telemetry, and stored
						// SQL is only written by a caller that can (see the dashboards write routes).
						canRead: () => true,
						canRunRawSql: true,
					})
					return new ShareWidgetDataResponse({ results, variables })
				}),
			)
			.handle("ogMeta", ({ payload }) =>
				Effect.gen(function* () {
					const hmacKey = yield* requireHmacKey
					yield* enforceOgRateLimit(hashShareToken(payload.token, hmacKey))

					const { share, orgId } = yield* shares.resolveByToken(payload.token)

					// Public only, and taking the uniform not-found path rather than a
					// distinct error: an org-only board's name must not reach whatever
					// renders the link preview, and "this link is org-only" is itself
					// something the anonymous caller does not get to learn.
					if (share.mode !== "public") return yield* notFound

					const document = yield* sharedDocument(orgId, share.dashboardId)

					const dashboard = redactForShare(document, share.widgetId ?? null)
					if (dashboard === null) return yield* notFound

					return new ShareOgMetaResponse({
						title: ogTitle(dashboard, share.widgetId),
						description: ogSubtitle(dashboard, share.widgetId),
						imagePath: `/share/og/${shareOgId(share.id, hmacKey)}.png`,
					})
				}),
			)
			.handle("ogCard", ({ payload }) =>
				Effect.gen(function* () {
					const hmacKey = yield* requireHmacKey
					// Keyed on the id as presented. A tampered id is rejected below, but
					// only after this — otherwise the cheap way to hammer the endpoint
					// would be to send ids that never reach a bucket.
					yield* enforceOgRateLimit(payload.ogId)

					const shareId = verifyShareOgId(payload.ogId, hmacKey)
					if (shareId === undefined) return yield* notFound

					// `resolvePublicById` enforces live-and-public in the query itself,
					// so a revoked link's image URL stops rendering at the same moment
					// the link stops resolving.
					const share = yield* shares.resolvePublicById(shareId)

					const document = yield* sharedDocument(share.orgId, share.dashboardId)

					const dashboard = redactForShare(document, share.widgetId)
					if (dashboard === null) return yield* notFound

					const widgetId = share.widgetId ?? undefined
					const description = ogDescription(dashboard, widgetId)
					const org = yield* ogOrg(share.orgId)

					const card = {
						title: ogTitle(dashboard, widgetId),
						widgetCount: dashboard.widgets.length,
						tiles: ogTiles(dashboard),
					}
					const described = description === undefined ? card : { ...card, description }
					return new ShareOgCardResponse(org === undefined ? described : { ...described, org })
				}),
			)
			.handle("chatChart", ({ payload }) =>
				Effect.gen(function* () {
					const hmacKey = yield* requireHmacKey
					// Keyed on the id as presented, before verification, for the same
					// reason as `ogCard`: otherwise the cheap way to hammer this is to
					// send ids that never reach a bucket.
					yield* enforceChartRateLimit(payload.chartId)

					const claims = verifyChatChartId(payload.chartId, hmacKey)
					if (claims === undefined) return yield* notFound

					// The id's org and its session id's org have to agree before this
					// reaches for a conversation at all — `chatChartSession` is what
					// hands back the id to address, so the check cannot be stepped past.
					const sessionId = chatChartSession(claims)
					if (sessionId === null) return yield* notFound

					// The conversation's own Durable Object, bound cross-script. No
					// binding — an `alchemy dev` stack without the ai Worker — reads as
					// no such chart, like every other reason this can fail.
					const chatSessions = yield* Effect.serviceOption(ChatSessions)
					if (Option.isNone(chatSessions)) return yield* notFound
					const session = chatSessions.value.session(sessionId)

					// The uniform not-found is the answer, not the diagnosis: a cross-script
					// binding error and an evicted isolate are operator problems, and
					// answering both with a silent 404 would leave nothing to find them by.
					const messages = yield* session
						.history()
						.pipe(
							Effect.catchCauseFilter(nonInterruptCause, (cause) =>
								Effect.logWarning("Chat chart transcript unavailable").pipe(
									Effect.annotateLogs({ cause: summarizeCause(cause) }),
									Effect.andThen(notFound),
								),
							),
						)
					const chart = chatChartFrom(messages, claims)
					if (chart === null) return yield* notFound

					return chart
				}),
			)
			.handle("alertChart", ({ payload }) =>
				Effect.gen(function* () {
					const hmacKey = yield* requireHmacKey
					// Keyed on the id as presented, before verification, for the same
					// reason as `ogCard`: otherwise the cheap way to hammer this is to
					// send ids that never reach a bucket.
					yield* enforceChartRateLimit(payload.chartId)

					// A Maple AI Alerts chart carries its points: there is nothing to read.
					const carried = verifyAlertSeriesChartId(payload.chartId, hmacKey)
					if (carried !== undefined) return alertSeriesChart(carried)

					const claims = verifyAlertChartId(payload.chartId, hmacKey)
					if (claims === undefined) return yield* notFound

					// The signature proves we minted the payload; it does not make the
					// ids inside it decoded. Both are parsed here, at the boundary,
					// and an id that will not decode is the uniform not-found rather
					// than a brand asserted onto whatever came back off the wire.
					const orgId = yield* decodeOrgId(claims.rawOrgId).pipe(Effect.catch(() => notFound))
					const ruleId = yield* decodeAlertRuleId(claims.rawRuleId).pipe(
						Effect.catch(() => notFound),
					)

					// No rule lookup: everything drawn as words — title, unit,
					// threshold, which side to shade — is pinned in the signed id, so a
					// rule renamed or deleted after delivery cannot change what an
					// already-sent alert's picture says.
					const series = yield* readChartSeries(
						warehouse,
						systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
						{
							orgId,
							ruleId,
							groupKey: claims.groupKey,
							// The comparator is not carried; `breachSide` is the only thing
							// derived from it that the renderer needs, and it is signed.
							comparator: "gt",
							threshold: claims.threshold ?? 0,
							fromMs: claims.fromMs,
							toMs: claims.toMs,
						},
					).pipe(
						// A slow or failing warehouse is a retryable 503, not a missing chart.
						Effect.catchTag("@maple/backend/alerts/AlertChartSeriesUnavailableError", (error) =>
							Effect.fail(new SharePersistenceError({ message: error.message, cause: error })),
						),
					)
					// A window whose checks have aged out of `alert_checks` retention:
					// there is no picture to draw, and the uniform not-found is the honest reply.
					if (series === null) return yield* notFound

					// One series, because that is what a rule measures. The card puts
					// its latest value in the header rather than drawing a legend for
					// a chart with nothing to tell apart.
					const points = Arr.map(series.points, (point) => [point[0], point[1]] as const)
					return new ChartTimeseries({
						kind: "area",
						title: claims.title,
						unit: claims.unit,
						series: [{ name: claims.title, points }],
						threshold: claims.threshold,
						breachSide: claims.breachSide,
					})
				}),
			)
	}),
)
