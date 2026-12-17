import * as Policy from "@maple/domain/policy"
import { RoleName } from "@maple/domain/http"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { ONBOARDING_REWARD_WINDOW_MS } from "@maple/domain/onboarding-checklist"
import { CLAIM_LEASE_MS } from "@maple/backend/services/org/OnboardingChecklistService"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { Env } from "@maple/backend/platform/Env"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { AlertSetupReads } from "@maple/backend/services/alerts/AlertSetupReads"
import { AutumnClient, type AutumnResult } from "@maple/backend/services/billing/autumn-http"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { OnboardingChecklistService } from "@maple/backend/services/org/OnboardingChecklistService"
import { OnboardingService } from "@maple/backend/services/org/OnboardingService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { OrganizationService } from "@maple/backend/services/org/OrganizationService"
import { readOrgCreatedAt } from "@maple/backend/services/org/org-created-at"
import { SignalPresenceService } from "@maple/backend/services/org/SignalPresenceService"
import { SupportChannelService } from "@maple/backend/services/support/SupportChannelService"
import { ProductEventsService } from "@maple/backend/services/product-events/ProductEventsService"

const asRole = Schema.decodeSync(RoleName)

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_checklist")
const USER = Schema.decodeSync(UserId)("user_checklist")
const tenant: TenantContext = {
	orgId: ORG,
	userId: USER,
	roles: [asRole("org:admin")],
	permissions: Policy.grantsOf([asRole("org:admin")]),
	authMode: "self_hosted",
}

const die = () => Effect.die(new Error("not exercised by this test"))

/**
 * The org's state as each collaborator would report it, plus what they were asked. Tests flip
 * the fields; the stubs read them at call time so one layer serves every scenario.
 */
interface World {
	orgCreatedAtMs: number | null
	orgLookupFails: boolean
	telemetryPresent: boolean
	ruleCount: number
	destinationCount: number
	memberCount: number
	membersFail: boolean
	rulesFail: boolean
	customerStatus: number
	/** Only this customer read (1-based) answers `customerStatus`; the others succeed. All when unset. */
	customerFailingRead?: number
	customerReads: number
	redeemStatus: number
	/** Autumn's customer subscriptions, already camelized as the client returns them. */
	subscriptions: Array<{ planId: string; status: string; addOn?: boolean }>
	orgLookups: number
	supportChannel: "unavailable" | "not_created" | "active"
	redeems: Array<{ customerId: string; planId: string; rewardId: string }>
}

const freshWorld = (): World => ({
	supportChannel: "unavailable",
	// The test clock starts at 0, so "created now" is 0 and the window closes a day later.
	orgCreatedAtMs: 0,
	orgLookupFails: false,
	telemetryPresent: true,
	ruleCount: 1,
	destinationCount: 1,
	memberCount: 2,
	membersFail: false,
	rulesFail: false,
	customerStatus: 200,
	customerReads: 0,
	redeemStatus: 200,
	subscriptions: [
		{ planId: "bringyourowncloud", status: "active", addOn: true },
		{ planId: "startup", status: "active" },
	],
	orgLookups: 0,
	redeems: [],
})

const ok = (response: unknown = {}): AutumnResult => ({ statusCode: 200, response })

