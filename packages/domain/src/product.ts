import { Array as Arr, Option, Result, Schema, String as Str } from "effect"
import { type MapleRegion, organizationRegionMetadata } from "./organization-regions"

/**
 * A product the same servers ship under, with its own dashboard on the same API, Clerk users and
 * orgs. Maple is the default and is implicit; others come from the `MAPLE_PRODUCTS` setting.
 */
export const ProductId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)).pipe(
	Schema.brand("@maple/ProductId"),
	Schema.annotate({ identifier: "@maple/ProductId", title: "Product ID" }),
)
export type ProductId = typeof ProductId.Type

export const MAPLE_PRODUCT_ID: ProductId = Schema.decodeSync(ProductId)("maple")

/** A display name: no control characters, quotes or angle brackets, as it lands in mail headers. */
const DisplayName = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\p{Cc}"<>\\]+$/u))

/** One configured product besides Maple. */
export const ProductConfig = Schema.Struct({
	id: ProductId,
	/** The name as it reads in a sentence ("Open in <name>"). */
	name: DisplayName,
	/** The product's dashboard base URL; its origin is how the API recognises the app. */
	appUrl: Schema.String,
	/** The display name its emails are sent under; the address stays the deploy's. */
	emailFromName: DisplayName,
	/** Billing plan ids sold under this product. */
	planIds: Schema.Array(Schema.String),
	/** A hosted PNG for the email header; Maple's mark when absent. */
	emailMarkUrl: Schema.optionalKey(Schema.String),
})
export type ProductConfig = typeof ProductConfig.Type

export const Products = Schema.Array(ProductConfig)
export type Products = typeof Products.Type

const decodeProductsJson = Schema.decodeUnknownResult(Schema.fromJsonString(Products))

/** An absolute http(s) URL's origin (scheme, host and port), or none for anything else. */
const httpOriginOf = (raw: string): Option.Option<string> =>
	Option.liftThrowable(() => new URL(Str.trim(raw)))().pipe(
		Option.filter((url) => url.protocol === "https:" || url.protocol === "http:"),
		Option.map((url) => url.origin),
	)

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]

/**
 * An app URL fit to trust: https (http only on this machine), no credentials, query or fragment,
 * not even an empty `?` or `#` (which `URL` reports as no query or fragment).
 */
const isTrustableAppUrl = (raw: string): boolean =>
	!Str.includes("?")(raw) &&
	!Str.includes("#")(raw) &&
	Option.exists(
		Option.liftThrowable(() => new URL(Str.trim(raw)))(),
		(url) =>
			(url.protocol === "https:" ||
				(url.protocol === "http:" &&
					(Arr.contains(LOCAL_HOSTS, url.hostname) || Str.endsWith(".localhost")(url.hostname)))) &&
			url.username === "" &&
			url.password === "" &&
			url.search === "" &&
			url.hash === "",
	)

/** Whether any value repeats. */
const hasRepeats = (values: ReadonlyArray<string>) => Arr.dedupe(values).length !== values.length

/**
 * The `MAPLE_PRODUCTS` setting (JSON array): absent or blank is none, so only Maple. Fails with a
 * message for bad JSON, a product with Maple's id or name, a repeated id, app origin or plan, an app
 * on Maple's own origin (`mapleAppUrl`), or an app URL that is not https (http only on this machine)
 * or carries credentials, a query or a fragment. App URLs come back trimmed, as validated.
 */
