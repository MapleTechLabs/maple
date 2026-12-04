/**
 * The dashboards one deploy serves: Maple's (`MAPLE_APP_BASE_URL`) and each configured product's
 * (`MAPLE_PRODUCTS`), all over the same API. An org's product picks which one its links open.
 */
import {
	MAPLE_PRODUCT_ID,
	type ProductId,
	type Products,
	productById,
	productOfOrigin,
} from "@maple/domain/product"
import { Array as Arr, Context, Option, String as Str } from "effect"

export interface AppOriginsConfig {
	readonly MAPLE_APP_BASE_URL: string
	readonly products: Products
}

const withoutTrailingSlash = Str.replace(/\/+$/, "")

/** Whether `origin` is exactly a configured product's app origin (scheme, host and port). */
export const isProductAppOrigin = (origin: string, config: AppOriginsConfig): boolean =>
	Option.isSome(productOfOrigin(config.products, origin))

/** The product a browser request came from, by its `Origin` header; Maple unless it matches one exactly. */
export const productOfRequestOrigin = (origin: string | undefined, config: AppOriginsConfig): ProductId =>
	Option.match(productOfOrigin(config.products, origin), {
		onNone: () => MAPLE_PRODUCT_ID,
		onSome: (product) => product.id,
	})

/** The dashboard base URL (no trailing slash) a product's links go to; an unknown one is Maple's. */
export const appBaseUrlOf = (config: AppOriginsConfig, productId: ProductId): string =>
	withoutTrailingSlash(
		Option.match(productById(config.products, productId), {
			onNone: () => config.MAPLE_APP_BASE_URL,
			onSome: (product) => product.appUrl,
		}),
	)

/**
 * A link built on one dashboard moved onto another: `url` keeps its path, query and fragment when
 * it starts with `fromBase`; anything else (another host, a lookalike prefix) is left as it is.
 */
export const rebaseAppUrl = (url: string, fromBase: string, toBase: string): string => {
	const from = withoutTrailingSlash(fromBase)
	const to = withoutTrailingSlash(toBase)
	if (from === to || !Str.startsWith(from)(url)) return url
	const rest = Str.slice(from.length)(url)
	return rest === "" || /^[/?#]/.test(rest) ? `${to}${rest}` : url
}

/**
 * OAuth states minted for a flow started in a product's app carry `<productId>.` in front. A
 * provider callback has no session, only the state, so this is how it knows which dashboard to
 * return to. It only picks among the deploy's own dashboards, so a forged marker gains nothing.
 */
export class OAuthStatePrefix extends Context.Reference<string>("@maple/backend/platform/OAuthStatePrefix", {
	defaultValue: () => "",
}) {}

/** The state prefix for a flow started from `productId`'s app; none for Maple. */
export const oauthStatePrefixOf = (productId: ProductId): string =>
	productId === MAPLE_PRODUCT_ID ? "" : `${productId}.`

/** The dashboard a provider callback hands its result to, chosen by the state's product marker. */
export const callbackDashboardBaseUrl = (config: AppOriginsConfig, state: string | null): string => {
	const marker = state === null ? undefined : Arr.head(Str.split(".")(state)).pipe(Option.getOrUndefined)
	const product =
		marker === undefined || state === marker
			? Option.none()
			: Arr.findFirst(config.products, (candidate) => candidate.id === marker)
	return Option.match(product, {
		onNone: () => withoutTrailingSlash(config.MAPLE_APP_BASE_URL),
		onSome: (found) => withoutTrailingSlash(found.appUrl),
	})
}
