import * as Policy from "@maple/domain/policy"
import { assert, it } from "@effect/vitest"
import { Effect, Exit, Fiber, Layer, Option, Schema, Array as Arr } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { supportChannelName } from "./SupportChannelService"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"
import { SupportChannelService } from "./SupportChannelService"
import { SupportSlackClient, SupportSlackRefusedError, type SupportSlackMethod } from "./SupportSlackClient"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_support")
const USER = Schema.decodeSync(UserId)("user_support")
const tenant: TenantContext = {
	orgId: ORG,
	userId: USER,
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "clerk",
}

const die = () => Effect.die(new Error("not exercised by this test"))

interface World {
	configured: boolean
	inviteFails: boolean
	/** Private channels the bot is in, as `users.conversations` reports them. */
	botChannels: Array<{ id: string; name: string; creator: string }>
	/** Runs while Slack is "creating", to stage a concurrent takeover. */
	duringCreate: (() => Promise<void>) | null
	takenNames: Set<string>
	orgName: string
	calls: Array<{ method: SupportSlackMethod; body: Record<string, unknown> }>
}

const freshWorld = (): World => ({
	configured: true,
	inviteFails: false,
	duringCreate: null,
	botChannels: [],
	takenNames: new Set(),
	orgName: "Acme Inc.",
	calls: [],
})

const stubs = (world: World) =>
	Layer.mergeAll(
		Layer.succeed(SupportSlackClient, {
			get configured() {
				return world.configured
			},
			teamUserIds: ["U_MAPLE"],
			call: (method, body) =>
				Effect.suspend(() => {
					world.calls.push({ method, body })
					if (method === "conversations.create") {
						const name = String(body.name)
						if (world.takenNames.has(name)) {
							return Effect.fail(
								new SupportSlackRefusedError({
									message: "taken",
									method,
									error: "name_taken",
								}),
							)
						}
						world.takenNames.add(name)
						const hook = world.duringCreate
						return Effect.promise(() => hook?.() ?? Promise.resolve()).pipe(
							Effect.as({ ok: true, channel: { id: `C_${name}`, name } }),
						)
					}
					if (method === "auth.test") return Effect.succeed({ ok: true, user_id: "U_BOT" })
					if (method === "users.conversations") {
						return Effect.succeed({ ok: true, channels: world.botChannels })
					}
					if (method === "conversations.inviteShared" && world.inviteFails) {
						return Effect.fail(
							new SupportSlackRefusedError({
								message: "refused",
								method,
								error: "ratelimited",
							}),
						)
					}
					return Effect.succeed({ ok: true })
				}),
		}),
		Layer.succeed(OrgMembersService, {
			listMembers: die,
			listOrganizationsOf: die,
			listMemberActivity: die,
			resolveMembers: (_orgId, userIds) =>
				Effect.succeed(
					Arr.map(userIds, (userId) => ({
						userId,
						email: `${userId}@acme.com`,
						name: null,
						imageUrl: null,
					})),
				),
		}),
		Layer.succeed(OrganizationService, {
			create: die,
			chooseRegion: die,
			retrieve: (orgId) =>
				Effect.succeed({
					id: orgId,
					name: world.orgName,
					slug: "acme",
					imageUrl: null,
					createdAtMs: 0,
				}),
		}),
	)

const makeLayer = (world: World, testDb: TestDb) =>
	Layer.effect(SupportChannelService, SupportChannelService.make).pipe(
		Layer.provide(Layer.mergeAll(stubs(world), testDb.layer, SecureRandom.layerWebCrypto)),
	)

const methods = (world: World) => Arr.map(world.calls, (call) => call.method)

/** What the route does: ensure, then invite. */
const invite = (tenant: TenantContext) =>
	Effect.gen(function* () {
		const service = yield* SupportChannelService
		const result = yield* service.ensureForCaller(tenant)
		yield* service.sendInvite(result.channel, result.email)
		return result
	})

it("supportChannelName", () => {
	// slugs the org name into Slack's alphabet
	assert.strictEqual(supportChannelName("Acme Inc.", "org_1"), "maple-acme-inc")
	assert.strictEqual(supportChannelName("Café  Ünïcode!", "org_1"), "maple-cafe-unicode")

	// falls back to the org id and suffixes retries
	assert.strictEqual(supportChannelName("日本", "org_ABC"), "maple-org_abc")
	assert.strictEqual(supportChannelName("Acme", "org_1", 2), "maple-acme-3")
})

