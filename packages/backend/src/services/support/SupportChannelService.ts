import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgSupportChannels } from "@maple/db/tables"
import type { OrgId, UserId, TenantContext } from "@maple/domain/http"
import {
	SupportChannelBusyError,
	SupportChannelNoEmailError,
	SupportChannelNotConfiguredError,
	SupportChannelUnavailableError,
} from "@maple/domain/support-channel"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schedule,
	String as Str,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"
import {
	makeSupportChannelReads,
	persistenceError,
	type SupportChannelView,
	toActive,
} from "./SupportChannelReads"
import { SupportSlackClient } from "./SupportSlackClient"

/** Slack reads `<…>` as a mention or link and `&` as an entity, so a customer's text is escaped. */
export const escapeSlackText = (text: string): string =>
	Str.replaceAll(">", "&gt;")(Str.replaceAll("<", "&lt;")(Str.replaceAll("&", "&amp;")(text)))

/**
 * `maple-<org>` in Slack's channel-name alphabet: lowercase letters, digits, `-` and `_`, at most
 * 80 characters. Falls back to the org id when the name has nothing usable in it.
 */
export const supportChannelName = (orgName: string | null, orgId: string, attempt = 0): string => {
	const slug = Str.replace(
		/^-|-$/g,
		"",
	)(
		Str.replace(
			/-+/g,
			"-",
		)(
			Str.replace(
				/[^a-z0-9_-]+/g,
				"-",
			)(Str.toLowerCase(Str.replace(/\p{M}+/gu, "")(Str.normalize("NFKD")(orgName ?? "")))),
		),
	)
	const base = `maple-${slug.length > 0 ? slug : Str.replace(/[^a-z0-9_-]+/g, "")(Str.toLowerCase(orgId))}`
	const suffix = attempt === 0 ? "" : `-${Num.increment(attempt)}`
	return `${Str.replace(/-$/, "")(Str.slice(0, Num.subtract(80, suffix.length))(base))}${suffix}`
}

/** How long a creation may sit unfinished before another request may take it over. */
export const CREATE_LEASE_MS = Num.multiply(Num.multiply(2, 60), 1000)

/** Upper bound on the Slack side of creation; must stay well under the lease. */
const CREATE_TIMEOUT_MS = Num.multiply(60, 1000)

/** `name_taken` retries before giving up; each adds a numeric suffix. */
const MAX_NAME_ATTEMPTS = 5

export type { SupportChannelView } from "./SupportChannelReads"

export type ActiveSupportChannel = Extract<SupportChannelView, { status: "active" }>

export interface SupportChannelForCaller {
	readonly channel: ActiveSupportChannel
	/** Where the caller's invite goes: their own login email, resolved server-side. */
	readonly email: string
	/** True only for the call that created the channel. */
	readonly created: boolean
}

export interface SupportChannelServiceApi {
	readonly retrieve: (orgId: OrgId) => Effect.Effect<SupportChannelView, SupportChannelUnavailableError>
	/**
	 * Resolve the caller's email and create the org's channel if it has none. Split from
	 * {@link SupportChannelServiceApi.sendInvite} so the route can audit a creation even when the
	 * invite that follows fails.
	 */
	readonly ensureForCaller: (
		tenant: TenantContext,
	) => Effect.Effect<
		SupportChannelForCaller,
		| SupportChannelNotConfiguredError
		| SupportChannelBusyError
		| SupportChannelNoEmailError
		| SupportChannelUnavailableError
	>
	/** Send a Slack Connect invite for the channel to `email`. */
	readonly sendInvite: (
		channel: ActiveSupportChannel,
		email: string,
	) => Effect.Effect<void, SupportChannelUnavailableError>
}

