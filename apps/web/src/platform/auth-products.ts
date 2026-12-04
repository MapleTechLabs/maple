/**
 * The products besides Maple that Maple's sign-in may send a user back to (`redirect_url` on a
 * product's app), read from the API's public list. Read only when such a `redirect_url` is present,
 * so Maple's own sign-in pays nothing; boot loads it before Clerk, which the allow-list feeds.
 */
import { validateInternalRedirect } from "@maple/ui/lib/sanitizers"
import { PublicProduct, productOfRedirect } from "@maple/domain/product"
import { Array as Arr, Duration, Effect, Option, Ref, Schema, String as Str } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { apiBaseUrl } from "./api-base-url"

const ProductsBody = Schema.Struct({ products: Schema.Array(PublicProduct) })

const LOOKUP_TIMEOUT = Duration.seconds(3)

/** Whether `href`'s `redirect_url` is an absolute URL on another origin: only then are products read. */
export const hasForeignRedirect = (href: string): boolean =>
	Option.liftThrowable(() => new URL(href))().pipe(
		Option.flatMapNullishOr((url) => url.searchParams.get("redirect_url")),
		Option.flatMap(Option.liftThrowable((raw: string) => new URL(raw))),
		Option.exists((target) => target.origin !== new URL(href).origin),
	)

const products = Ref.makeUnsafe<ReadonlyArray<PublicProduct>>([])

/** `GET /api/auth/products`; any failure or a 3 s wait is no products, so sign-in stays Maple's. */
const fetchProducts: Effect.Effect<ReadonlyArray<PublicProduct>> = HttpClient.get(
	`${apiBaseUrl}/api/auth/products`,
).pipe(
	Effect.flatMap(HttpClientResponse.schemaBodyJson(ProductsBody)),
	Effect.map((body) => body.products),
	Effect.timeout(LOOKUP_TIMEOUT),
	Effect.orElseSucceed((): ReadonlyArray<PublicProduct> => []),
	// Boot runs this outside the app's runtime, so it is its own entry point.
	// oxlint-disable-next-line effecttsgo/strict-effect-provide
	Effect.provide(FetchHttpClient.layer),
)

/** Reads the products when the page's `redirect_url` leaves this origin, and keeps them for the screens. */
export const loadAuthProducts = (href: string): Effect.Effect<ReadonlyArray<PublicProduct>> =>
	hasForeignRedirect(href)
		? Effect.tap(fetchProducts, (loaded) => Ref.set(products, loaded))
		: Effect.succeed([])

/** The redirect origins Clerk may send a user to: this one and each product's app. */
export const allowedRedirectOriginsOf = (
	origin: string,
	loaded: ReadonlyArray<PublicProduct>,
): ReadonlyArray<string> => [
	origin,
	...Arr.getSomes(
		Arr.map(loaded, (product) => Option.liftThrowable(() => new URL(product.appUrl).origin)()),
	),
]

/**
 * Where an auth screen lands: a same-origin path, or a configured product's app URL (absolute,
 * left by a full page load). `null` for anything else.
 */
export const authTargetOf = (
	loaded: ReadonlyArray<PublicProduct>,
	raw: string | undefined | null,
): string | null =>
	validateInternalRedirect(raw) ??
	Option.getOrNull(
		Option.flatMap(productOfRedirect(loaded, raw), () =>
			Option.liftThrowable(() => new URL(Str.trim(raw ?? "")).href)(),
		),
	)

/** The products boot read for this page (none when it read nothing). */
export const loadedAuthProducts = (): ReadonlyArray<PublicProduct> => Ref.getUnsafe(products)
