import * as Policy from "@maple/domain/policy"
import { OrgId, UserId } from "@maple/domain"
import {
	organizationFeatureFlagsFrom,
	type OrganizationFeatureFlags,
} from "@maple/domain/organization-feature-flags"
import {
	MapleRegion,
	organizationHomeRegion,
	organizationRegionOpen,
	organizationServedIn,
} from "@maple/domain/organization-regions"
import { APP } from "@/app"
import { currentRegion } from "./region"
import { bootedClerk, type ClerkLoadError } from "./clerk-boot"
import { Clock, Duration, Effect, Option, Predicate, Queue, Schema, Stream, Array as Arr } from "effect"

/** The slice of clerk-js this app reads (`window.Clerk`). */
interface ClerkResources {
	readonly user?: ClerkUserResource | null
	readonly session?: {
		readonly id: string
		readonly status?: string
		/** Set while the session is `pending`: the task Clerk wants finished first. */
		readonly currentTask?: { readonly key: string }
		readonly getToken: (options?: { readonly skipCache?: boolean }) => Promise<string | null>
	} | null
	readonly organization?: ClerkOrganizationResource | null
}

// The resources `/settings` (organization, members) and `/account` read and write.

type Write<P = void, A = unknown> = (params: P) => Promise<A>
type Verification = { readonly status: string | null } | null

export interface ClerkEmailAddressResource {
	readonly id: string
	readonly emailAddress: string
	readonly verification: Verification
	readonly destroy: Write
	readonly prepareVerification: Write<{ strategy: "email_code" }>
	readonly attemptVerification: Write<{ code: string }>
}
export interface ClerkPasskeyResource {
	readonly id: string
	readonly name: string | null
	readonly createdAt: Date
	readonly lastUsedAt: Date | null
	readonly update: Write<{ name: string }>
	readonly delete: Write
}
export interface ClerkExternalAccountResource {
	readonly id: string
	readonly provider: string
	readonly emailAddress: string
	readonly username: string | null
	readonly verification: (Verification & { readonly externalVerificationRedirectURL?: URL | null }) | null
	readonly destroy: Write
	readonly reauthorize: Write<{ redirectUrl: string }, ClerkExternalAccountResource>
}
export interface ClerkSessionActivityResource {
	readonly id: string
	readonly lastActiveAt: Date
	readonly latestActivity: {
		readonly browserName?: string
		readonly browserVersion?: string
		readonly deviceType?: string
		readonly isMobile?: boolean
		readonly city?: string
		readonly country?: string
		readonly ipAddress?: string
	}
	readonly revoke: Write
}
export interface ClerkUserResource {
	readonly id: string
	readonly firstName: string | null
	readonly lastName: string | null
	readonly fullName: string | null
	readonly imageUrl: string
	readonly hasImage: boolean
	readonly primaryEmailAddress: ClerkEmailAddressResource | null
	readonly primaryEmailAddressId: string | null
	readonly emailAddresses: ReadonlyArray<ClerkEmailAddressResource>
	readonly passkeys: ReadonlyArray<ClerkPasskeyResource>
	readonly externalAccounts: ReadonlyArray<ClerkExternalAccountResource>
	readonly passwordEnabled: boolean
	readonly totpEnabled: boolean
	readonly backupCodeEnabled: boolean
	readonly deleteSelfEnabled: boolean
	readonly getSessions: () => Promise<ReadonlyArray<ClerkSessionActivityResource>>
	readonly update: Write<{ firstName?: string; lastName?: string; primaryEmailAddressId?: string }>
	readonly setProfileImage: Write<{ file: Blob | null }>
	readonly delete: Write
	readonly updatePassword: Write<{
		newPassword: string
		currentPassword?: string
		signOutOfOtherSessions: boolean
	}>
	readonly createEmailAddress: Write<{ email: string }, ClerkEmailAddressResource>
	readonly createPasskey: Write
	readonly createTOTP: Write<void, { readonly uri?: string; readonly secret?: string }>
	readonly verifyTOTP: Write<{ code: string }, { readonly backupCodes?: ReadonlyArray<string> }>
	readonly disableTOTP: Write
	readonly createBackupCode: Write<void, { readonly codes: ReadonlyArray<string> }>
	readonly createExternalAccount: Write<
		{ strategy: "oauth_google" | "oauth_github"; redirectUrl: string },
		ClerkExternalAccountResource
	>
	readonly leaveOrganization: Write<string>
	readonly organizationMemberships?: ReadonlyArray<ClerkUserMembership>
	readonly getOrganizationMemberships: () => Promise<
		ClerkPage<{ readonly organization: { readonly id: string } }>
	>
	readonly getOrganizationInvitations: (params: {
		readonly status: "pending"
		readonly pageSize: number
	}) => Promise<ClerkPage<ClerkUserInvitationResource>>
}
/** An invitation addressed to the signed-in user (`user.getOrganizationInvitations()`). */
export interface ClerkUserInvitationResource {
	readonly id: string
	readonly publicOrganizationData: { readonly id: string; readonly name: string; readonly imageUrl: string }
	readonly accept: () => Promise<ClerkUserInvitationResource>
}
export interface ClerkPublicUserData {
	readonly userId?: string
	readonly firstName: string | null
	readonly lastName: string | null
	readonly identifier: string
	readonly imageUrl: string
	readonly hasImage: boolean
}
/** One of the signed-in user's memberships (`user.organizationMemberships`). */
export interface ClerkUserMembership {
	readonly organization: ClerkOrganizationResource
	readonly role?: string
	/** Read-only to the browser; an `org:custom` membership carries its role here. */
	readonly publicMetadata?: unknown
}
/**
 * The permissions a membership holds: its Clerk role's, or for `org:custom` the ones its public
 * metadata carries. None until Clerk has read the role.
 */