const make = Effect.gen(function* () {
	const database = yield* Database
	const dbExecute = (operation: string) =>
		makeDbExecute(database, "SupportChannelService", persistenceError(operation))
	const slack = yield* SupportSlackClient
	const members = yield* OrgMembersService
	const organizations = yield* OrganizationService
	const random = yield* SecureRandom.SecureRandom

	const { find, retrieve } = makeSupportChannelReads(database, slack.configured)

	/**
	 * Insert the reservation row, or take over a stale one. Answers the reservation id this call
	 * now owns; only its owner may finalize or release it.
	 */
	const reserve = Effect.fn("SupportChannelService.reserve")(function* (orgId: OrgId, userId: UserId) {
		const now = yield* Clock.currentTimeMillis
		const reservationId = yield* random.uuidV4()
		const inserted = yield* dbExecute("reserve")((db) =>
			db.run(
				PG.insertInto(OrgSupportChannels)
					.values({
						orgId,
						reservationId,
						reservedAt: now,
						createdByUserId: userId,
						createdAt: now,
						updatedAt: now,
					})
					.onConflictDoNothing()
					.returning("orgId"),
			),
		)
		if (inserted.length > 0) return Option.some(reservationId)
		const takenOver = yield* dbExecute("reserve")((db) =>
			db.run(
				PG.update(OrgSupportChannels)
					.set({
						reservationId,
						reservedAt: now,
						createdByUserId: userId,
						updatedAt: now,
					})
					.where(($) => [
						$.orgId.eq(orgId),
						$.slackChannelId.isNull(),
						PG.or($.reservedAt.isNull(), $.reservedAt.lt(Num.subtract(now, CREATE_LEASE_MS))),
					])
					.returning("orgId"),
			),
		)
		return takenOver.length > 0 ? Option.some(reservationId) : Option.none()
	})

	/** Rows this reservation still owns and that have no channel yet. */
	const ownedBy =
		(orgId: OrgId, reservationId: string) =>
		($: PG.ColumnAccessor<typeof OrgSupportChannels.columns>) => [
			$.orgId.eq(orgId),
			$.reservationId.eq(reservationId),
			$.slackChannelId.isNull(),
		]

	const releaseReservation = (orgId: OrgId, reservationId: string) =>
		database
			.execute((db) =>
				db.run(
					PG.update(OrgSupportChannels)
						.set({ reservedAt: null, reservationId: null })
						.where(ownedBy(orgId, reservationId)),
				),
			)
			.pipe(Effect.ignore)

	/** `conversations.create`, stepping past names another channel already holds. */
	const createSlackChannel = Effect.fn("SupportChannelService.createSlackChannel")(function* (
		orgId: OrgId,
	) {
		const orgName = yield* organizations.retrieve(orgId).pipe(
			Effect.map((org) => org.name),
			Effect.orElseSucceed(() => null),
		)
		const channel = yield* Effect.findFirstFilter(
			Arr.makeBy(MAX_NAME_ATTEMPTS, (attempt) => attempt),
			(attempt) => {
				const name = supportChannelName(orgName, orgId, attempt)
				return slack.call("conversations.create", { name, is_private: false }).pipe(
					Effect.map((created) =>
						typeof created.channel === "object"
							? Result.succeed(created.channel)
							: Result.failVoid,
					),
					Effect.catchTag("@maple/backend/support/SupportSlackRefusedError", (refused) =>
						refused.error === "name_taken"
							? Effect.succeed(Result.failVoid)
							: Effect.fail(
									new SupportChannelUnavailableError({
										message: refused.message,
										operation: refused.method,
										slackError: refused.error,
									}),
								),
					),
				)
			},
		)
		if (Option.isSome(channel)) return { channel: channel.value, orgName }
		return yield* new SupportChannelUnavailableError({
			message: `Every candidate channel name for ${orgId} is taken`,
			operation: "conversations.create",
			slackError: "name_taken",
		})
	})

	/** Bring the Maple team in and say hello. Best-effort: the channel is usable without either. */
	const prepareChannel = Effect.fn("SupportChannelService.prepareChannel")(
		function* (channelId: string, orgName: string | null) {
			if (slack.teamUserIds.length > 0) {
				yield* slack
					.call("conversations.invite", {
						channel: channelId,
						users: Arr.join(slack.teamUserIds, ","),
					})
					.pipe(
						Effect.tapError((error) =>
							Effect.logWarning("Support channel team invite failed", error),
						),
						Effect.ignore,
					)
			}
			yield* slack
				.call("chat.postMessage", {
					channel: channelId,
					text: `This is ${orgName === null ? "your team" : escapeSlackText(orgName)}'s shared channel with the Maple team. Ask us anything here: setup, bugs, billing or feature requests.`,
				})
				.pipe(
					Effect.tapError((error) =>
						Effect.logWarning("Support channel welcome message failed", error),
					),
				)
		},
		(effect) => Effect.ignore(effect),
	)

	const ensureChannel = Effect.fn("SupportChannelService.ensureChannel")(function* (
		orgId: OrgId,
		userId: UserId,
	) {
		const existing = yield* find(orgId)
		if (existing.status === "active") return { view: existing, created: false }
		const reservation = yield* reserve(orgId, userId)
		if (Option.isNone(reservation)) {
			// Lost the race: the winner may have finished between our read and our insert.
			const view = yield* find(orgId)
			if (view.status === "active") return { view, created: false }
			return yield* new SupportChannelBusyError({
				message: `Support channel for ${orgId} is being created`,
			})
		}
		const reservationId = reservation.value

		// Creating is interruptible and bounded well inside the lease, so no one can take the
		// reservation over while we are still talking to Slack. Once Slack has answered, recording
		// the channel is not: a cancelled request must not skip the write that remembers it.
		const { channel, orgName, row } = yield* Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const { channel, orgName } = yield* restore(
					createSlackChannel(orgId).pipe(
						Effect.timeoutOrElse({
							duration: CREATE_TIMEOUT_MS,
							orElse: () =>
								Effect.fail(
									new SupportChannelUnavailableError({
										message: "Creating the Slack channel timed out",
										operation: "conversations.create",
									}),
								),
						}),
					),
				).pipe(Effect.tapError(() => releaseReservation(orgId, reservationId)))
				yield* Effect.annotateCurrentSpan({ "maple.support_channel.id": channel.id })
				const now = yield* Clock.currentTimeMillis
				const [row] = yield* dbExecute("finalize")((db) =>
					db.run(
						PG.update(OrgSupportChannels)
							.set({
								slackChannelId: channel.id,
								slackChannelName: channel.name,
								reservedAt: null,
								reservationId: null,
								createdAt: now,
								updatedAt: now,
							})
							.where(ownedBy(orgId, reservationId))
							.returning(),
					),
				).pipe(
					// A transient write failure must not strand a channel Slack already made.
					Effect.retry({ times: 3, schedule: Schedule.exponential("200 millis") }),
					// The channel exists in Slack but not here; name it so it can be cleaned up.
					Effect.tapError(() =>
						Effect.logError("Support channel created but not recorded", {
							orgId,
							channelId: channel.id,
						}),
					),
				)
				return { channel, orgName, row }
			}),
		)
		if (row === undefined) {
			return yield* new SupportChannelUnavailableError({
				message: `Support channel ${channel.id} was created after this request lost its reservation`,
				operation: "finalize",
			})
		}
		const view = toActive(row)
		if (view.status !== "active") {
			return yield* new SupportChannelUnavailableError({
				message: "Support channel row is incomplete after finalize",
				operation: "finalize",
			})
		}
		yield* prepareChannel(channel.id, orgName)
		return { view, created: true }
	})

	const callerEmail = Effect.fn("SupportChannelService.callerEmail")(function* (tenant: TenantContext) {
		const resolved = yield* members.resolveMembers(tenant.orgId, [tenant.userId]).pipe(
			Effect.catchTags({
				"@maple/http/errors/AlertMemberDirectoryUnavailableError": (cause) =>
					Effect.fail(
						new SupportChannelUnavailableError({
							message: "Member directory lookup failed",
							operation: "resolveMembers",
							cause,
						}),
					),
				"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () => Effect.succeed([]),
				"@maple/http/errors/AlertRecipientSelectionError": () => Effect.succeed([]),
			}),
		)
		const email = resolved[0]?.email
		if (email === undefined || !Str.includes("@")(email)) {
			return yield* new SupportChannelNoEmailError({ message: `No email for ${tenant.userId}` })
		}
		return email
	})

	const ensureForCaller = Effect.fn("SupportChannelService.ensureForCaller")(function* (
		tenant: TenantContext,
	) {
		yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
		if (!slack.configured) {
			return yield* new SupportChannelNotConfiguredError({
				message: "Support Slack bot token is not set",
			})
		}
		// Before creating anything: a caller with nowhere to send the invite gets no channel.
		const email = yield* callerEmail(tenant)
		const { view, created } = yield* ensureChannel(tenant.orgId, tenant.userId)
		return { channel: view, email, created } satisfies SupportChannelForCaller
	})

	const sendInvite = Effect.fn("SupportChannelService.sendInvite")(function* (
		channel: ActiveSupportChannel,
		email: string,
	) {
		yield* slack
			.call("conversations.inviteShared", {
				channel: channel.channelId,
				emails: email,
				// Let the customer's side bring in their own teammates without asking us.
				external_limited: false,
			})
			.pipe(
				Effect.catchTag("@maple/backend/support/SupportSlackRefusedError", (refused) =>
					Effect.fail(
						new SupportChannelUnavailableError({
							message: refused.message,
							operation: refused.method,
							slackError: refused.error,
						}),
					),
				),
			)
	})

	return { retrieve, ensureForCaller, sendInvite } satisfies SupportChannelServiceApi
})

export class SupportChannelService extends Context.Service<SupportChannelService, SupportChannelServiceApi>()(
	"@maple/backend/services/support/SupportChannelService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				SupportSlackClient.layer,
				OrgMembersService.layer,
				OrganizationService.layer,
				SecureRandom.layerWebCrypto,
			),
		),
	)
}
