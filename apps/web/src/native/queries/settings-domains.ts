// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Domains tab's read: the active Clerk organization's domains, off clerk-js. */
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import {
	type ClerkOrganizationDomainResource,
	clerkTry,
	currentClerkOrganization,
} from "../../platform/clerk"

/** Who joins from a verified domain, as Clerk holds it. */
export const ClerkEnrollment = Schema.Literals([
	"automatic_invitation",
	"automatic_suggestion",
	"manual_invitation",
])
export type ClerkEnrollment = typeof ClerkEnrollment.Type

export const DomainRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	isVerified: Schema.Boolean,
	enrollment: ClerkEnrollment,
	/** The address the last code went to, `null` before one was sent. */
	affiliationEmail: Schema.NullOr(Schema.String),
})
export type DomainRow = typeof DomainRow.Type

/** A domain was added, verified, re-enrolled or removed: the list reads again. */
export const DomainsTag = Query.Tag("clerkDomains")

/** Clerk's page cap; an organization claims a handful of domains, so one page is the list. */
const PAGE_SIZE = 100

export const toDomainRow = (domain: ClerkOrganizationDomainResource): DomainRow => ({
	id: domain.id,
	name: domain.name,
	isVerified: domain.verification?.status === "verified",
	enrollment: domain.enrollmentMode,
	affiliationEmail: domain.affiliationEmailAddress,
})

export const domainsPage = currentClerkOrganization.pipe(
	Effect.flatMap((organization) =>
		clerkTry("Couldn't load domains", () => organization.getDomains({ pageSize: PAGE_SIZE })),
	),
)

export class ListDomains extends Query.Service<ListDomains>()("maple/ListDomains", {
	args: { orgId: Schema.String },
	success: Schema.Array(DomainRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DomainsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			domainsPage.pipe(
				Effect.mapBoth({
					onSuccess: (page) => Arr.map(page.data, toDomainRow),
					onFailure: toLoadFailure,
				}),
			),
		),
	)
}