const stubs = (world: World) =>
	Layer.mergeAll(
		Layer.succeed(SupportChannelService, {
			retrieve: () =>
				Effect.sync(() =>
					world.supportChannel === "active"
						? { status: "active", channelId: "C1", channelName: "maple-acme", createdAtMs: 0 }
						: { status: world.supportChannel },
				),
			ensureForCaller: die,
			sendInvite: die,
		}),
		Layer.mock(OrganizationService)({
			retrieve: (orgId) =>
				Effect.suspend(() => {
					world.orgLookups += 1
					return world.orgLookupFails
						? Effect.die(new Error("clerk unreachable"))
						: Effect.succeed({
								id: orgId,
								name: "Acme",
								slug: "acme",
								imageUrl: null,
								createdAtMs: world.orgCreatedAtMs,
							})
				}),
		}),
		Layer.succeed(SignalPresenceService, {
			read: () =>
				Effect.sync(() => ({
					generatedAt: 0,
					windowStart: 0,
					windowEnd: 0,
					warehouseAvailable: true,
					signals: [
						{
							signal: "traces",
							status: world.telemetryPresent ? "present" : "absent",
							count: 1,
							firstSeen: null,
							lastSeen: null,
						},
						{ signal: "sessions", status: "present", count: 1, firstSeen: null, lastSeen: null },
					],
				})),
		}),
		Layer.succeed(OrgMembersService, {
			listMembers: () =>
				Effect.suspend(() =>
					world.membersFail
						? Effect.die(new Error("clerk unreachable"))
						: Effect.succeed(
								Array.from({ length: world.memberCount }, (_, index) => ({
									userId: Schema.decodeSync(UserId)(`user_${index}`),
									email: `member${index}@example.com`,
									name: null,
									imageUrl: null,
								})),
							),
				),
			listOrganizationsOf: die,
			listMemberActivity: die,
			resolveMembers: die,
		}),
		Layer.succeed(AutumnClient, {
			getOrCreateCustomer: () =>
				Effect.sync(() => {
					world.customerReads += 1
					const fails =
						world.customerStatus !== 200 &&
						(world.customerFailingRead === undefined ||
							world.customerFailingRead === world.customerReads)
					return fails
						? { statusCode: world.customerStatus, response: { message: "autumn down" } }
						: ok({ id: ORG, subscriptions: world.subscriptions })
				}),
			aggregateEvents: die,
			attach: die,
			previewAttach: die,
			cancelPlans: die,
			openCustomerPortal: die,
			listPlans: die,
			applyReward: (customerId, options) =>
				Effect.sync(() => {
					world.redeems.push({ customerId, ...options })
					return world.redeemStatus === 200
						? ok({ success: true })
						: { statusCode: world.redeemStatus, response: { message: "autumn down" } }
				}),
			updateCustomerBillingControls: die,
			updateCustomerIdentity: die,
		}),
	)

const config = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3510",
			MCP_PORT: "3511",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

const makeLayer = (world: World, testDb: TestDb, realAlerts = false) => {
	const envLive = Env.layer.pipe(Layer.provide(config()))
	return Layer.effect(OnboardingChecklistService, OnboardingChecklistService.make).pipe(
		// `provideMerge` so tests can reach the real key service to mint and touch a key.
		Layer.provideMerge(
			Layer.mergeAll(
				stubs(world),
				realAlerts
					? AlertSetupReads.layer
					: Layer.succeed(AlertSetupReads, {
							ruleCount: () =>
								Effect.suspend(() =>
									world.rulesFail
										? Effect.die(new Error("rules table unreadable"))
										: Effect.succeed(world.ruleCount),
								),
							destinationCount: () => Effect.sync(() => world.destinationCount),
						}),
				OnboardingService.layer.pipe(Layer.provide(ProductEventsService.noop)),
				ApiKeysService.layer,
				VcsRepository.layer,
				EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive)),
			),
		),
		Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)),
	)
}

const claimedAtInDb = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ reward_claimed_at: Date | null }>(
			testDb,
			`SELECT reward_claimed_at FROM org_onboarding_state WHERE org_id = $1`,
			[ORG],
		),
	).pipe(Effect.map((row) => row?.reward_claimed_at ?? null))

const reservedAtInDb = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ reward_reserved_at: Date | null }>(
			testDb,
			`SELECT reward_reserved_at FROM org_onboarding_state WHERE org_id = $1`,
			[ORG],
		),
	).pipe(Effect.map((row) => row?.reward_reserved_at ?? null))