export const membershipGrants = (
	membership: Pick<ClerkUserMembership, "role" | "publicMetadata">,
): Option.Option<Policy.Grants> =>
	Option.map(Option.fromNullishOr(membership.role), (role) =>
		Policy.grantsOf(
			[role],
			role === Policy.CUSTOM_ROLE_CLERK_KEY
				? Policy.customPermissionsFromMembershipMetadata(membership.publicMetadata)
				: undefined,
		),
	)
export interface ClerkMembershipResource {
	readonly id: string
	readonly role: string
	/** An `org:custom` membership names its role here (`Policy.membershipRoleFromMetadata`). */
	readonly publicMetadata?: unknown
	readonly createdAt: Date
	readonly publicUserData?: ClerkPublicUserData | null
	readonly update: Write<{ role: string }>
	readonly destroy: Write
}
export interface ClerkInvitationResource {
	readonly id: string
	readonly emailAddress: string
	readonly role: string
	readonly createdAt: Date
	readonly revoke: Write
}
export type ClerkEnrollmentMode = "manual_invitation" | "automatic_invitation" | "automatic_suggestion"
/** A domain the organization claims; verified by a code sent to an address on it. */
export interface ClerkOrganizationDomainResource {
	readonly id: string
	readonly name: string
	readonly enrollmentMode: ClerkEnrollmentMode
	readonly verification: { readonly status: "unverified" | "verified" } | null
	readonly affiliationEmailAddress: string | null
	readonly prepareAffiliationVerification: Write<
		{ affiliationEmailAddress: string },
		ClerkOrganizationDomainResource
	>
	readonly attemptAffiliationVerification: Write<{ code: string }, ClerkOrganizationDomainResource>
	readonly updateEnrollmentMode: Write<
		{ enrollmentMode: ClerkEnrollmentMode; deletePending?: boolean },
		ClerkOrganizationDomainResource
	>
	readonly delete: Write
}
interface ClerkPage<A> {
	readonly data: ReadonlyArray<A>
	readonly total_count: number
}
export interface ClerkOrganizationResource {
	readonly id: string
	readonly name: string
	readonly imageUrl: string
	readonly hasImage: boolean
	readonly publicMetadata: unknown
	readonly createdAt?: Date
	readonly getMemberships: (params: {
		initialPage?: number
		pageSize?: number
		role?: ReadonlyArray<string>
	}) => Promise<ClerkPage<ClerkMembershipResource>>
	readonly getInvitations: (params: {
		initialPage?: number
		pageSize?: number
		status?: ReadonlyArray<string>
	}) => Promise<ClerkPage<ClerkInvitationResource>>
	readonly update: Write<{ name: string }>
	readonly setLogo: Write<{ file: Blob | null }>
	readonly inviteMember: Write<{ emailAddress: string; role: string }>
	readonly getDomains: (params: {
		initialPage?: number
		pageSize?: number
	}) => Promise<ClerkPage<ClerkOrganizationDomainResource>>
	readonly createDomain: Write<string, ClerkOrganizationDomainResource>
	/** Re-reads the org, so its new public metadata reaches the listeners. */
	readonly reload: () => Promise<ClerkOrganizationResource>
}
export interface ClerkGlobal extends ClerkResources {
	readonly load: (options: Readonly<Record<string, unknown>>) => Promise<void>
	readonly addListener: (listener: (resources: ClerkResources) => void) => () => void
	readonly mountSignIn: (element: HTMLDivElement, props: Readonly<Record<string, unknown>>) => void
	readonly unmountSignIn: (element: HTMLDivElement) => void
	readonly mountSignUp: (element: HTMLDivElement, props: Readonly<Record<string, unknown>>) => void
	readonly unmountSignUp: (element: HTMLDivElement) => void
	readonly mountTaskResetPassword: (
		element: HTMLDivElement,
		props: Readonly<Record<string, unknown>>,
	) => void
	readonly unmountTaskResetPassword: (element: HTMLDivElement) => void
	readonly mountTaskSetupMFA: (element: HTMLDivElement, props: Readonly<Record<string, unknown>>) => void
	readonly unmountTaskSetupMFA: (element: HTMLDivElement) => void
	readonly setActive: (params: { readonly organization: string | null }) => Promise<void>
	readonly signOut: () => Promise<void>
	/** Adds the development instance's browser token to a cross-origin URL; production returns it as is. */
	readonly buildUrlWithAuth?: (url: string) => string
	/** Clerk's re-verification modal, what `useReverification` opens (absent on a stub). */
	readonly __internal_openReverification?: (props: {
		readonly afterVerification: () => void
		readonly afterVerificationCancelled: () => void
	}) => void
}
declare global {
	interface Window {
		Clerk?: ClerkGlobal
	}
}

