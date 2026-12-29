import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { Clock, Effect, Exit, Layer, Option, Schema } from "effect"
import { HttpRouter, type HttpServerRequest } from "effect/http"
import { DEFAULT_MAPLE_REGION } from "@maple/domain/organization-regions"
import { ClerkWebhookSecret } from "@maple/infra/secrets"
import { MembershipRevocationService } from "@maple/backend-lifecycle/MembershipRevocationService"
import { type CurrentMembership, OrgMembershipService } from "@maple/backend-core/auth/OrgMembershipService"
import { RolesService, type SettledMembership } from "@/services/roles/RolesService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import {
	CLERK_MEMBERSHIP_EVENTS,
	decodeClerkEnvelope,
	decodeClerkOrganizationMembership,
	decodeClerkUserCreated,
	decodeClerkDirectoryGroup,
	decodeClerkUserDeleted,
	decodeClerkUserUpdated,
	isClerkDirectoryGroupEvent,
	isClerkMembershipEvent,
	membershipProductEvent,
	signupCompletedEvent,
	type ClerkMembershipEventType,
} from "@maple/backend-core/product-events/clerk-events"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { AdConversionsService } from "@maple/backend-core/ad-conversions/AdConversionsService"
import { decodeAdClick } from "@maple/backend-core/ad-conversions/ad-click"
import { EnterpriseSsoService } from "@maple/backend-core/org/enterprise-sso/EnterpriseSsoService"
import { receiveSvixWebhook, webhookText } from "./svix-receiver"
import * as Policy from "@maple/domain/policy"

/**
 * Clerk webhook receiver. Three jobs:
 *
 * - `user.created` → `signup_completed` product event; membership created /
 *   deleted → `member_joined` / `member_removed`.
 * - membership lifecycle → an org audit entry (`member.added` / `role_changed`
 *   / `removed`). Membership is the one org change the web app makes in Clerk
 *   rather than through Maple's API, so this receiver is the only writer of
 *   `affected_user`. Enabling the three `organizationMembership.*` events in
 *   the Clerk dashboard is what turns it on.
 * - membership removal/demotion → the revocation sweep. This is the only thing
 *   in Maple that runs when somebody stops being a member of an organization;
 *   without it the membership cache and every user-bound credential keep
 *   answering yes indefinitely.
 *
 * - membership removal also takes the member off the organization's SSO bypass list.
 *
 * - SCIM: `directoryGroup.*` keeps the org's IdP groups for the role mapping picker (home region
 *   only), and `user.updated` with `deprovisioned` runs the user sweep in every region. A member
 *   whose membership predates directory sync keeps it after deactivation, so this is what ends
 *   their keys.
 *
 * Public route; authenticity is the Svix signature (`CLERK_WEBHOOK_SECRET`).
 * Any other event type is acknowledged with 200 so Clerk does not retry it.
 *
 * One Clerk instance serves every region, so each region's API registers its
 * own endpoint (and secret) and receives every event. Every region runs the
 * revocation sweep, because a credential is honoured by the instance that
 * minted it; only the organization's home region writes the audit entry and
 * the product event, and `user.created` is counted by the default region.
 */
const ROUTE = "/webhooks/clerk"

const decodeOrgId = Schema.decodeUnknownOption(OrgId)
const decodeUserId = Schema.decodeUnknownOption(UserId)
const decodeRole = Schema.decodeUnknownOption(RoleName)

