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

/** One configured product besides Maple. */
export const ProductConfig = Schema.Struct({
	id: ProductId,
	/** The name as it reads in a sentence ("Open in <name>"). */
	name: Schema.String.check(Schema.isMinLength(1)),
	/** The product's dashboard base URL; its origin is how the API recognises the app. */
	appUrl: Schema.String,
	/** The display name its emails are sent under; the address stays the deploy's. */
	emailFromName: Schema.String.check(Schema.isMinLength(1)),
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
export const httpOriginOf = (raw: string): Option.Option<string> =>
	Option.liftThrowable(() => new URL(Str.trim(raw)))().pipe(
		Option.filter((url) => url.protocol === "https:" || url.protocol === "http:"),
		Option.map((url) => url.origin),
	)

/**
 * The `MAPLE_PRODUCTS` setting (JSON array): absent or blank is none, so only Maple. Fails with a
 * message for bad JSON, a product named `maple`, a repeated id or an app URL that is not http(s).
 */
export const parseProducts = (raw: string | undefined): Result.Result<Products, string> => {
	const text = Str.trim(raw ?? "")
	if (text === "") return Result.succeed([])
	return Result.flatMap(
		Result.mapError(decodeProductsJson(text), (issue) => `MAPLE_PRODUCTS is invalid: ${String(issue)}`),
		(products): Result.Result<Products, string> => {
			const ids = Arr.map(products, (product) => product.id)
			if (Arr.contains(ids, MAPLE_PRODUCT_ID)) {
				return Result.fail("MAPLE_PRODUCTS must not configure the maple product")
			}
			if (Arr.dedupe(ids).length !== ids.length) {
				return Result.fail("MAPLE_PRODUCTS has a repeated product id")
			}
			const badUrl = Arr.findFirst(products, (product) => Option.isNone(httpOriginOf(product.appUrl)))
			if (Option.isSome(badUrl)) {
				return Result.fail(`MAPLE_PRODUCTS: ${badUrl.value.id} needs an http(s) appUrl`)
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
