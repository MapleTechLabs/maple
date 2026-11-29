import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import type { ProductEventInput } from "./ProductEventsService"

/**
 * Clerk webhook payload → product event. Only `user.created` is mapped today
 * (`signup_completed`); everything else is acknowledged and ignored. The
 * schema is deliberately loose — Clerk adds fields freely and a decode failure
 * here would 400 a delivery we would otherwise have handled.
 *
 * No raw email leaves this module: `email_domain` is the only address-derived
 * attribute, and it is enough to separate consumer from company signups.
 */

const ClerkEmailAddress = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
	email_address: Schema.optionalKey(Schema.String),
})

const ClerkExternalAccount = Schema.Struct({
	provider: Schema.optionalKey(Schema.String),
})

export const ClerkUserCreatedData = Schema.Struct({
	id: Schema.String,
	email_addresses: Schema.optionalKey(Schema.Array(ClerkEmailAddress)),
	primary_email_address_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	external_accounts: Schema.optionalKey(Schema.Array(ClerkExternalAccount)),
	/** Epoch ms. */
	created_at: Schema.optionalKey(Schema.Number),
	/** Browser-written at sign-up; read only through `decodeAdClick`. */
	unsafe_metadata: Schema.optionalKey(Schema.Unknown),
})

/**
 * `organizationMembership.*` payload. Membership is managed in Clerk directly —
 * the web app never asks Maple's API to add or remove a member — so this
 * webhook is both where those changes are audited and where the revocation
 * sweep runs. Clerk does not name the admin who made the change, only the
 * member it happened to, which is why the audit entries are attributed to
 * `system`.
 *
 * `role` is the member's role *after* the change. It is trusted only to answer
 * "did this member just stop being an admin" — a question whose safe direction
 * is to revoke — never to grant anything. Everything a request is authorized
 * with is still re-read from Clerk.
 */
export const ClerkOrganizationMembershipData = Schema.Struct({
	/** The membership's own id (`orgmem_...`); a rejoin gets a new one. */
	id: Schema.optionalKey(Schema.String),
	organization: Schema.Struct({ id: Schema.String }),
	public_user_data: Schema.Struct({ user_id: Schema.String }),
	role: Schema.optionalKey(Schema.String),
	/** Carries a custom role's permissions (`maple_role`); read with `Policy.customPermissionsFromMembershipMetadata`. */
	public_metadata: Schema.optionalKey(Schema.Unknown),
})
export type ClerkOrganizationMembershipData = Schema.Schema.Type<typeof ClerkOrganizationMembershipData>

/** The membership verbs Maple audits, keyed by Clerk's event type. */
export const CLERK_MEMBERSHIP_EVENTS = {
	"organizationMembership.created": "added",
	"organizationMembership.updated": "role_changed",
	"organizationMembership.deleted": "removed",
} as const satisfies Record<string, "added" | "role_changed" | "removed">

export type ClerkMembershipEventType = keyof typeof CLERK_MEMBERSHIP_EVENTS

export const isClerkMembershipEvent = (type: string): type is ClerkMembershipEventType =>
	Rec.has<string, string>(CLERK_MEMBERSHIP_EVENTS, type)

/**
 * `user.deleted`. Clerk's `DeletedObjectJSON` declares `id` optional, so a
 * compliant delivery may carry no id at all — the schema has to say so, or the
 * one event whose entire purpose is "must not be dropped" fails to decode.
 */
export const ClerkUserDeletedData = Schema.Struct({
	id: Schema.optionalKey(Schema.String),
})

/** `user.updated`: only the fields Maple acts on. `deprovisioned` is set by SCIM deactivation. */
export const ClerkUserUpdatedData = Schema.Struct({
	id: Schema.String,
	deprovisioned: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
})

/** `directoryGroup.*`: a group the IdP pushed over SCIM. */
export const ClerkDirectoryGroupData = Schema.Struct({
	id: Schema.String,
	directory_id: Schema.String,
	display_name: Schema.String,
	updated_at: Schema.Number,
})