const handler = Effect.gen(function* () {
	const webhookSecret = yield* ClerkWebhookSecret
	const productEvents = yield* ProductEventsService
	const revocation = yield* MembershipRevocationService
	const audit = yield* AuditLogService
	const regions = yield* OrganizationRegionService
	const sso = yield* EnterpriseSsoService
	const roles = yield* RolesService
	const adConversions = yield* AdConversionsService
	const memberships = yield* OrgMembershipService

	/**
	 * The membership as Clerk holds it now: Svix redelivers and does not order, so an event can
	 * describe a state since replaced. None when Clerk cannot answer, and the event is taken as sent.
	 */
	const membershipNow = Effect.fn("ClerkWebhook.membershipNow")(function* (orgId: OrgId, userId: UserId) {
		if (memberships.directory === "none") return Option.none<CurrentMembership>()
		return yield* memberships
			.currentMembership(userId, orgId)
			.pipe(
				Effect.catchTag("@maple/http/errors/AuthorizationUnavailableError", (error) =>
					Effect.logWarning("Clerk membership lookup failed; sweeping by the event").pipe(
						Effect.annotateLogs({ orgId, userId, message: error.message }),
						Effect.as(Option.none<CurrentMembership>()),
					),
				),
			)
	})

	/** The membership a removal arrived after: Clerk holds one with another id, so the person rejoined. */
	const rejoinedSince = (orgId: OrgId, userId: UserId, removedMembershipId: string | undefined) =>
		removedMembershipId === undefined
			? Effect.succeedNone
			: membershipNow(orgId, userId).pipe(
					Effect.map(Option.filter((current) => current.id !== removedMembershipId)),
				)

	/** The ad click a sign-up carried, kept for the Google Ads upload. Failures only log. */
	const recordAdSignup = Effect.fn("ClerkWebhook.adSignup")(function* (
		rawUserId: string,
		unsafeMetadata: unknown,
		createdAtMs: number,
	) {
		const decoded = decodeAdClick(unsafeMetadata, createdAtMs)
		yield* Effect.annotateCurrentSpan({ "maple.ad_click.outcome": decoded._tag })
		if (decoded._tag === "Invalid") {
			yield* Effect.logInfo("Clerk user.created carried an unreadable ad click").pipe(
				Effect.annotateLogs({ reason: decoded.reason }),
			)
			return
		}
		const userId = decodeUserId(rawUserId)
		if (decoded._tag === "Absent" || Option.isNone(userId)) return
		yield* adConversions
			.recordSignup(userId.value, decoded.click, createdAtMs)
			.pipe(
				Effect.catchTag("@maple/backend/ad-conversions/AdConversionPersistenceError", (error) =>
					Effect.logError("Ad sign-up conversion was not recorded").pipe(
						Effect.annotateLogs({ error: error.message }),
					),
				),
			)
	})

	/**
	 * A revocation that only half-ran is the state this whole handler exists to
	 * prevent, so a failure is loud: 500, Clerk retries, and the failed delivery
	 * is visible in both Clerk's dashboard and the span. Every step is
	 * predicate-driven and idempotent, so a retry converges rather than
	 * double-applying — which is what makes "fail loudly" the safe choice here
	 * rather than a source of duplicate work.
	 */
	const revoke = Effect.fn("ClerkWebhook.revoke")(function* <E>(run: Effect.Effect<unknown, E>) {
		const outcome = yield* run.pipe(Effect.option)
		if (Option.isNone(outcome)) {
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 500,
				"maple.webhook.outcome": "revocation_failed",
			})
			return webhookText("Membership revocation failed", 500)
		}
		yield* Effect.annotateCurrentSpan({
			"http.response.status_code": 200,
			"maple.webhook.outcome": "handled",
		})
		return webhookText("ok", 200)
	})

	const customRoleUnsettled = Effect.gen(function* () {
		yield* Effect.annotateCurrentSpan({
			"http.response.status_code": 500,
			"maple.webhook.outcome": "custom_role_settle_failed",
		})
		return webhookText("Custom role check failed", 500)
	})

	const handleMembership = Effect.fn("ClerkWebhook.membership")(function* (
		data: unknown,
		event: ClerkMembershipEventType,
		timestamp: number | undefined,
	) {
		const payload = yield* decodeClerkOrganizationMembership(data).pipe(Effect.option)
		if (Option.isNone(payload)) {
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 400,
				"maple.webhook.outcome": "parse_rejected",
			})
			return webhookText("Unrecognized membership payload", 400)
		}
		const orgId = decodeOrgId(payload.value.organization.id)
		const userId = decodeUserId(payload.value.public_user_data.user_id)
		if (Option.isNone(orgId) || Option.isNone(userId)) {
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 400,
				"maple.webhook.outcome": "parse_rejected",
			})
			return webhookText("Unrecognized membership identifiers", 400)
		}
		const home = yield* regions.servedHere(orgId.value)
		yield* Effect.annotateCurrentSpan({ "maple.webhook.org_home": home })
		// Recording is the home region's alone; the sweep below is every region's. An API key is
		// honoured by the instance that minted it, and an organization that chose its region after
		// sign-up may still have keys on the default one.
		const recorded = home === "here"
		// Recording on a guess would put the entry in the wrong region, or in two: Svix redelivers.
		const regionUnknown = Effect.gen(function* () {
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 503,
				"maple.webhook.outcome": "region_unknown",
			})
			return webhookText("Could not tell which region the organization lives in", 503)
		})
		if (recorded) {
			// Clerk's payload names the member, never the admin who acted, so
			// attributing this to a user would be a guess. `system` says truthfully
			// that Maple learned of the change rather than made it. Recorded before
			// the sweep: a revocation that fails and retries must not lose the entry.
			yield* audit.record({
				orgId: orgId.value,
				actor: { type: "system" },
				source: "system",
				action: `member.${CLERK_MEMBERSHIP_EVENTS[event]}`,
				affectedUserId: userId.value,
				...Option.match(Option.fromUndefinedOr(payload.value.role), {
					onNone: () => undefined,
					onSome: (role) => ({ metadata: { role } }),
				}),
			})
		}
		const productEvent = recorded ? membershipProductEvent(event, payload.value, timestamp) : undefined
		if (event === "organizationMembership.created") {
			// A cached membership list from before the join would hide the new org for minutes.
			const evicted = yield* revoke(revocation.invalidateMembership(userId.value))
			if (evicted.status !== 200) return evicted
			if (home === "unknown") return yield* regionUnknown
			if (productEvent !== undefined) yield* productEvents.track(productEvent)
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 200,
				"maple.webhook.outcome": recorded ? "handled" : "not_home_region",
			})
			return webhookText("ok", 200)
		}
		if (event === "organizationMembership.deleted") {
			const rejoined = yield* rejoinedSince(orgId.value, userId.value, payload.value.id)
			if (Option.isSome(rejoined)) {
				// Swept as a demotion to the new membership: a key pinned past its role still goes. A
				// custom role counts only as its definition has it.
				const settled =
					rejoined.value.isCustom === true
						? yield* roles.settleMembership(orgId.value, userId.value).pipe(Effect.option)
						: Option.some<SettledMembership>(rejoined.value)
				if (Option.isNone(settled)) return yield* customRoleUnsettled
				const demoted = yield* revoke(
					revocation.demoteMembership(
						orgId.value,
						userId.value,
						settled.value.grants,
						settled.value.namespaces,
					),
				)
				if (demoted.status !== 200) return demoted
				if (home === "unknown") return yield* regionUnknown
				if (productEvent !== undefined) yield* productEvents.track(productEvent)
				yield* Effect.annotateCurrentSpan({ "maple.webhook.outcome": "removal_superseded" })
				return demoted
			}
			const response = yield* revoke(revocation.revokeMembership(orgId.value, userId.value))
			if (response.status === 200) {
				// A former member must not keep a way past the org's SSO. Only the home region holds the
				// connection, so every other region finds nothing; a failure is retried like the sweep.
				const bypass = yield* sso
					.removeFormerMemberBypass(orgId.value, userId.value)
					.pipe(Effect.option)
				if (Option.isNone(bypass)) {
					yield* Effect.annotateCurrentSpan({
						"http.response.status_code": 500,
						"maple.webhook.outcome": "bypass_removal_failed",
					})
					return webhookText("SSO bypass removal failed", 500)
				}
			}
			// Swept first, so an unanswered lookup never leaves credentials standing while it retries.
			if (home === "unknown" && response.status === 200) return yield* regionUnknown
			// Only once the sweep succeeded: a 500 is retried by Clerk and would emit it twice.
			if (response.status === 200 && productEvent !== undefined)
				yield* productEvents.track(productEvent)
			return response
		}

		// A role change is not just a cache eviction: CLI/MCP/device keys pin the
		// minting user's roles (and custom permissions) and are never re-checked, so
		// a demotion has to go and take those keys away. A promotion strips nothing.
		const role = payload.value.role === undefined ? Option.none() : decodeRole(payload.value.role)
		if (Option.isNone(role)) {
			// Clerk always sends `role`; without one we cannot tell a demotion from
			// a promotion, and guessing "demoted" would revoke a promoted admin's
			// keys. Evict and say so loudly instead of silently doing nothing.
			yield* Effect.logError("Clerk membership update carried no usable role").pipe(
				Effect.annotateLogs({ orgId: orgId.value, userId: userId.value }),
			)
			yield* Effect.annotateCurrentSpan({ "maple.webhook.role_missing": true })
			const evicted = yield* revoke(revocation.invalidateMembership(userId.value))
			return home === "unknown" && evicted.status === 200 ? yield* regionUnknown : evicted
		}
		// Swept by what the member holds now, not by what the event says. A custom role's codes are
		// also checked against its definition, so one set by hand in Clerk cannot revive stale codes.
		const held =
			role.value === Policy.CUSTOM_ROLE_CLERK_KEY
				? Policy.membershipRoleFromMetadata(payload.value.public_metadata)
				: Option.none()
		const current = Option.isSome(held)
			? Option.none<CurrentMembership>()
			: yield* membershipNow(orgId.value, userId.value)
		const isCustom =
			Option.isSome(held) || Option.exists(current, (membership) => membership.isCustom === true)
		const settled = isCustom
			? yield* roles.settleMembership(orgId.value, userId.value).pipe(Effect.option)
			: Option.some<SettledMembership>(
					Option.getOrElse(current, () => ({ grants: Policy.grantsOf([role.value], []) })),
				)
		if (Option.isNone(settled)) return yield* customRoleUnsettled
		const demoted = yield* revoke(
			revocation.demoteMembership(
				orgId.value,
				userId.value,
				settled.value.grants,
				settled.value.namespaces,
			),
		)
		if (demoted.status !== 200) return demoted
		if (home === "unknown") return yield* regionUnknown
		return demoted
	})

	return Effect.fn("ClerkWebhook.receive")(function* (req: HttpServerRequest.HttpServerRequest) {
		yield* Effect.annotateCurrentSpan({ "http.request.method": req.method, "http.route": ROUTE })

		const received = yield* receiveSvixWebhook({
			provider: "clerk",
			secret: webhookSecret,
			request: req,
		})
		if (received._tag === "rejected") return received.response

		const envelope = yield* decodeClerkEnvelope(received.body).pipe(Effect.option)
		if (Option.isNone(envelope)) {
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 400,
				"maple.webhook.outcome": "rejected",
				"maple.webhook.reason": "parse_rejected",
			})
			return webhookText("Unrecognized payload", 400)
		}
		yield* Effect.annotateCurrentSpan({ "maple.webhook.event": envelope.value.type })

		if (isClerkMembershipEvent(envelope.value.type)) {
			return yield* handleMembership(envelope.value.data, envelope.value.type, envelope.value.timestamp)
		}
		if (isClerkDirectoryGroupEvent(envelope.value.type)) {
			const group = yield* decodeClerkDirectoryGroup(envelope.value.data).pipe(Effect.option)
			if (Option.isNone(group)) {
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 400,
					"maple.webhook.outcome": "parse_rejected",
				})
				return webhookText("Unrecognized directory group payload", 400)
			}
			const outcome = yield* sso
				.applyDirectoryGroup({
					directoryId: group.value.directory_id,
					groupId: group.value.id,
					displayName: group.value.display_name,
					updatedAt: group.value.updated_at,
					deleted: envelope.value.type === "directoryGroup.deleted",
				})
				.pipe(Effect.option)
			if (Option.isNone(outcome)) {
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 500,
					"maple.webhook.outcome": "directory_group_failed",
				})
				return webhookText("Directory group could not be saved", 500)
			}
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 200,
				"maple.webhook.outcome": outcome.value === "applied" ? "handled" : "not_home_region",
			})
			return webhookText("ok", 200)
		}
		if (envelope.value.type === "user.updated") {
			const user = yield* decodeClerkUserUpdated(envelope.value.data).pipe(Effect.option)
			const userId = Option.flatMap(user, (u) =>
				u.deprovisioned === true ? decodeUserId(u.id) : Option.none(),
			)
			if (Option.isSome(userId)) {
				// Clerk sets this only once every directory managing the user has deprovisioned them,
				// and then the user cannot sign in anywhere, so every org's credentials go too.
				yield* Effect.annotateCurrentSpan({ "maple.webhook.deprovisioned": true })
				// Deliveries are unordered: an old one after a reactivation must not take new keys away.
				const stillDeprovisioned = yield* sso.confirmDeprovisioned(userId.value)
				if (!stillDeprovisioned) {
					yield* Effect.annotateCurrentSpan({
						"http.response.status_code": 200,
						"maple.webhook.outcome": "stale_deprovision",
					})
					return webhookText("ok", 200)
				}
				return yield* revoke(revocation.revokeUser(userId.value))
			}
			yield* Effect.annotateCurrentSpan({
				"http.response.status_code": 200,
				"maple.webhook.outcome": "ignored",
			})
			return webhookText("ok", 200)
		}
		if (envelope.value.type === "user.deleted") {
			const payload = yield* decodeClerkUserDeleted(envelope.value.data).pipe(Effect.option)
			const rawId = Option.isSome(payload) ? payload.value.id : undefined
			// Clerk's delete envelope may legitimately omit the id. There is then no
			// user to sweep and no retry that can produce one, so a 400 would only
			// burn Svix's retry budget and end as a failed delivery nobody sees.
			// 200 and an error log: the sweep that did not run is on the record.
			if (Option.isSome(payload) && rawId === undefined) {
				yield* Effect.logError("Clerk user.deleted carried no user id; no revocation sweep ran")
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 200,
					"maple.webhook.outcome": "unresolvable_user",
				})
				return webhookText("ok", 200)
			}
			const userId = rawId === undefined ? Option.none() : decodeUserId(rawId)
			if (Option.isNone(userId)) {
				yield* Effect.annotateCurrentSpan({
					"http.response.status_code": 400,
					"maple.webhook.outcome": "parse_rejected",
				})
				return webhookText("Unrecognized user payload", 400)
			}
			// The ad click goes with the user. Both always run, so neither failure skips the sweep.
			return yield* revoke(
				revocation.revokeUser(userId.value).pipe(
					Effect.exit,
					Effect.flatMap((swept) =>
						adConversions
							.forgetUser(userId.value)
							.pipe(
								Effect.flatMap(() =>
									Exit.isSuccess(swept) ? Effect.void : Effect.failCause(swept.cause),
								),
							),
					),
				),
			)
		}

		// A signup has no home region, so one region counts it.
		if (envelope.value.type === "user.created" && regions.region !== DEFAULT_MAPLE_REGION) {
			yield* Effect.annotateCurrentSpan({ "maple.webhook.outcome": "other_region" })
		} else if (envelope.value.type === "user.created") {
			const user = yield* decodeClerkUserCreated(envelope.value.data).pipe(
				Effect.tapError((error) =>
					Effect.logInfo("Clerk user.created payload failed to decode").pipe(
						Effect.annotateLogs({ error: String(error) }),
					),
				),
				Effect.option,
			)
			if (Option.isSome(user)) {
				yield* productEvents.track(signupCompletedEvent(user.value, envelope.value.timestamp))
				const createdAtMs =
					user.value.created_at ?? envelope.value.timestamp ?? (yield* Clock.currentTimeMillis)
				yield* recordAdSignup(user.value.id, user.value.unsafe_metadata, createdAtMs)
				yield* Effect.annotateCurrentSpan({ "maple.webhook.outcome": "handled" })
			} else {
				yield* Effect.annotateCurrentSpan({ "maple.webhook.outcome": "parse_rejected" })
			}
		} else {
			yield* Effect.annotateCurrentSpan({ "maple.webhook.outcome": "ignored" })
		}

		yield* Effect.annotateCurrentSpan({ "http.response.status_code": 200 })
		return webhookText("ok", 200)
	})
})

/**
 * The route with `MembershipRevocationService` still an open requirement, so a
 * test can drive the handler against a stub without a database.
 */
export const ClerkWebhookRoute = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const routeHandler = yield* handler
		yield* router.add("POST", ROUTE, routeHandler)
	}),
)

export const ClerkWebhookRouter = ClerkWebhookRoute.pipe(
	// Provided here rather than in the HTTP graph: the sweep pulls in the edge
	// cache and the destination encryption key, and nothing else in the router
	// tree needs them.
	Layer.provide(
		Layer.mergeAll(MembershipRevocationService.layer, RolesService.layer, AdConversionsService.layer),
	),
)
