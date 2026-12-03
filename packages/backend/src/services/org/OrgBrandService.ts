import * as Clerk from "@distilled.cloud/clerk"
/**
 * Which product an organization signed up through: Maple, or Safesight (Clerk organization public
 * metadata `brand: "safesight"`, set when the org is created from the Safesight app). Links built
 * for the org (tickets, alert and overdue notices, emails) open that product's dashboard, and its
 * emails carry that product's name.
 *
 * A brand only picks links and names, never access (that is `SecurityProductAccess`), so it is
 * harmless for an org to set its own, and an unreadable org is a Maple org for a short while.
 */
import { BRANDS, type BrandId, organizationBrandOf } from "@maple/domain/brand"
import type { OrgId } from "@maple/domain/http"
import { Cache, Duration, Effect, Exit, Layer, Option, Context, String as Str } from "effect"
import { clerkApiFor } from "@maple/auth"
import { Env } from "@maple/backend/platform/Env"
import { type AppOriginsConfig, appBaseUrlOf } from "@maple/backend/platform/app-origins"

/** A brand is set once, at creation, so an answer is reused for a while. */
const BRAND_TTL = Duration.minutes(10)
/** A failed or slow read is retried sooner. */
const UNREAD_TTL = Duration.minutes(1)
/** Links are on the delivery path: a slow Clerk read gives up and links to Maple. */
export const BRAND_READ_TIMEOUT = Duration.seconds(2)
const BRAND_CACHE_CAPACITY = 5_000

/** Where an org's links go and what its emails are signed as. */
export interface OrgLinks {
	readonly brand: BrandId
	/** The dashboard base URL (no trailing slash) the org's links open. */
	readonly baseUrl: string
	/** The sender name for the org's emails; none keeps the deploy's default (Maple). */
	readonly fromName: string | undefined
}

export interface OrgBrandServiceApi {
	/** Never fails: an org whose metadata cannot be read in time links to Maple for that call. */
	readonly links: (orgId: OrgId) => Effect.Effect<OrgLinks>
}

/** An org's Clerk public metadata, or none when it could not be read. */
type MetadataReader = (orgId: OrgId) => Effect.Effect<Option.Option<unknown>>

/** The sender name a brand's emails carry; none keeps the deploy's default (Maple). */
export const fromNameOf = (brand: BrandId): string | undefined =>
	brand === "maple" ? undefined : BRANDS[brand].name

const linksOf = (env: AppOriginsConfig, brand: BrandId): OrgLinks => ({
	brand,
	baseUrl: appBaseUrlOf(env, brand),
	fromName: fromNameOf(brand),
})

const makeWith = (readMetadata: MetadataReader) =>
	Effect.gen(function* () {
		const env = yield* Env
		const brands = yield* Cache.makeWith(
			(orgId: OrgId) =>
				readMetadata(orgId).pipe(
					// A slow read falls back to Maple like a failed one, and says so.
					Effect.timeoutOrElse({
						duration: BRAND_READ_TIMEOUT,
						orElse: () =>
							Effect.logWarning("The organization's brand read timed out; using Maple").pipe(
								Effect.annotateLogs({ orgId }),
								Effect.as(Option.none<unknown>()),
							),
					}),
					Effect.map((answer) => Option.map(answer, organizationBrandOf)),
				),
			{
				capacity: BRAND_CACHE_CAPACITY,
				timeToLive: (exit) =>
					Exit.isSuccess(exit) && Option.isSome(exit.value) ? BRAND_TTL : UNREAD_TTL,
			},
		)

		const links = Effect.fn("OrgBrandService.links")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			// No Safesight app on this deploy: every org links to Maple, so skip the read.
			if (Option.isNone(env.MAPLE_SAFESIGHT_APP_BASE_URL)) return linksOf(env, "maple")
			const answer = yield* Cache.get(brands, orgId)
			const brand = Option.getOrElse(answer, (): BrandId => "maple")
			yield* Effect.annotateCurrentSpan({ "maple.org.brand": brand })
			return linksOf(env, brand)
		})

		return { links } satisfies OrgBrandServiceApi
	})

export class OrgBrandService extends Context.Service<OrgBrandService, OrgBrandServiceApi>()(
	"@maple/backend/services/org/OrgBrandService",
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
									"Could not read the organization's brand; using Maple",
								).pipe(
									Effect.annotateLogs({ orgId, error: error.message }),
									Effect.as(Option.none<unknown>()),
								),
							),
						)
			}
			return yield* makeWith(readMetadata)
		}),
	},
) {
	/** `Env` comes from the app root. */
	static readonly layer = Layer.effect(this, this.make)

	/** The real service over a given metadata read, for tests. `Env` from the caller. */
	static readonly withReader = (readMetadata: MetadataReader) => Layer.effect(this, makeWith(readMetadata))

	/** Every org on one brand, against the given dashboards, for tests. */
	static readonly fixed = (
		brand: BrandId,
		urls: { readonly maple: string; readonly safesight: string } = {
			maple: "https://app.maple.test",
			safesight: "https://app.safesight.test",
		},
	) =>
		Layer.succeed(this, {
			links: () =>
				Effect.succeed({
					brand,
					baseUrl: urls[brand],
					fromName: fromNameOf(brand),
				}),
		})
}
