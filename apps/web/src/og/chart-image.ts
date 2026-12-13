/**
 * Chart images, served by the SPA's own Worker.
 *
 * Same shape as `renderShareOgImage`, and for the same reasons: the API owns
 * every judgement (does this id verify, what may it read), and this module only
 * draws what it is handed. It lives on the web origin rather than the API's
 * because that is where the takumi wasm and the Geist fonts already are — one
 * renderer, every image.
 *
 * The fetchers of these URLs are a chat platform's servers and whatever mail
 * client opens the email. None of them holds a Maple credential, which is why
 * the endpoints behind them are unauthenticated and the ids are signed instead.
 *
 * Two kinds of chart reach this, and they differ in three facts and nothing
 * else: the path they are requested at, the operation that resolves them, and
 * how long the answer may be cached. {@link CHART_KINDS} is those three facts.
 */
import { Number as Num, Effect, Option, Array as Arr, String as Str } from "effect"
import { type HttpClient, HttpClientResponse } from "effect/http"
import { ShareChartResponse } from "@maple/domain/http"
import { chartCard, rankedCard, type ChartCard } from "./chart-card"
import { postToApi } from "./api-call"
import { OgRenderer, type AssetFetcher } from "./render"
import type { ApiTarget } from "../worker-env"

/** A lone `%` is a `URIError`; a path that will not decode names nothing, and is not a 500. */
const decodeSegment = Option.liftThrowable(decodeURIComponent)

/** The API has to answer before an image request is worth abandoning. */
const API_TIMEOUT_MS = 4000

const CHART_SUFFIX = ".png"

interface ChartKind {
	readonly pathPrefix: string
	readonly apiPath: string
	readonly cacheControl: string
}

/**
 * Everything that distinguishes one chart image from another.
 *
 * The alert window is pinned by its signature and `alert_checks` is
 * append-only, so those bytes are immutable — the long edge TTL is what keeps a
 * link doing the rounds in a channel to one warehouse read. A reply's chart is
 * final once its turn ends, but its id can be minted while the reply is still
 * streaming, and a week-long TTL on a half-drawn chart is the one failure a
 * reader cannot recover from by looking again.
 */
export const CHART_KINDS: ReadonlyArray<ChartKind> = [
	{
		pathPrefix: "/alerts/chart/",
		apiPath: "/v2/share/alert-chart",
		cacheControl: "public, max-age=3600, s-maxage=604800, immutable",
	},
	{
		pathPrefix: "/chat/chart/",
		apiPath: "/v2/share/chat-chart",
		cacheControl: "public, max-age=300, s-maxage=3600",
	},
]

/**
 * The kind and signed id a request path names, or `undefined` for a path that
 * is not a chart image.
 *
 * A signed id is base64url plus a `.` plus a signature, so unlike a share OG id
 * it legitimately contains a dot — only the `.png` at the very end is the
 * extension. A `/` anywhere is rejected: the id is one path segment, and
 * anything with structure in it is not one this repo minted.
 */
export const chartRequestFromPath = (
	pathname: string,
): { readonly kind: ChartKind; readonly chartId: string } | undefined => {
	if (!Str.endsWith(CHART_SUFFIX)(pathname)) return undefined
	const matched = Arr.findFirst(CHART_KINDS, (candidate) => Str.startsWith(candidate.pathPrefix)(pathname))
	if (Option.isNone(matched)) return undefined
	const kind = matched.value

	const encoded = Str.slice(
		kind.pathPrefix.length,
		Num.subtract(pathname.length, CHART_SUFFIX.length),
	)(pathname)
	// A malformed escape must not throw: this runs before the SPA shell, and a
	// throw is a 500 on an unauthenticated route whose every bad request looks the same.
	const decoded = decodeSegment(encoded)
	if (Option.isNone(decoded)) return undefined
	const chartId = decoded.value
	return chartId.length === 0 || Str.includes("/")(chartId) ? undefined : { kind, chartId }
}

/** The card to draw, or `undefined` for a chart with nothing in it. */
const cardFor = (chart: ShareChartResponse): ChartCard | undefined => {
	if (chart.kind === "ranked") {
		return chart.points.length === 0 ? undefined : rankedCard(chart)
	}
	return Arr.some(chart.series, (entry) => entry.points.length > 0)
		? chartCard(chart.title, {
				kind: chart.kind,
				unit: chart.unit,
				series: chart.series,
				threshold: chart.threshold,
				breachSide: chart.breachSide,
			})
		: undefined
}

/**
 * 404 with no body for everything that is not a renderable chart — a tampered
 * id, a window whose checks have aged out, a reply the conversation no longer
 * holds, an API that did not answer. Uniform for the same reason the share
 * image is: the status must not tell whoever kept a copy of the URL which of
 * those it was.
 */
export const renderChartImage = (
	api: ApiTarget,
	request: { readonly kind: ChartKind; readonly chartId: string },
	assets: AssetFetcher,
): Effect.Effect<Response, never, OgRenderer | HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const notFound = new Response(null, { status: 404 })

		const answer = yield* postToApi(
			api,
			request.kind.apiPath,
			{ chartId: request.chartId },
			API_TIMEOUT_MS,
			(response) =>
				response.status >= 200 && response.status < 300
					? Effect.asSome(HttpClientResponse.schemaBodyJson(ShareChartResponse)(response))
					: Effect.succeed(Option.none<ShareChartResponse>()),
		).pipe(Effect.orElseSucceed(() => Option.none()))
		if (Option.isNone(answer)) return notFound

		const card = cardFor(answer.value)
		if (card === undefined) return notFound

		// A render that fails must not become a 500 in a chat client's image slot,
		// where it shows as a broken-image glyph next to a real message.
		const renderer = yield* OgRenderer
		const png = yield* renderer
			.render(card.node, assets, { width: card.width, height: card.height })
			.pipe(Effect.option)
		if (Option.isNone(png)) return notFound

		return new Response(png.value, {
			headers: { "content-type": "image/png", "cache-control": request.kind.cacheControl },
		})
	})
