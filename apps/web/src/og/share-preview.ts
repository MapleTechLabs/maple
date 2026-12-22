/**
 * Social previews for share links, served by the SPA's own Worker.
 *
 * Two halves of one feature:
 *
 *   - `shareOgMetaRewriter` inlines a link's real `og:*` tags into the shell.
 *     Crawlers do not run JavaScript, so a client-rendered head is invisible to
 *     every chat client that unfurls a link — the tags have to be in the HTML
 *     the Worker returns, and this is the only server in that path.
 *   - `renderShareOgImage` answers the image those tags point at.
 *
 * Neither half decides anything. The API owns every judgement — whether a link
 * is public, whether it is still live, what its board is called — and this
 * module renders what it is handed. That is also why the token never reaches
 * the image URL: the meta response carries a signed, opaque image id instead,
 * and the image endpoint hands that back to the API to resolve.
 *
 * Failure is always "leave the page alone". An unfurl that falls back to the
 * generic Maple card is a worse preview; a rewrite that throws is a broken
 * dashboard, and the page is what people actually came for.
 */
import { Number as Num, Effect, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { type HttpClient, HttpClientResponse } from "effect/http"
import { ShareOgCardResponse, ShareOgMetaResponse } from "@maple/domain/http"
import { ogCardNode } from "./card"
import { postToApi, withFetchClient } from "./api-call"
import {
	renderOgCard,
	type AssetFetcher,
	type EmbeddedImage,
	type OgRenderError,
	type OgRenderer,
} from "./render"
import { ogMetaAdditions, ogMetaReplacements, type ShareOgMeta } from "./share-links"
import type { ApiTarget } from "../worker-env"

/** The Worker's Cache API refused a read, or held an entry this module did not write. */
class ShareOgCacheError extends Schema.TaggedError<ShareOgCacheError>()("@maple/web/ShareOgCacheError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/** The org logo was not one the card may draw: not https, or past the size cap. */
class OrgLogoRejectedError extends Schema.TaggedError<OrgLogoRejectedError>()(
	"@maple/web/OrgLogoRejectedError",
	{
		message: Schema.String,
	},
) {}

/**
 * The slice of Cloudflare's `HTMLRewriter` this module uses.
 *
 * Declared rather than pulled from `@cloudflare/workers-types`: this app's
 * tsconfig is a browser one (`lib: DOM`), and the Workers global types
 * redeclare `Request`/`Response` incompatibly, so importing them to describe
 * one class would retype the entire SPA around it.
 */
interface RewriterElement {
	getAttribute(name: string): string | null
	setAttribute(name: string, value: string): void
	setInnerContent(content: string): void
	append(content: string, options?: { html?: boolean }): void
}
interface Rewriter {
	on(selector: string, handlers: { element(element: RewriterElement): void }): Rewriter
	transform(response: Response): Response
}
declare const HTMLRewriter: new () => Rewriter

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** Long enough that a page load rarely pays for the round trip, short enough that a rename lands. */
const META_CACHE_SECONDS = 300

/**
 * How long the API has to answer before the document goes out with generic
 * tags. The page must not wait on a preview: nobody opening a dashboard cares
 * what its link unfurls as.
 */
const API_TIMEOUT_MS = 1500

/** Cache entry shape. `meta` absent is the cached "this link has no preview". */
const CachedMeta = Schema.Struct({ meta: Schema.optionalKey(ShareOgMetaResponse) })
const decodeCachedMeta = Schema.decodeUnknownEffect(Schema.fromJsonString(CachedMeta))

const cacheCall = <A>(message: string, call: () => Promise<A>) =>
	Effect.tryPromise({ try: call, catch: (cause) => new ShareOgCacheError({ message, cause }) })

/** WebCrypto's SHA-256 does not fail on a string; a rejection here is a defect. */
const digest = (value: string) =>
	Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).pipe(
		Effect.map((bytes) =>
			Arr.join(
				Arr.map([...new Uint8Array(bytes)], (byte) => Str.padStart(2, "0")(byte.toString(16))),
				"",
			),
		),
	)

/** A 4xx (no such public link) is a cacheable negative; a 408, 429 or 5xx is retried next load. */
const isNegative = (status: number): boolean =>
	status >= 400 && status < 500 && status !== 408 && status !== 429

/**
 * The API's answer for a link: `Some(Some(meta))` for a preview, `Some(None)` for a
 * cacheable "no preview", and `None` for an answer not worth caching.
 */
const askApiForMeta = (api: ApiTarget, token: string) =>
	postToApi(api, "/v2/share/og-meta", { token }, API_TIMEOUT_MS, (response) =>
		response.status >= 200 && response.status < 300
			? Effect.map(HttpClientResponse.schemaBodyJson(ShareOgMetaResponse)(response), (meta) =>
					Option.some(Option.some(meta)),
				)
			: Effect.succeed(
					isNegative(response.status) ? Option.some(Option.none<ShareOgMeta>()) : Option.none(),
				),
	).pipe(
		// A timeout or a network failure is not cached: the next request should
		// try again rather than serve the generic card for the next five minutes.
		Effect.orElseSucceed(() => Option.none()),
	)

/**
 * A link's preview tags, or `None` for every link that has none: an org-only
 * link, a revoked one, an unknown one, or an API that did not answer.
 *
 * Cached in the Worker's own cache rather than through `fetch` semantics,
 * because this is a POST and POSTs are not cacheable. The key is a GET against
 * a synthetic host built from a digest of the token, so the token is never a
 * cache key and cannot be read back out of one.
 */
export const fetchShareOgMeta = (
	api: ApiTarget,
	token: string,
): Effect.Effect<Option.Option<ShareOgMeta>, never, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		// The cache is an optimisation: one that will not open or read is a miss, never a failed page.
		const cache = yield* cacheCall("Could not open the share meta cache", () =>
			caches.open("share-og-meta"),
		).pipe(Effect.tapError(logCacheFailure), Effect.option)
		const key = new Request(`https://share-og-meta.invalid/${yield* digest(token)}`)

		const hit = Option.isNone(cache) ? Option.none() : yield* readCached(cache.value, key)
		if (Option.isSome(hit)) return hit.value

		const answer = yield* askApiForMeta(api, token)
		if (Option.isNone(answer)) return Option.none()
		const meta = answer.value

		// The negative answer is cached too, and for the same reason as the positive
		// one — an org-only board is the case a crawler retries hardest. It is stored
		// as a body rather than as a 204, because the Cache API refuses to store a
		// null-body status and the `put` rejects.
		if (Option.isSome(cache)) {
			yield* cacheCall("Could not store a share meta entry", () =>
				cache.value.put(
					key,
					new Response(
						encodeJson(
							Option.match(meta, { onNone: () => ({}), onSome: (value) => ({ meta: value }) }),
						),
						{
							headers: {
								"content-type": "application/json",
								"cache-control": `max-age=${META_CACHE_SECONDS}`,
							},
						},
					),
				),
			).pipe(Effect.ignore)
		}

		return meta
	})

