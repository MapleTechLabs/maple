/**
 * The org switcher's values and the org writes behind it: switch (then reload, or land on the org's
 * region), create. `native/kit/OrgSwitcher` and the create-org screen use them.
 */
import { CreateOrganizationRequest } from "@maple/domain/http"
import type { MapleRegion } from "@maple/domain/organization-regions"
import { Cause, Effect, Option, Schema, String as Str } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { activateOrganization, type ClerkActionError, setActiveOrganization } from "../../../platform/clerk"
import { currentRegion, regionAppUrl } from "../../../platform/region"

export const ORG_PREFIX = "org:"
export const CREATE_VALUE = "create"
export const NAMESPACE_SUBMENU = "namespace"
export const ALL_NAMESPACES = "*"
export const NAMESPACE_PREFIX = "ns:"

/** Where switching to an org lands: its own region's dashboard, else a reload of this one. */
export const switchTargetOf = (organization: {
	readonly homeRegion: "us" | "eu"
	readonly isRegionOpen: boolean
}): string | null =>
	organization.isRegionOpen || organization.homeRegion === currentRegion
		? null
		: (regionAppUrl(organization.homeRegion) ?? null)

/** The create dialog's ending: another region's dashboard for an org created there, else a reload. */
export const createdTargetOf = (
	region: MapleRegion,
	appUrlOf: (region: MapleRegion) => string | undefined = regionAppUrl,
): string | null => (region === currentRegion ? null : (appUrlOf(region) ?? null))

const landOn = (targetUrl: string | null): Effect.Effect<void> =>
	targetUrl === null
		? Effect.sync(() => window.location.reload())
		: Effect.sync(() => window.location.assign(`${targetUrl}/`))

/** `setActive`, then a reload of this dashboard or the region's own app. */
export const switchToOrganization = (orgId: string, targetUrl: string | null): Effect.Effect<void> =>
	setActiveOrganization(orgId).pipe(Effect.andThen(landOn(targetUrl)))

/** As `switchToOrganization`, but a refused `setActive` fails instead of reloading onto no org. */
export const openOrganization = (
	orgId: string,
	targetUrl: string | null,
): Effect.Effect<void, ClerkActionError> =>
	activateOrganization(orgId).pipe(Effect.andThen(landOn(targetUrl)))

export class OrganizationCreateError extends Schema.TaggedError<OrganizationCreateError>()(
	"@maple/web/OrganizationCreateError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** `organizationCreation.create`: the new org's id; it starts life with its region set. */
export const createOrganization = (
	name: string,
	region: MapleRegion,
): Effect.Effect<string, OrganizationCreateError, MapleInternalApiClient> =>
	Effect.gen(function* () {
		const client = yield* MapleInternalApiClient
		const result = yield* client.organizationCreation.create({
			payload: new CreateOrganizationRequest({ name: Str.trim(name), region }),
		})
		return result.orgId
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.fail(
				new OrganizationCreateError({
					message: Option.match(Cause.findErrorOption(cause), {
						onNone: () => "Couldn't create organization",
						onSome: (error) => error.message,
					}),
					cause,
				}),
			),
		),
	)