/** An active GitHub installation, written the way the connect callback would. */
const connectGithub = (testDb: TestDb, status: "active" | "suspended" = "active") =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`WITH source AS (INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at) VALUES (gen_random_uuid()::text, $2, 'Source', 'github', 'integration', now(), now()) RETURNING id) INSERT INTO vcs_installations
			   (id, org_id, provider, external_installation_id, account_login, account_type,
			    external_account_id, installed_by_user_id, status, created_at, updated_at, source_id)
			 SELECT $1, $2, 'github', '42', 'acme', 'organization', '7', $3, $4, now(), now(), source.id FROM source`,
			[
				status === "active"
					? "0b2c1c3e-1d2a-4f3b-9c8d-0000000000a1"
					: "0b2c1c3e-1d2a-4f3b-9c8d-0000000000b2",
				ORG,
				USER,
				status,
			],
		),
	)

/** Mint an MCP key and record a use of it — the one step the stubs cannot flip. */
const useMcpKey = Effect.gen(function* () {
	const keys = yield* ApiKeysService
	const created = yield* keys.create(ORG, USER, { name: "cursor", kind: "mcp" })
	yield* keys.touchLastUsed(created.id)
})

describe("OnboardingChecklistService.read", () => {
	it.effect("counts only this org's visible rules and validated destinations before a claim", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		const sql = (statement: string) => Effect.promise(() => executeSql(testDb, statement, [ORG]))
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const incomplete = Effect.gen(function* () {
				const report = yield* service.read(tenant)
				assert.strictEqual(
					Option.getOrUndefined(
						Arr.findFirst(report.steps, (step) => step.id === "create_alert_rule"),
					)?.completed,
					false,
				)
				const error = yield* Effect.flip(service.claim(tenant))
				assert.strictEqual(error._tag, "@maple/http/errors/OnboardingRewardNotClaimableError")
				assert.strictEqual(world.redeems.length, 0)
				assert.strictEqual(yield* reservedAtInDb(testDb), null)
			})
			yield* sql(`INSERT INTO alert_rules
				(id, org_id, name, enabled, severity, signal_type, comparator, threshold, window_minutes,
				destination_ids_json, thresholds_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by)
				VALUES (gen_random_uuid(), $1, 'rule', true, 'warning', 'error_rate', 'gt', 5, 5,
				'[]', '[{"severity":"warning","value":5,"upper":null,"recoveryValue":null,"destinationIds":[]}]',
				'avg', 'skip', now(), now(), 'user_test', 'user_test')`)
			yield* incomplete
			yield* sql(`INSERT INTO alert_destinations
				(id, org_id, name, type, enabled, config_json, secret_ciphertext, secret_iv, secret_tag,
				created_at, updated_at, created_by, updated_by)
				VALUES (gen_random_uuid(), $1 || '_other', 'disabled', 'webhook', false,
				'{"summary":"Webhook","channelLabel":null}', '', '', '', now(), now(), 'user_test', 'user_test')`)
			yield* incomplete
			yield* sql("UPDATE alert_destinations SET org_id = $1 WHERE org_id = $1 || '_other'")
			assert.strictEqual((yield* service.read(tenant)).status, "claimable")
			yield* sql("UPDATE alert_rules SET signal_type = 'uptime' WHERE org_id = $1")
			yield* incomplete
			yield* sql("UPDATE alert_rules SET signal_type = 'error_rate' WHERE org_id = $1")
			yield* sql("UPDATE alert_destinations SET config_json = '{}' WHERE org_id = $1")
			yield* incomplete
		}).pipe(Effect.provide(makeLayer(world, testDb, true)))
	})

	it.effect("reports every step done for a fully set-up org inside the window", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const report = yield* service.read(tenant)
			assert.strictEqual(report.status, "claimable")
			assert.strictEqual(report.completedCount, 5)
			assert.strictEqual(report.deadlineAtMs, ONBOARDING_REWARD_WINDOW_MS)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("reads the org's creation time from the provider once and persists it", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			yield* service.read(tenant)
			yield* service.read(tenant)
			assert.strictEqual(world.orgLookups, 1)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("adds the optional Slack step only where channels exist, done once the org has one", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			assert.isFalse(
				Arr.some((yield* service.read(tenant)).steps, (s) => s.id === "join_slack_channel"),
			)
			world.supportChannel = "not_created"
			const offered = (yield* service.read(tenant)).steps.at(-1)
			assert.deepStrictEqual(offered, { id: "join_slack_channel", completed: false, optional: true })
			world.supportChannel = "active"
			assert.isTrue((yield* service.read(tenant)).steps.at(-1)?.completed)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("expires an org outside the window without asking any collaborator", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			yield* TestClock.adjust(`${ONBOARDING_REWARD_WINDOW_MS + 60 * 60 * 1000} millis`)
			world.rulesFail = true // would defect if reached
			const report = yield* service.read(tenant)
			assert.strictEqual(report.status, "expired")
			assert.strictEqual(report.completedCount, 0)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("leaves a step undone when its read fails rather than guessing it done", () => {
		const world = freshWorld()
		world.rulesFail = true
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const report = yield* service.read(tenant)
			assert.strictEqual(report.status, "in_progress")
			assert.strictEqual(
				Option.getOrUndefined(Arr.findFirst(report.steps, (step) => step.id === "create_alert_rule"))
					?.completed,
				false,
			)
			assert.strictEqual(report.completedCount, 4)
			assert.strictEqual(
				(yield* Effect.flip(service.claim(tenant)))._tag,
				"@maple/http/errors/OnboardingRewardNotClaimableError",
			)
			assert.strictEqual(world.redeems.length, 0)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("marks the optional code review step done once a repository is reviewed", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		const reviewStep = <Step extends { readonly id: string }>(report: {
			readonly steps: ReadonlyArray<Step>
		}) => Option.getOrUndefined(Arr.findFirst(report.steps, (step) => step.id === "review_pull_requests"))
		return Effect.gen(function* () {
			yield* connectGithub(testDb)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO vcs_repositories (id, org_id, provider, installation_id, external_repo_id, owner, name, full_name, html_url, created_at, updated_at)
					 VALUES ('0b2c1c3e-1d2a-4f3b-9c8d-0000000000c3', $1, 'github', '0b2c1c3e-1d2a-4f3b-9c8d-0000000000a1', '9', 'acme', 'api', 'acme/api', 'https://github.com/acme/api', now(), now())`,
					[ORG],
				),
			)
			const service = yield* OnboardingChecklistService
			assert.strictEqual(reviewStep(yield* service.read(tenant))?.completed, false)
			yield* Effect.promise(() =>
				executeSql(testDb, `UPDATE vcs_repositories SET pr_review_enabled = true WHERE org_id = $1`, [
					ORG,
				]),
			)
			const report = yield* service.read(tenant)
			assert.deepStrictEqual(reviewStep(report), {
				id: "review_pull_requests",
				completed: true,
				optional: true,
			})
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("does not count a suspended GitHub installation as connected", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* connectGithub(testDb, "suspended")
			const service = yield* OnboardingChecklistService
			const report = yield* service.read(tenant)
			assert.strictEqual(
				Option.getOrUndefined(Arr.findFirst(report.steps, (step) => step.id === "connect_github"))
					?.completed,
				false,
			)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("treats an org the provider cannot date as expired", () => {
		const world = freshWorld()
		world.orgLookupFails = true
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			const report = yield* service.read(tenant)
			assert.strictEqual(report.status, "expired")
			assert.strictEqual(report.deadlineAtMs, null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("counts the MCP step only once a key has actually been used", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			const keys = yield* ApiKeysService
			const mcpStep = (report: { steps: ReadonlyArray<{ id: string; completed: boolean }> }) =>
				Option.getOrUndefined(Arr.findFirst(report.steps, (step) => step.id === "connect_mcp_agent"))
					?.completed

			assert.strictEqual(mcpStep(yield* service.read(tenant)), false)
			const created = yield* keys.create(ORG, USER, { name: "cursor", kind: "mcp" })
			assert.strictEqual(mcpStep(yield* service.read(tenant)), false)
			yield* keys.touchLastUsed(created.id)
			assert.strictEqual(mcpStep(yield* service.read(tenant)), true)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})
})

describe("first-data stamping on an org without onboarding state", () => {
	const PAST_WINDOW_MS = ONBOARDING_REWARD_WINDOW_MS + 60 * 60 * 1000
	const stampFirstData = Effect.gen(function* () {
		const onboarding = yield* OnboardingService
		const organizations = yield* OrganizationService
		return yield* onboarding.recordFirstDataReceived(
			ORG,
			readOrgCreatedAt(organizations, ORG),
			{ signals: ["traces"], firstSeenMs: null, windowStartMs: 0 },
			null,
		)
	})

	it.effect("dates the new row by the org's real creation time, so the window stays closed", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* TestClock.adjust(`${PAST_WINDOW_MS} millis`)
			assert.isTrue(yield* stampFirstData)
			const row = yield* (yield* OnboardingService).findState(ORG)
			assert.strictEqual(Option.getOrNull(row)?.createdAt, 0)
			assert.strictEqual(Option.getOrNull(row)?.firstDataReceivedAt, PAST_WINDOW_MS)
			const report = yield* (yield* OnboardingChecklistService).read(tenant)
			assert.strictEqual(report.status, "expired")
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("creates no row when the provider cannot date the org", () => {
		const world = freshWorld()
		world.orgLookupFails = true
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			assert.isFalse(yield* stampFirstData)
			assert.isTrue(Option.isNone(yield* (yield* OnboardingService).findState(ORG)))
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})
})

describe("OnboardingChecklistService.claim", () => {
	it.effect("redeems the reward once and stamps the row", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const first = yield* service.claim(tenant)
			assert.strictEqual(first.report.status, "claimed")
			assert.strictEqual(first.newlyClaimed, true)
			assert.deepStrictEqual(world.redeems, [
				{ customerId: ORG, planId: "startup", rewardId: "onboarding_checklist" },
			])
			assert.notStrictEqual(yield* claimedAtInDb(testDb), null)

			const again = yield* service.claim(tenant)
			assert.strictEqual(again.report.status, "claimed")
			assert.strictEqual(again.newlyClaimed, false)
			assert.strictEqual(world.redeems.length, 1)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("refuses while steps remain, naming the reason", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/OnboardingRewardNotClaimableError")
			assert.strictEqual(
				error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? error.reason : null,
				"incomplete",
			)
			assert.strictEqual(world.redeems.length, 0)
			assert.strictEqual(yield* claimedAtInDb(testDb), null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("rolls the reservation back when Autumn refuses outright, so the org can retry", () => {
		const world = freshWorld()
		world.redeemStatus = 400
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/BillingUpstreamError")
			assert.strictEqual(world.redeems.length, 1)
			assert.strictEqual(yield* claimedAtInDb(testDb), null)
			assert.strictEqual(yield* reservedAtInDb(testDb), null)

			world.redeemStatus = 200
			const result = yield* service.claim(tenant)
			assert.strictEqual(result.report.status, "claimed")
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("holds the lease, not the claim, when Autumn fails ambiguously", () => {
		const world = freshWorld()
		world.redeemStatus = 500
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/BillingUpstreamError")
			assert.strictEqual(world.redeems.length, 1)
			// Never reported as claimed — nothing confirmed the credit — but the lease stays so an
			// immediate retry cannot redeem a second time while the first may have applied.
			assert.strictEqual(yield* claimedAtInDb(testDb), null)
			assert.notStrictEqual(yield* reservedAtInDb(testDb), null)
			assert.strictEqual((yield* service.read(tenant)).status, "claimable")
			const retry = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(
				retry._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? retry.reason : null,
				"in_progress",
			)
			assert.strictEqual(world.redeems.length, 1)

			// Once the lease has expired the attempt counts as dead and may be taken over.
			yield* TestClock.adjust(`${CLAIM_LEASE_MS + 1} millis`)
			world.redeemStatus = 200
			const result = yield* service.claim(tenant)
			assert.strictEqual(result.report.status, "claimed")
			assert.strictEqual(yield* reservedAtInDb(testDb), null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("gives the lease back when the customer lookup fails, since nothing was applied", () => {
		const world = freshWorld()
		world.customerStatus = 503
		// The card step's read (1) succeeds; the claim's own lookup (2) is the one that fails.
		world.customerFailingRead = 2
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/BillingUpstreamError")
			assert.strictEqual(world.redeems.length, 0)
			assert.strictEqual(yield* claimedAtInDb(testDb), null)
			assert.strictEqual(yield* reservedAtInDb(testDb), null)

			world.customerStatus = 200
			const result = yield* service.claim(tenant)
			assert.strictEqual(result.report.status, "claimed")
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("leaves the card step undone while Autumn is unreachable, so nothing is reserved", () => {
		const world = freshWorld()
		world.customerStatus = 503
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(
				error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? error.reason : null,
				"incomplete",
			)
			assert.strictEqual(world.redeems.length, 0)
			assert.strictEqual(yield* reservedAtInDb(testDb), null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("refuses an org whose plan lapsed: no card on file, so the card step is undone", () => {
		const world = freshWorld()
		world.subscriptions = [{ planId: "startup", status: "expired" }]
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(
				error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? error.reason : null,
				"incomplete",
			)
			assert.strictEqual(world.redeems.length, 0)
			assert.strictEqual(yield* reservedAtInDb(testDb), null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("keeps the card step undone on the no-card trial, so the reward waits for a card", () => {
		const world = freshWorld()
		world.subscriptions = [{ planId: "trial", status: "active" }]
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const report = yield* service.read(tenant)
			assert.isFalse(Arr.some(report.steps, (step) => step.id === "add_card" && step.completed))
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(
				error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? error.reason : null,
				"incomplete",
			)
			assert.strictEqual(world.redeems.length, 0)
			assert.strictEqual(yield* reservedAtInDb(testDb), null)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("lets exactly one of two concurrent claims reach Autumn; the other is told to retry", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			const outcomes = yield* Effect.all(
				[Effect.result(service.claim(tenant)), Effect.result(service.claim(tenant))],
				{ concurrency: 2 },
			)
			const won = Arr.filter(outcomes, (outcome) => outcome._tag === "Success")
			const lost = Arr.filter(outcomes, (outcome) => outcome._tag === "Failure")
			assert.strictEqual(won.length, 1)
			assert.strictEqual(lost.length, 1)
			const loser = lost[0]
			assert(loser !== undefined && loser._tag === "Failure")
			assert.strictEqual(loser.failure._tag, "@maple/http/errors/OnboardingRewardNotClaimableError")
			assert.strictEqual(
				loser.failure._tag === "@maple/http/errors/OnboardingRewardNotClaimableError"
					? loser.failure.reason
					: null,
				"in_progress",
			)
			assert.strictEqual(world.redeems.length, 1)
			assert.strictEqual((yield* service.read(tenant)).status, "claimed")
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("refuses once the window has closed even with every step done", () => {
		const world = freshWorld()
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* useMcpKey
			yield* connectGithub(testDb)
			const service = yield* OnboardingChecklistService
			yield* TestClock.adjust(`${ONBOARDING_REWARD_WINDOW_MS + 1} millis`)
			const error = yield* Effect.flip(service.claim(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/OnboardingRewardNotClaimableError")
			assert.strictEqual(
				error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError" ? error.reason : null,
				"expired",
			)
			assert.strictEqual(world.redeems.length, 0)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})
})