/**
 * An organization as the app reads it: its public
 * metadata decoded into the region and rollout flags it decides.
 */
export const ClerkOrganization = Schema.Struct({
	id: OrgId,
	name: Schema.String,
	imageUrl: Schema.String,
	homeRegion: MapleRegion,
	isServedHere: Schema.Boolean,
	/** `organizationRegionOpen` at the time of the emit: onboarding may still ask for the region. */
	isRegionOpen: Schema.Boolean,
	flags: Schema.Struct({
		aiAutoTriage: Schema.Boolean,
		alertFlows: Schema.Boolean,
		dataSources: Schema.Boolean,
		deployments: Schema.Boolean,
		llmEvals: Schema.Boolean,
		securityAudit: Schema.Boolean,
		securityPosture: Schema.Boolean,
		smartAlertsShadow: Schema.Boolean,
	}),
})
export type ClerkOrganization = typeof ClerkOrganization.Type

/** What the user menu shows. */
export const ClerkUser = Schema.Struct({
	fullName: Schema.NullOr(Schema.String),
	email: Schema.NullOr(Schema.String),
	imageUrl: Schema.String,
})
export type ClerkUser = typeof ClerkUser.Type

/**
 * A pending session's task that only Clerk's own card resolves. `choose-organization` is left
 * out: `/org-required` handles the org-less session.
 */
