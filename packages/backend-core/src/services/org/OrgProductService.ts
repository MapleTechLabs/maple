import * as Clerk from "@distilled.cloud/clerk"
/**
 * Which product an organization signed up through: Maple, or one configured in `MAPLE_PRODUCTS`
 * (Clerk organization public metadata `product`, set when the org is created from that product's
 * app). Links built for the org (tickets, alert and overdue notices, digests) open that product's
 * dashboard, and its emails carry that product's name.
 *
 * A product only picks links and names, never access (that is `SecurityProductAccess`), so it is
 * harmless for an org to set its own, and an unreadable org is a Maple org for a short while.
 */
import {
	MAPLE_PRODUCT_ID,
	type ProductConfig,
	type ProductId,
	organizationProductOf,
	productById,
} from "@maple/domain/product"
import type { OrgId } from "@maple/domain/http"
import { Cache, Duration, Effect, Exit, Layer, Option, Context, String as Str } from "effect"
import { clerkApiFor } from "@maple/auth"
import { Env } from "@maple/backend-platform/Env"
import { type AppOriginsConfig, appBaseUrlOf, rebaseAppUrl } from "@maple/backend-platform/app-origins"
import type { EmailBrand } from "@maple/email/brand"

/** A product is set once, at creation, so an answer is reused for a while. */
const PRODUCT_TTL = Duration.minutes(10)
/** A failed or slow read is retried sooner. */
const UNREAD_TTL = Duration.minutes(1)
/** Links are on the delivery path: a slow Clerk read gives up and links to Maple. */
export const PRODUCT_READ_TIMEOUT = Duration.seconds(2)
const PRODUCT_CACHE_CAPACITY = 5_000

/** Where an org's links go and what its emails are signed as. */
export interface OrgLinks {
	readonly productId: ProductId
	/** The product's name as it reads in a sentence ("Open in <name>"). */
	readonly name: string
	/** The dashboard base URL (no trailing slash) the org's links open. */
	readonly baseUrl: string
	/** The sender name for the org's emails; none keeps the deploy's default (Maple). */
	readonly fromName: string | undefined
	/** The email header mark for a non-Maple product; none keeps Maple's. */
	readonly emailMarkUrl: string | undefined
}

export interface OrgProductServiceApi {
	/** Never fails: an org whose metadata cannot be read in time links to Maple for that call. */
	readonly links: (orgId: OrgId) => Effect.Effect<OrgLinks>
	readonly deliveryLinks: ReturnType<typeof makeDeliveryLinks>
}

/** Resolve branding and the destination for links queued on the default dashboard together. */
export const makeDeliveryLinks =
	(links: (orgId: OrgId) => Effect.Effect<OrgLinks>, appBaseUrl: string) => (orgId: OrgId) =>
		Effect.map(links(orgId), (product) => ({
			...product,
			rebase: (url: string) => rebaseAppUrl(url, appBaseUrl, product.baseUrl),
		}))

/** An org's Clerk public metadata, or none when it could not be read. */
type MetadataReader = (orgId: OrgId) => Effect.Effect<Option.Option<unknown>>

/** An org's links for a product id: a product the config no longer lists is Maple. */
const linksOf = (config: AppOriginsConfig, productId: ProductId): OrgLinks =>
	Option.match(productById(config.products, productId), {
		onNone: () => ({
			productId: MAPLE_PRODUCT_ID,
			name: "Maple",
			baseUrl: appBaseUrlOf(config, MAPLE_PRODUCT_ID),
			fromName: undefined,
			emailMarkUrl: undefined,
		}),
		onSome: (product: ProductConfig) => ({
			productId: product.id,
			name: product.name,
			baseUrl: appBaseUrlOf(config, product.id),
			fromName: product.emailFromName,
			emailMarkUrl: product.emailMarkUrl,
		}),
	})

/** What an org's emails are branded as: its product's name and mark. */
export const emailBrandOf = (links: Pick<OrgLinks, "name" | "emailMarkUrl">): EmailBrand => ({
	name: links.name,
	markSrc: links.emailMarkUrl,
})

const makeWith = (readMetadata: MetadataReader, env: AppOriginsConfig) =>
	Effect.gen(function* () {
		const products = yield* Cache.makeWith(
			(orgId: OrgId) =>
				readMetadata(orgId).pipe(
					// A slow read falls back to Maple like a failed one, and says so.
					Effect.timeoutOrElse({
						duration: PRODUCT_READ_TIMEOUT,
						orElse: () =>
							Effect.logWarning("The organization's product read timed out; using Maple").pipe(
								Effect.annotateLogs({ orgId }),
								Effect.as(Option.none<unknown>()),
							),
					}),
					Effect.map((answer) => Option.map(answer, organizationProductOf)),
				),
			{
				capacity: PRODUCT_CACHE_CAPACITY,
				timeToLive: (exit) =>
					Exit.isSuccess(exit) && Option.isSome(exit.value) ? PRODUCT_TTL : UNREAD_TTL,
			},
		)

		const links = Effect.fn("OrgProductService.links")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			// Only Maple on this deploy: every org links to Maple, so skip the read.
			if (env.products.length === 0) return linksOf(env, MAPLE_PRODUCT_ID)
			const answer = yield* Cache.get(products, orgId)
			const productId = Option.getOrElse(answer, () => MAPLE_PRODUCT_ID)
			yield* Effect.annotateCurrentSpan({ "maple.org.product": productId })
			return linksOf(env, productId)
		})

		return {
			links,
			deliveryLinks: makeDeliveryLinks(links, env.MAPLE_APP_BASE_URL),
		} satisfies OrgProductServiceApi
	})

export class OrgProductService extends Context.Service<OrgProductService, OrgProductServiceApi>()(
	"@maple/backend/services/org/OrgProductService",
	{
		make: Effect.gen(function* () {
			const env = yield* Env
			const readMetadata: MetadataReader = (orgId) => {
				// Read per call, not at construction: services that never build a link need no auth config.
				const clerk = Str.toLowerCase(env.MAPLE_AUTH_MODE) === "clerk" ? clerkApiFor(env) : undefined
				return clerk === undefined
					? Effect.succeedNone
					: clerk.run(Clerk.getOrganization({ organization_id: orgId })).pipe(
							Effect.map((organization): Option.Option<unknown> =>
								Option.some(organization.public_metadata),
							),
							Effect.catch((error) =>
								Effect.logWarning(
									"Could not read the organization's product; using Maple",
								).pipe(
									Effect.annotateLogs({ orgId, error: error.message }),
									Effect.as(Option.none<unknown>()),
								),
							),
						)
			}
			return yield* makeWith(readMetadata, env)
		}),
	},
) {
	/** `Env` comes from the app root. */
	static readonly layer = Layer.effect(this, this.make)

	/** The real service over a given metadata read and dashboards, for tests. */
	static readonly withReader = (readMetadata: MetadataReader, config: AppOriginsConfig) =>
		Layer.effect(this, makeWith(readMetadata, config))

	/** Every org on fixed links, for tests. Maple's on `https://app.maple.test` by default. */
	static readonly fixed = (overrides: Partial<OrgLinks> = {}, appBaseUrl = "https://app.maple.test") => {
		const links = () =>
			Effect.succeed({
				productId: MAPLE_PRODUCT_ID,
				name: "Maple",
				baseUrl: appBaseUrl,
				fromName: undefined,
				emailMarkUrl: undefined,
				...overrides,
			})
		return Layer.succeed(this, { links, deliveryLinks: makeDeliveryLinks(links, appBaseUrl) })
	}
}