const logCacheFailure = (error: ShareOgCacheError) =>
	Effect.logWarning(error.message).pipe(Effect.annotateLogs({ "error.type": error._tag }))

/** A cached answer (itself "no preview" or a preview), or `None` on a miss or an entry that will not read. */
const readCached = (cache: Cache, key: Request) =>
	Effect.gen(function* () {
		const cached = yield* cacheCall("Could not read the share meta cache", () => cache.match(key))
		if (cached === undefined) return Option.none<Option.Option<ShareOgMeta>>()
		const text = yield* cacheCall("Could not read a cached share meta entry", () => cached.text())
		const entry = yield* decodeCachedMeta(text).pipe(
			Effect.mapError(
				(cause) =>
					new ShareOgCacheError({ message: "A cached share meta entry did not decode", cause }),
			),
		)
		return Option.some(Option.fromUndefinedOr(entry.meta))
	}).pipe(
		Effect.tapError(logCacheFailure),
		Effect.orElseSucceed(() => Option.none<Option.Option<ShareOgMeta>>()),
	)

/** Rewrites the shell's placeholder tags in place. */
export const shareOgMetaRewriter = (meta: ShareOgMeta, origin: string): Rewriter => {
	const replacements = ogMetaReplacements(meta, origin)

	return new HTMLRewriter()
		.on("title", {
			element(element) {
				element.setInnerContent(meta.title)
			},
		})
		.on("meta", {
			element(element) {
				const key = element.getAttribute("property") ?? element.getAttribute("name")
				const replacement = key === null ? undefined : replacements.get(key)
				if (replacement !== undefined) element.setAttribute("content", replacement)
			},
		})
		.on("head", {
			element(element) {
				element.append(ogMetaAdditions(meta), { html: true })
			},
		})
}