export const PendingSessionTask = Schema.Literals(["reset-password", "setup-mfa"])
export type PendingSessionTask = typeof PendingSessionTask.Type

/** What the app reads from a Clerk session (`useAuth()`, `useUser()`, `useOrganization()`). */
export const ClerkSnapshot = Schema.Struct({
	maybeUserId: Schema.Option(UserId),
	maybeOrgId: Schema.Option(OrgId),
	maybeUser: Schema.Option(ClerkUser),
	maybeOrganization: Schema.Option(ClerkOrganization),
	/** `useOrganizationList({ userMemberships })`, the first page. */
	memberships: Schema.Array(ClerkOrganization),
	/** The user's membership role in the active org (`org:admin`), for the session's traits. */
	maybeRole: Schema.Option(Schema.String),
	/** What that membership may do, a custom role's permissions included; none until it is read. */
	maybeGrants: Schema.Option(Schema.Array(Policy.PermissionName)),
	/** The API treats a pending session as signed out, so the app shows the task instead. */
	maybePendingTask: Schema.Option(PendingSessionTask),
})
export type ClerkSnapshot = typeof ClerkSnapshot.Type

/** The org's rollout flags, with the features this app turns on for every org. */
export const organizationFlagsOf = (publicMetadata: unknown): OrganizationFeatureFlags => ({
	...organizationFeatureFlagsFrom(publicMetadata),
	...APP.enabledFeatures,
})

/** The flags as the snapshot carries them: the optional pilot flag read as on or off. */
const clerkFlagsOf = (publicMetadata: unknown): ClerkOrganization["flags"] => {
	const flags = organizationFlagsOf(publicMetadata)
	return { ...flags, smartAlertsShadow: flags.smartAlertsShadow === true }
}

const toOrganization = (organization: ClerkOrganizationResource, nowMs: number): ClerkOrganization => ({
	id: OrgId.make(organization.id),
	name: organization.name,
	// Clerk's generated default image is not the org's; the warm initials tile stands in.
	imageUrl: organization.hasImage ? (organization.imageUrl ?? "") : "",
	homeRegion: organizationHomeRegion(organization.publicMetadata),
	isServedHere: organizationServedIn(organization.publicMetadata, currentRegion),
	isRegionOpen: organizationRegionOpen(
		organization.publicMetadata,
		organization.createdAt?.getTime(),
		nowMs,
	),
	flags: clerkFlagsOf(organization.publicMetadata),
})

const activeMembership = (resources: ClerkResources): Option.Option<ClerkUserMembership> =>
	Arr.findFirst(
		resources.user?.organizationMemberships ?? [],
		(membership) => membership.organization.id === resources.organization?.id,
	)

const toSnapshot = (resources: ClerkResources): Effect.Effect<ClerkSnapshot> =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ({
		maybeUserId: Option.map(Option.fromNullishOr(resources.user?.id), (id) => UserId.make(id)),
		maybeOrgId: Option.map(Option.fromNullishOr(resources.organization?.id), (id) => OrgId.make(id)),
		maybeUser: Option.map(Option.fromNullishOr(resources.user), (user) => ({
			fullName: user.fullName ?? null,
			email: user.primaryEmailAddress?.emailAddress ?? null,
			imageUrl: user.hasImage ? (user.imageUrl ?? "") : "",
		})),
		maybeOrganization: Option.map(Option.fromNullishOr(resources.organization), (organization) =>
			toOrganization(organization, nowMs),
		),
		memberships: Arr.map(resources.user?.organizationMemberships ?? [], (membership) =>
			toOrganization(membership.organization, nowMs),
		),
		maybeRole: Option.flatMap(activeMembership(resources), (membership) =>
			Option.fromNullishOr(membership.role),
		),
		maybeGrants: Option.flatMap(activeMembership(resources), membershipGrants),
		maybePendingTask: Option.filter(
			Option.fromNullishOr(
				resources.session?.status === "pending" ? resources.session.currentTask?.key : null,
			),
			Schema.is(PendingSessionTask),
		),
	}))