export const parseProducts = (
	raw: string | undefined,
	mapleAppUrl?: string,
): Result.Result<Products, string> => {
	const text = Str.trim(raw ?? "")
	if (text === "") return Result.succeed([])
	return Result.flatMap(
		Result.mapError(decodeProductsJson(text), (issue) => `MAPLE_PRODUCTS is invalid: ${String(issue)}`),
		(decoded): Result.Result<Products, string> => {
			const products = Arr.map(decoded, (product) => ({ ...product, appUrl: Str.trim(product.appUrl) }))
			const ids = Arr.map(products, (product) => product.id)
			if (Arr.contains(ids, MAPLE_PRODUCT_ID)) {
				return Result.fail("MAPLE_PRODUCTS must not configure the maple product")
			}
			if (hasRepeats(ids)) {
				return Result.fail("MAPLE_PRODUCTS has a repeated product id")
			}
			// Emails and alerts tell Maple apart from a product by name.
			if (Arr.some(products, (product) => Str.toLowerCase(Str.trim(product.name)) === "maple")) {
				return Result.fail("MAPLE_PRODUCTS must not name a product Maple")
			}
			const badUrl = Arr.findFirst(products, (product) => !isTrustableAppUrl(product.appUrl))
			if (Option.isSome(badUrl)) {
				return Result.fail(
					`MAPLE_PRODUCTS: ${badUrl.value.id} needs an https appUrl with no credentials, query or fragment`,
				)
			}
			if (
				hasRepeats(Arr.flatMap(products, (product) => Option.toArray(httpOriginOf(product.appUrl))))
			) {
				return Result.fail("MAPLE_PRODUCTS has two products on the same app origin")
			}
			const mapleOrigin = mapleAppUrl === undefined ? Option.none() : httpOriginOf(mapleAppUrl)
			if (
				Arr.some(products, (product) =>
					Option.exists(mapleOrigin, (origin) =>
						Option.contains(httpOriginOf(product.appUrl), origin),
					),
				)
			) {
				return Result.fail("MAPLE_PRODUCTS puts a product on Maple's own app origin")
			}
			if (hasRepeats(Arr.flatMap(products, (product) => product.planIds))) {
				return Result.fail("MAPLE_PRODUCTS lists a plan under two products")
			}
			return Result.succeed(products)
		},
	)
}

export const productById = (products: Products, id: ProductId): Option.Option<ProductConfig> =>
	Arr.findFirst(products, (product) => product.id === id)

/** The product whose app is exactly `origin` (scheme, host and port); none for Maple or anything else. */
export const productOfOrigin = (
	products: Products,
	origin: string | undefined,
): Option.Option<ProductConfig> =>
	origin === undefined
		? Option.none()
		: Option.flatMap(httpOriginOf(origin), (candidate) =>
				Arr.findFirst(products, (product) =>
					Option.contains(httpOriginOf(product.appUrl), candidate),
				),
			)

/** The product a billing plan is sold under: the one listing it, else Maple. */
export const productOfPlan = (products: Products, planId: string): ProductId =>
	Option.match(
		Arr.findFirst(products, (product) => Arr.contains(product.planIds, planId)),
		{ onNone: () => MAPLE_PRODUCT_ID, onSome: (product) => product.id },
	)

/**
 * Clerk organization public metadata's `product` key names a non-Maple product. Absent means
 * Maple, so every organization made before products stays one.
 */
const decodeProductMetadata = Schema.decodeUnknownOption(Schema.Struct({ product: ProductId }))

/** The product an organization's public metadata (untrusted JSON) names; Maple otherwise. */
export const organizationProductOf = (metadata: unknown): ProductId =>
	Option.match(decodeProductMetadata(metadata), {
		onNone: () => MAPLE_PRODUCT_ID,
		onSome: ({ product }) => product,
	})

/** A new organization's public metadata: its region, and its product when not Maple. */
export const organizationCreationMetadata = (
	region: MapleRegion,
	productId: ProductId,
): { readonly regions: ReadonlyArray<MapleRegion>; readonly product?: ProductId } => {
	const metadata = organizationRegionMetadata(region)
	return productId === MAPLE_PRODUCT_ID ? metadata : { ...metadata, product: productId }
}

/** What anyone may read about a product: the sign-in page shows it before there is a session. */
export const PublicProduct = Schema.Struct({
	id: ProductId,
	name: Schema.String,
	appUrl: Schema.String,
	/** `emailMarkUrl`: a public image the sign-in page shows beside the name. */
	markUrl: Schema.optionalKey(Schema.String),
})
export type PublicProduct = typeof PublicProduct.Type

/** A product's public fields only; plans and email settings stay server side. */
export const publicProductOf = (product: ProductConfig): PublicProduct =>
	product.emailMarkUrl === undefined
		? { id: product.id, name: product.name, appUrl: product.appUrl }
		: { id: product.id, name: product.name, appUrl: product.appUrl, markUrl: product.emailMarkUrl }

/**
 * The product `raw` (an absolute URL, as a `redirect_url`) leads into: its origin must be exactly
 * a product's app origin, and it must carry no credentials. None for anything else.
 */
export const productOfRedirect = <P extends Pick<ProductConfig, "appUrl">>(
	products: ReadonlyArray<P>,
	raw: string | undefined | null,
): Option.Option<P> =>
	Option.liftThrowable(() => new URL(Str.trim(raw ?? "")))().pipe(
		Option.filter((url) => url.username === "" && url.password === ""),
		Option.flatMap((url) =>
			Arr.findFirst(products, (product) => Option.contains(httpOriginOf(product.appUrl), url.origin)),
		),
	)