export const CLERK_DIRECTORY_GROUP_EVENTS = [
	"directoryGroup.created",
	"directoryGroup.updated",
	"directoryGroup.synced",
	"directoryGroup.deleted",
] as const
export type ClerkDirectoryGroupEventType = (typeof CLERK_DIRECTORY_GROUP_EVENTS)[number]
export const isClerkDirectoryGroupEvent = (type: string): type is ClerkDirectoryGroupEventType =>
	(CLERK_DIRECTORY_GROUP_EVENTS as ReadonlyArray<string>).includes(type)

export const ClerkWebhookEnvelope = Schema.Struct({
	type: Schema.String,
	data: Schema.Unknown,
	/** Epoch ms of the event (Clerk stamps this on every delivery). */
	timestamp: Schema.optionalKey(Schema.Number),
})
export type ClerkWebhookEnvelope = Schema.Schema.Type<typeof ClerkWebhookEnvelope>

export const decodeClerkEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(ClerkWebhookEnvelope))
export const decodeClerkUserCreated = Schema.decodeUnknownEffect(ClerkUserCreatedData)
export const decodeClerkOrganizationMembership = Schema.decodeUnknownEffect(ClerkOrganizationMembershipData)
export const decodeClerkUserDeleted = Schema.decodeUnknownEffect(ClerkUserDeletedData)
export const decodeClerkUserUpdated = Schema.decodeUnknownEffect(ClerkUserUpdatedData)
export const decodeClerkDirectoryGroup = Schema.decodeUnknownEffect(ClerkDirectoryGroupData)
type ClerkUserCreatedData = Schema.Schema.Type<typeof ClerkUserCreatedData>

const emailDomain = (data: ClerkUserCreatedData): string | undefined => {
	const addresses = data.email_addresses ?? []
	const primary = Option.orElse(
		Arr.findFirst(
			addresses,
			(entry) => entry.id !== undefined && entry.id === data.primary_email_address_id,
		),
		() => Arr.head(addresses),
	)
	const email = Option.flatMapNullishOr(primary, (entry) => entry.email_address)
	if (Option.isNone(email)) return undefined
	const at = Str.lastIndexOf("@")(email.value)
	if (Option.isNone(at)) return undefined
	const domain = Str.toLowerCase(Str.trim(Str.slice(at.value + 1)(email.value)))
	return domain.length > 0 ? domain : undefined
}

/** `oauth_google` → `google`; no external account → `email`. */
const signUpSource = (data: ClerkUserCreatedData): string => {
	const found = Option.flatMapNullishOr(
		Arr.findFirst(data.external_accounts ?? [], (entry) => entry.provider !== undefined),
		(entry) => entry.provider,
	)
	if (Option.isNone(found) || found.value.length === 0) return "email"
	const provider = found.value
	return Str.startsWith("oauth_")(provider) ? Str.slice("oauth_".length)(provider) : provider
}

export const signupCompletedEvent = (
	data: ClerkUserCreatedData,
	envelopeTimestamp: number | undefined,
): ProductEventInput => {
	const domain = emailDomain(data)
	return {
		name: "signup_completed",
		userId: data.id,
		timestamp: data.created_at ?? envelopeTimestamp,
		attributes: {
			sign_up_source: signUpSource(data),
			...(domain !== undefined ? { email_domain: domain } : undefined),
		},
	}
}

/**
 * A membership that started or ended → `member_joined` / `member_removed`, on
 * the member and the org. A role change emits nothing: the identify trait
 * carries the current role. `role` is Clerk's role key (`org:admin`), never a
 * name or address.
 */
export const membershipProductEvent = (
	event: ClerkMembershipEventType,
	data: ClerkOrganizationMembershipData,
	envelopeTimestamp: number | undefined,
): ProductEventInput | undefined => {
	if (event === "organizationMembership.updated") return undefined
	return {
		name: event === "organizationMembership.created" ? "member_joined" : "member_removed",
		userId: data.public_user_data.user_id,
		groupId: data.organization.id,
		timestamp: envelopeTimestamp,
		...(data.role !== undefined ? { attributes: { role: data.role } } : undefined),
	}
}
