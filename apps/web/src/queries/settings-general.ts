/** The General tab's reads: the active Clerk organization and its admins. */
import { MapleRegion, organizationHomeRegion } from "@maple/domain/organization-regions"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { listAdmins, otherAdminName } from "../pages/settings/shared/members"

export const OrgInfo = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	hasImage: Schema.Boolean,
	imageUrl: Schema.String,
	region: MapleRegion,
})
export type OrgInfo = typeof OrgInfo.Type

/** The admin count gates leaving; the first other admin's name fills the notice. */
export const AdminsInfo = Schema.Struct({
	count: Schema.Number,
	firstAdminName: Schema.NullOr(Schema.String),
})
export type AdminsInfo = typeof AdminsInfo.Type

/** The organization read; a rename or a logo change invalidates it. */
export const ClerkOrganizationTag = Query.Tag("clerkOrganization")

/** The active organization as Clerk holds it in the browser, `null` without one. */
export class ReadClerkOrganization extends Query.Service<ReadClerkOrganization>()(
	"maple/ReadClerkOrganization",
	{
		args: { orgId: Schema.String },
		success: Schema.NullOr(OrgInfo),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ClerkOrganizationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			Effect.sync((): OrgInfo | null => {
				const organization = window.Clerk?.organization ?? null
				return organization === null
					? null
					: {
							id: organization.id,
							name: organization.name,
							hasImage: organization.hasImage,
							imageUrl: organization.hasImage ? (organization.imageUrl ?? "") : "",
							region: organizationHomeRegion(organization.publicMetadata),
						}
			}),
		),
	)
}

/** The admins read; a role change or a removal invalidates it. */
export const OrganizationAdminsTag = Query.Tag("organizationAdmins")

/** How many admins (leaving needs another) and one who is not the viewer, for the notice. */
export class ReadOrganizationAdmins extends Query.Service<ReadOrganizationAdmins>()(
	"maple/ReadOrganizationAdmins",
	{
		args: { orgId: Schema.String },
		success: AdminsInfo,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [OrganizationAdminsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				listAdmins.pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.mapBoth({
						onSuccess: (admins): AdminsInfo => ({
							count: admins.length,
							firstAdminName: otherAdminName(admins, window.Clerk?.user?.id),
						}),
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}