/** The Clerk load `boot.ts` started (`clerk-boot.ts`), as the session it settled on. */
export const loadClerk: Effect.Effect<ClerkSnapshot, ClerkLoadError> = Effect.flatMap(bootedClerk, toSnapshot)

/** Every Clerk emit (session touch, org switch, sign-out), as snapshots. */
export const clerkSnapshots: Stream.Stream<ClerkSnapshot> = Stream.callback<ClerkResources>((queue) =>
	Option.match(Option.fromNullishOr(window.Clerk), {
		onNone: () => Effect.void,
		onSome: (clerk) =>
			Effect.acquireRelease(
				Effect.sync(() => clerk.addListener((resources) => Queue.offerUnsafe(queue, resources))),
				(unsubscribe) => Effect.sync(unsubscribe),
			),
	}),
).pipe(Stream.mapEffect(toSnapshot))

/** `setActive({ organization })`, then reload. */
export const setActiveOrganization = (orgId: string): Effect.Effect<void> =>
	Effect.promise(() => window.Clerk?.setActive({ organization: orgId }) ?? Promise.resolve()).pipe(
		Effect.catchDefect(() => Effect.void),
	)

/** `setActive({ organization })` that reports a refusal, for callers that must not move on without it. */
export const activateOrganization = (orgId: string): Effect.Effect<void, ClerkActionError> =>
	clerkTry("Couldn't open that organization. Reload the page and try again.", () =>
		window.Clerk === undefined
			? Promise.reject(new TypeError("Clerk is not loaded"))
			: window.Clerk.setActive({ organization: orgId }),
	)

/** `useClerk().signOut()`: Clerk then routes to `afterSignOutUrl`. */
export const signOutOfClerk: Effect.Effect<void> = Effect.promise(
	() => window.Clerk?.signOut() ?? Promise.resolve(),
).pipe(Effect.catchDefect(() => Effect.void))

/** The active org's handle for its own rename and invitations (`useOrganization().organization`). */
export interface ClerkTeamOrganization {
	readonly name: string
	/** The user's membership role holds `members:manage`: they may invite and rename. */
	readonly canManageMembers: boolean
	readonly update: (input: { name: string }) => Promise<void>
	readonly inviteMember: (input: { emailAddress: string; role: "org:member" }) => Promise<void>
	readonly pendingInvitations: () => Promise<ReadonlyArray<string>>
}

export const clerkTeamOrganization: Effect.Effect<Option.Option<ClerkTeamOrganization>> = Effect.sync(() =>
	Option.flatMap(Option.fromNullishOr(window.Clerk?.organization), (organization) => {
		const { update, inviteMember, getInvitations } = organization
		const missing = () => Promise.reject(new TypeError("Clerk organization method is missing"))
		const membership = Arr.findFirst(
			window.Clerk?.user?.organizationMemberships ?? [],
			(candidate) => candidate.organization.id === organization.id,
		)
		return Option.some<ClerkTeamOrganization>({
			name: organization.name,
			canManageMembers: Option.exists(Option.flatMap(membership, membershipGrants), (grants) =>
				Policy.can(grants, "members:manage"),
			),
			update: (input) =>
				update === undefined ? missing() : update.call(organization, input).then(() => undefined),
			inviteMember: (input) =>
				inviteMember === undefined
					? missing()
					: inviteMember.call(organization, input).then(() => undefined),
			pendingInvitations: () =>
				getInvitations === undefined
					? Promise.resolve([])
					: getInvitations
							.call(organization, { status: ["pending"] })
							.then((page) => Arr.map(page.data, (invitation) => invitation.emailAddress)),
		})
	}),
)