it.effect("SupportChannelService", () =>
	Effect.gen(function* () {
		{
			// posts an org name as text, never as a mention or a link
			const world = freshWorld()
			world.orgName = "<!channel> & <https://example.test|Acme>"
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				yield* invite(tenant)
				const welcome = Arr.findFirst(world.calls, (call) => call.method === "chat.postMessage")
				assert.isTrue(Option.isSome(welcome))
				if (Option.isSome(welcome)) {
					assert.include(
						String(welcome.value.body.text),
						"This is &lt;!channel&gt; &amp; &lt;https://example.test|Acme&gt;'s shared channel",
					)
				}
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// never adopts a channel another org has recorded
			const world = freshWorld()
			world.takenNames.add("maple-acme-inc")
			world.botChannels = [{ id: "C_other", name: "maple-acme-inc", creator: "U_BOT" }]
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO org_support_channels (org_id, slack_channel_id, slack_channel_name, created_by_user_id, created_at, updated_at)
					 VALUES ('org_other_acme', 'C_other', 'maple-acme-inc', 'user_other', now(), now())`,
					),
				)
				const result = yield* invite(tenant)
				assert.strictEqual(result.channel.channelName, "maple-acme-inc-2")
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// reports unavailable and refuses to invite without a bot token
			const world = freshWorld()
			world.configured = false
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const service = yield* SupportChannelService
				assert.deepStrictEqual(yield* service.retrieve(ORG), { status: "unavailable" })
				const exit = yield* Effect.exit(invite(tenant))
				assert.isTrue(Exit.isFailure(exit))
				assert.strictEqual(world.calls.length, 0)
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// never lets a creator that lost its reservation overwrite the new owner's row
			const world = freshWorld()
			const testDb = freshDb()
			// While this request waits on Slack, someone else takes the reservation over.
			world.duringCreate = () =>
				executeSql(
					testDb,
					`UPDATE org_support_channels SET reservation_id = 'someone_else' WHERE org_id = $1`,
					[ORG],
				).then(() => undefined)
			yield* Effect.gen(function* () {
				const error = yield* Effect.flip((yield* SupportChannelService).ensureForCaller(tenant))
				assert.strictEqual(error._tag, "@maple/http/errors/SupportChannelUnavailableError")
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ slack_channel_id: string | null; reservation_id: string | null }>(
						testDb,
						`SELECT slack_channel_id, reservation_id FROM org_support_channels WHERE org_id = $1`,
						[ORG],
					),
				)
				assert.strictEqual(row?.slack_channel_id, null)
				assert.strictEqual(row?.reservation_id, "someone_else")
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// never adopts an unrecorded bot-created channel (e.g., from a deleted org)
			const world = freshWorld()
			world.takenNames.add("maple-acme-inc")
			world.botChannels = [{ id: "C_deleted_org", name: "maple-acme-inc", creator: "U_BOT" }]
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const result = yield* invite(tenant)
				assert.strictEqual(result.channel.channelId, "C_maple-acme-inc-2")
				assert.strictEqual(result.channel.channelName, "maple-acme-inc-2")
				assert.isFalse(methods(world).includes("auth.test"))
				assert.isFalse(methods(world).includes("users.conversations"))
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// two concurrent orgs with the same name never share a Slack channel id
			const world = freshWorld()
			const testDb = freshDb()
			const otherTenant: TenantContext = {
				...tenant,
				orgId: Schema.decodeSync(OrgId)("org_support_other"),
				userId: Schema.decodeSync(UserId)("user_support_other"),
			}
			let firstEnteredCreate!: () => void
			const createdInSlack = new Promise<void>((resolve) => {
				firstEnteredCreate = resolve
			})
			let releaseFirst!: () => void
			const allowFirstFinalize = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			let hooked = false
			world.duringCreate = () => {
				if (hooked) return Promise.resolve()
				hooked = true
				world.botChannels.push({ id: "C_maple-acme-inc", name: "maple-acme-inc", creator: "U_BOT" })
				firstEnteredCreate()
				return allowFirstFinalize
			}
			yield* Effect.gen(function* () {
				const firstFiber = yield* Effect.forkChild(invite(tenant))
				yield* Effect.promise(() => createdInSlack)
				// Org B creates while Org A has created `maple-acme-inc` in Slack but not yet finalized in DB.
				const second = yield* invite(otherTenant)
				releaseFirst()
				const first = yield* Fiber.join(firstFiber)
				assert.notStrictEqual(first.channel.channelId, second.channel.channelId)
				assert.strictEqual(first.channel.channelName, "maple-acme-inc")
				assert.strictEqual(second.channel.channelName, "maple-acme-inc-2")
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
		{
			// answers busy while another request holds a live reservation
			const world = freshWorld()
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO org_support_channels (org_id, reserved_at, created_by_user_id, created_at, updated_at)
					 VALUES ($1, now(), 'user_other', now(), now())`,
						[ORG],
					),
				)
				const error = yield* Effect.flip(invite(tenant))
				assert.strictEqual(error._tag, "@maple/http/errors/SupportChannelBusyError")
				assert.isFalse(methods(world).includes("conversations.create"))
			}).pipe(Effect.provide(makeLayer(world, testDb)))
		}
	}),
)
