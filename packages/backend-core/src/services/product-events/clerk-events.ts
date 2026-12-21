import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { classifyEmailDomain, emailDomainOf } from "@maple/backend-platform/email-class"
import type { ProductEventInput } from "./ProductEventsService"

/**
 * Clerk webhook payload → product event. Only `user.created` is mapped today
 * (`signup_completed`); everything else is acknowledged and ignored. The
 * schema is deliberately loose — Clerk adds fields freely and a decode failure
 * here would 400 a delivery we would otherwise have handled.
 *
 * No raw email leaves this module: an address only ever becomes its domain
 * (`email_domain`) or its class (`email_class`, `signup_email_class`: `work` or
 * `personal`), which is enough to separate consumer from company signups.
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
	organization: Schema.Struct({
		id: Schema.String,
		/** The user who created the org; absent for one created without a user. */
		created_by: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	public_user_data: Schema.Struct({
		user_id: Schema.String,
		/** The member's primary identifier, normally an address. Read only for its class. */
		identifier: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	role: Schema.optionalKey(Schema.String),
	/** Carries a custom role's permissions (`maple_role`); read with `Policy.customPermissionsFromMembershipMetadata`. */
	public_metadata: Schema.optionalKey(Schema.Unknown),
})
export type ClerkOrganizationMembershipData = typeof ClerkOrganizationMembershipData.Type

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
export type ClerkWebhookEnvelope = typeof ClerkWebhookEnvelope.Type

export const decodeClerkEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(ClerkWebhookEnvelope))
export const decodeClerkUserCreated = Schema.decodeUnknownEffect(ClerkUserCreatedData)
export const decodeClerkOrganizationMembership = Schema.decodeUnknownEffect(ClerkOrganizationMembershipData)
export const decodeClerkUserDeleted = Schema.decodeUnknownEffect(ClerkUserDeletedData)
export const decodeClerkUserUpdated = Schema.decodeUnknownEffect(ClerkUserUpdatedData)
export const decodeClerkDirectoryGroup = Schema.decodeUnknownEffect(ClerkDirectoryGroupData)
type ClerkUserCreatedData = typeof ClerkUserCreatedData.Type

const emailDomain = (data: ClerkUserCreatedData): string | undefined => {
	const addresses = data.email_addresses ?? []
	const primary = Option.orElse(
		Arr.findFirst(
			addresses,
			(entry) => entry.id !== undefined && entry.id === data.primary_email_address_id,
		),
		() => Arr.head(addresses),
	)
	return emailDomainOf(
		Option.getOrUndefined(Option.flatMapNullishOr(primary, (entry) => entry.email_address)),
	)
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
	const emailClass = classifyEmailDomain(domain)
	return {
		name: "signup_completed",
		userId: data.id,
		timestamp: data.created_at ?? envelopeTimestamp,
		attributes: {
			sign_up_source: signUpSource(data),
			...Option.match(Option.fromUndefinedOr(domain), {
				onNone: () => undefined,
				onSome: (domain) => ({ email_domain: domain }),
			}),
			...Option.match(Option.fromUndefinedOr(emailClass), {
				onNone: () => undefined,
				onSome: (emailClass) => ({ email_class: emailClass }),
			}),
		},
	}
}

/** Account property holding the mailbox class of the member who created the org. */
export const SIGNUP_EMAIL_CLASS_PROPERTY = "signup_email_class"

/**
 * The creator's mailbox class, only on the creator's own join: a later member must not
 * decide it. A creator who rejoins an org that has no value yet still writes their own.
 */
const signupEmailClass = (
	event: ClerkMembershipEventType,
	data: ClerkOrganizationMembershipData,
): Record<string, string> | undefined => {
	if (event !== "organizationMembership.created") return undefined
	if (data.organization.created_by !== data.public_user_data.user_id) return undefined
	const emailClass = classifyEmailDomain(emailDomainOf(data.public_user_data.identifier))
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(emailClass), (emailClass) => ({
			[SIGNUP_EMAIL_CLASS_PROPERTY]: emailClass,
		})),
	)
}

/**
 * A membership that started or ended → `member_joined` / `member_removed`, on
 * the member and the org. A role change emits nothing: the identify trait
 * carries the current role. `role` is Clerk's role key (`org:admin`), never a
 * name or address. The creator's join also writes the org's `signup_email_class`
 * once (`group_set_once`), so any event of the org can be split by it.
 */
export const membershipProductEvent = (
	event: ClerkMembershipEventType,
	data: ClerkOrganizationMembershipData,
	envelopeTimestamp: number | undefined,
): ProductEventInput | undefined => {
	if (event === "organizationMembership.updated") return undefined
	const groupSetOnce = signupEmailClass(event, data)
	return {
		name: event === "organizationMembership.created" ? "member_joined" : "member_removed",
		userId: data.public_user_data.user_id,
		groupId: data.organization.id,
		timestamp: envelopeTimestamp,
		...Option.match(Option.fromUndefinedOr(data.role), {
			onNone: () => undefined,
			onSome: (role) => ({ attributes: { role } }),
		}),
		...Option.match(Option.fromUndefinedOr(groupSetOnce), {
			onNone: () => undefined,
			onSome: (groupSetOnce) => ({ groupSetOnce }),
		}),
	}
}