const SESSION_TOKEN_TIMEOUT = Duration.seconds(10)

const sessionToken = (skipCache: boolean): Effect.Effect<Option.Option<string>> =>
	// Object form, not `clerkTry`: this runs at module load, before `clerkTry` is defined.
	Effect.tryPromise({
		try: () => window.Clerk?.session?.getToken({ skipCache }) ?? Promise.resolve(null),
		catch: (cause) => new ClerkActionError({ message: "Could not read the session token", cause }),
	}).pipe(
		Effect.map(Option.fromNullishOr),
		// Runs before the request deadline starts, so a stalled token refresh must not hang every request.
		Effect.timeoutOrElse({ duration: SESSION_TOKEN_TIMEOUT, orElse: () => Effect.succeedNone }),
		Effect.orElseSucceed(Option.none),
	)

/** The session JWT for API calls (`session.getToken()`). */
export const clerkSessionToken = sessionToken(false)

/** A session JWT minted now, bypassing clerk-js's token cache. */
export const freshClerkSessionToken = sessionToken(true)

// clerk-js resources for the Clerk-only settings tabs and `/account`: ported markup over the
// vanilla resource API.

export class ClerkActionError extends Schema.TaggedError<ClerkActionError>()("@maple/web/ClerkActionError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

const stringField = (value: unknown, key: string): string | undefined =>
	Predicate.hasProperty(value, key) && typeof value[key] === "string" ? value[key] : undefined

/** Clerk's own `longMessage`/`message`, else the error's, else `fallback`. */
export const clerkErrorMessage = (cause: unknown, fallback: string): string => {
	if (Predicate.hasProperty(cause, "errors") && Arr.isArray(cause.errors)) {
		const first: unknown = cause.errors[0]
		return stringField(first, "longMessage") ?? stringField(first, "message") ?? fallback
	}
	return cause instanceof Error ? cause.message : fallback
}

const missing = (what: string) =>
	new ClerkActionError({ message: `No ${what} is signed in`, cause: undefined })

/** The signed-in Clerk user (`useUser().user`). */
export const currentClerkUser: Effect.Effect<ClerkUserResource, ClerkActionError> = Effect.suspend(() =>
	Effect.fromOption(Option.fromNullishOr(window.Clerk?.user), () => missing("user")),
)

/** The active organization (`useOrganization().organization`). */
export const currentClerkOrganization: Effect.Effect<ClerkOrganizationResource, ClerkActionError> =
	Effect.suspend(() =>
		Effect.fromOption(Option.fromNullishOr(window.Clerk?.organization), () => missing("organization")),
	)

/** The current session's id (`useSession().session?.id`). */
export const currentClerkSessionId: Effect.Effect<string | null> = Effect.sync(
	() => window.Clerk?.session?.id ?? null,
)

/** A Clerk call, failing with Clerk's message or `fallback` (what `settleClerk` toasts). */
export const clerkTry = <A>(fallback: string, run: () => Promise<A>): Effect.Effect<A, ClerkActionError> =>
	Effect.tryPromise({
		try: run,
		catch: (cause) => new ClerkActionError({ message: clerkErrorMessage(cause, fallback), cause }),
	})

/** A dismissed challenge, which the tabs settle without a toast. */
export const REVERIFICATION_CANCELLED = "User cancelled attempted verification"

/** `session_reverification_required`: the session is past the window for this write. */
const isReverificationRequired = (error: ClerkActionError): boolean =>
	Predicate.hasProperty(error.cause, "errors") &&
	Arr.isArray(error.cause.errors) &&
	Arr.some(
		error.cause.errors,
		(entry: unknown) => stringField(entry, "code") === "session_reverification_required",
	)

/** Opens Clerk's challenge, themed by `clerk.load`; without a modal to open, the refusal stands. */
const reverify = (refusal: ClerkActionError): Effect.Effect<void, ClerkActionError> =>
	Effect.callback<void, ClerkActionError>((resume) => {
		const open = window.Clerk?.__internal_openReverification
		if (open === undefined) return resume(Effect.fail(refusal))
		open.call(window.Clerk, {
			afterVerification: () => resume(Effect.void),
			afterVerificationCancelled: () =>
				resume(
					Effect.fail(
						new ClerkActionError({ message: REVERIFICATION_CANCELLED, cause: undefined }),
					),
				),
		})
	})

/** `useReverification(fetcher)`: a refused write opens the challenge, then runs once more. */
export const clerkTryReverified = <A>(
	fallback: string,
	run: () => Promise<A>,
): Effect.Effect<A, ClerkActionError> => {
	const attempt = clerkTry(fallback, run)
	return attempt.pipe(
		Effect.catchIf(isReverificationRequired, (refusal) => Effect.andThen(reverify(refusal), attempt)),
	)
}

/** A pending invitation for the signed-in user, as `/org-required` offers it. */
export const UserInvitation = Schema.Struct({
	id: Schema.String,
	orgId: Schema.String,
	orgName: Schema.String,
	imageUrl: Schema.String,
})
export type UserInvitation = typeof UserInvitation.Type

const userInvitationPage = (
	user: ClerkUserResource,
): Effect.Effect<ReadonlyArray<ClerkUserInvitationResource>, ClerkActionError> => {
	return clerkTry("Couldn't load your invitations", () =>
		// One generous page: nobody holds a hundred open invitations.
		user.getOrganizationInvitations.call(user, { status: "pending", pageSize: 100 }),
	).pipe(Effect.map((page) => page.data))
}

/** `useOrganizationList({ userInvitations })`: the orgs that invited this user and are still waiting. */
export const pendingUserInvitations: Effect.Effect<
	ReadonlyArray<UserInvitation>,
	ClerkActionError
> = currentClerkUser.pipe(
	Effect.flatMap(userInvitationPage),
	Effect.map((invitations) =>
		Arr.map(invitations, (invitation) => ({
			id: invitation.id,
			orgId: invitation.publicOrganizationData.id,
			orgName: invitation.publicOrganizationData.name,
			imageUrl: invitation.publicOrganizationData.imageUrl,
		})),
	),
)

/** `invitation.accept()`: answers with the org joined, which the caller then makes active. */
export const acceptUserInvitation = (invitationId: string): Effect.Effect<string, ClerkActionError> =>
	Effect.gen(function* () {
		const user = yield* currentClerkUser
		const invitations = yield* userInvitationPage(user)
		const found = Arr.findFirst(invitations, (candidate) => candidate.id === invitationId)
		if (Option.isNone(found))
			return yield* new ClerkActionError({
				message: "This invitation is no longer pending",
				cause: undefined,
			})
		const invitation = found.value
		yield* clerkTry("Could not accept the invitation", () => invitation.accept.call(invitation))
		return invitation.publicOrganizationData.id
	})

/** `setActive({ organization })` then home: after leaving or deleting the active organization. */
export const switchAwayFrom = (orgId: string): Effect.Effect<void> =>
	Effect.gen(function* () {
		const clerk = window.Clerk
		if (clerk === undefined) return
		const user = clerk.user
		const memberships =
			user === null || user === undefined
				? []
				: yield* clerkTry("Could not list organization memberships", () =>
						user.getOrganizationMemberships(),
					).pipe(
						Effect.map((page) => page.data),
						Effect.orElseSucceed(() => []),
					)
		const next = Option.getOrNull(
			Option.map(
				Arr.findFirst(memberships, (membership) => membership.organization.id !== orgId),
				(membership) => membership.organization.id,
			),
		)
		// A failed switch falls through to navigation; Clerk's session refreshes on next load.
		yield* clerkTry("Could not switch organization", () => clerk.setActive({ organization: next })).pipe(
			Effect.ignore,
		)
	})