/** Big enough for a 30px avatar at 2×; anything larger is not a logo. */
const MAX_LOGO_BYTES = Num.multiply(512, 1024)

const tooLarge = () =>
	new OrgLogoRejectedError({ message: `The organization logo is over ${MAX_LOGO_BYTES} bytes` })

/** The whole stream, failing (and so cancelling the body) once it passes `limit` bytes. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
	Stream.runFoldEffect(
		body,
		() => ({ total: 0, chunks: Arr.empty<Uint8Array>() }),
		(acc, chunk) =>
			Num.sum(acc.total, chunk.byteLength) > limit
				? Effect.fail(tooLarge())
				: Effect.succeed({
						total: Num.sum(acc.total, chunk.byteLength),
						chunks: Arr.append(acc.chunks, chunk),
					}),
	).pipe(
		Effect.map(({ total, chunks }) => {
			const data = new Uint8Array(total)
			Arr.reduce(chunks, 0, (offset, chunk) => {
				data.set(chunk, offset)
				return Num.sum(offset, chunk.byteLength)
			})
			return data
		}),
	)

const isHttps = (url: string): boolean => URL.canParse(url) && new URL(url).protocol === "https:"

/**
 * The org's logo, fetched so the renderer never has to.
 *
 * The URL comes from the org directory by way of our own API, but it is still
 * an outbound fetch driven by stored data, so it is bounded on every axis that
 * matters: https only, one timeout, one size cap, and a failure that costs the
 * card its avatar rather than its render.
 */
const fetchOrgLogo = (
	url: string,
): Effect.Effect<Option.Option<EmbeddedImage>, never, HttpClient.HttpClient> =>
	(isHttps(url)
		? withFetchClient(globalThis.fetch, API_TIMEOUT_MS, (client) =>
				Effect.gen(function* () {
					const response = yield* client.get(url)
					if (response.status < 200 || response.status >= 300) return Option.none<EmbeddedImage>()
					if (Number(response.headers["content-length"] ?? 0) > MAX_LOGO_BYTES)
						return yield* tooLarge()
					const data = yield* readCapped(response.stream, MAX_LOGO_BYTES)
					return Option.some({ src: url, data })
				}),
			)
		: Effect.succeed(Option.none<EmbeddedImage>())
	).pipe(Effect.orElseSucceed(() => Option.none()))

/**
 * The preview image itself.
 *
 * 404 with no body for everything that is not a live public link — the same
 * uniformity the share API keeps, for the same reason: an image URL must not
 * answer "did this link exist" for someone who kept a copy after it was
 * revoked.
 */
export const renderShareOgImage = (
	api: ApiTarget,
	ogId: string,
	assets: AssetFetcher,
): Effect.Effect<Response, OgRenderError, OgRenderer | HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const answer = yield* postToApi(api, "/v2/share/og-card", { ogId }, API_TIMEOUT_MS, (response) =>
			response.status >= 200 && response.status < 300
				? Effect.asSome(HttpClientResponse.schemaBodyJson(ShareOgCardResponse)(response))
				: Effect.succeed(Option.none<ShareOgCardResponse>()),
		).pipe(Effect.orElseSucceed(() => Option.none()))
		if (Option.isNone(answer)) return new Response(null, { status: 404 })
		const card = answer.value

		const logo =
			card.org?.imageUrl === undefined
				? Option.none<EmbeddedImage>()
				: yield* fetchOrgLogo(card.org.imageUrl)
		// A logo that would not load is dropped rather than left as a reference the
		// renderer cannot resolve: the org then draws as its lettered tile.
		const org = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(card.org), (org) =>
				Option.isNone(logo) ? { name: org.name } : org,
			),
		)

		const png = yield* renderOgCard(
			ogCardNode(org === undefined ? card : { ...card, org }),
			assets,
			Option.toArray(logo),
		)

		return new Response(png, {
			headers: {
				"content-type": "image/png",
				// Long enough at the edge that a link doing the rounds costs one render,
				// short enough that a renamed board catches up within the day.
				"cache-control": "public, max-age=300, s-maxage=86400",
			},
		})
	})
