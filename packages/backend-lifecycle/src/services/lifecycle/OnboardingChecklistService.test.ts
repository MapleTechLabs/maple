import * as Policy from "@maple/domain/policy"
import { RoleName } from "@maple/domain/http"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Option, Redacted, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { ONBOARDING_REWARD_WINDOW_MS } from "@maple/domain/onboarding-checklist"
import { CLAIM_LEASE_MS } from "@maple/backend-lifecycle/OnboardingChecklistService"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertSetupReads } from "@maple/backend-alerting/AlertSetupReads"
import { AutumnClient, type AutumnResult } from "@maple/backend-core/billing/autumn-http"
import { VcsRepository } from "@maple/backend-vcs/VcsRepository"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { OnboardingChecklistService } from "@maple/backend-lifecycle/OnboardingChecklistService"
import { OnboardingService } from "@maple/backend-core/org/OnboardingService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { readOrgCreatedAt } from "@maple/backend-core/org/org-created-at"
import { SignalPresenceService } from "@maple/backend-core/org/SignalPresenceService"
import { SupportSlackBotToken } from "@maple/infra/secrets"
import { SupportChannelReads } from "@maple/backend-lifecycle/SupportChannelReads"
import { ProductEventsService } from "@maple/backend-core/product-events/ProductEventsService"

const asRole = Schema.decodeSync(RoleName)

const freshDb = useFreshTestDb()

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
	smartAlertsDestinationCount: number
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
	supportConfigured: boolean
	redeems: Array<{ customerId: string; planId: string; rewardId: string }>
}

const freshWorld = (): World => ({
	supportConfigured: false,
	// The test clock starts at 0, so "created now" is 0 and the window closes a day later.
	orgCreatedAtMs: 0,
	orgLookupFails: false,
	telemetryPresent: true,
	ruleCount: 1,
	destinationCount: 1,
	smartAlertsDestinationCount: 0,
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
		SupportChannelReads.layer.pipe(
			Layer.provide(
				Layer.succeed(
					SupportSlackBotToken,
					world.supportConfigured ? Option.some(Redacted.make("test")) : Option.none(),
				),
			),
		),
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
			listCustomers: die,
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
	const envLive = EnvTestLive.pipe(Layer.provide(config()))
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
							smartAlertsDestinationCount: () =>
								Effect.sync(() => world.smartAlertsDestinationCount),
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
	it.effect("counts only this org's visible rules and validated destinations before a claim", () =>
		Effect.gen(function* () {
			{
				const world = freshWorld()
				const testDb = freshDb()
				const sql = (statement: string) => Effect.promise(() => executeSql(testDb, statement, [ORG]))
				yield* Effect.gen(function* () {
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
			}
			{
				// Maple AI Alerts routing completes the alert step with completedViaSmartAlerts=true
				// even when no manual alert rules exist, while manual-rule completion keeps it unset.
				const world = freshWorld()
				world.ruleCount = 0
				world.destinationCount = 0
				world.smartAlertsDestinationCount = 1
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* OnboardingChecklistService
					const aiStep = Option.getOrUndefined(
						Arr.findFirst(
							(yield* service.read(tenant)).steps,
							(step) => step.id === "create_alert_rule",
						),
					)
					assert.deepStrictEqual(aiStep, {
						id: "create_alert_rule",
						completed: true,
						optional: false,
						completedViaSmartAlerts: true,
					})
					world.ruleCount = 1
					world.destinationCount = 1
					world.smartAlertsDestinationCount = 0
					const manualStep = Option.getOrUndefined(
						Arr.findFirst(
							(yield* service.read(tenant)).steps,
							(step) => step.id === "create_alert_rule",
						),
					)
					assert.deepStrictEqual(manualStep, {
						id: "create_alert_rule",
						completed: true,
						optional: false,
					})
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// reports every step done for a fully set-up org inside the window
				const world = freshWorld()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					yield* useMcpKey
					yield* connectGithub(testDb)
					const service = yield* OnboardingChecklistService
					const report = yield* service.read(tenant)
					assert.strictEqual(report.status, "claimable")
					assert.strictEqual(report.completedCount, 5)
					assert.strictEqual(report.deadlineAtMs, ONBOARDING_REWARD_WINDOW_MS)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// reads the org's creation time from the provider once and persists it
				const world = freshWorld()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* OnboardingChecklistService
					yield* service.read(tenant)
					yield* service.read(tenant)
					assert.strictEqual(world.orgLookups, 1)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// A deploy without a configured bot omits the Slack step.
				const world = freshWorld()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* OnboardingChecklistService
					assert.isFalse(
						Arr.some((yield* service.read(tenant)).steps, (s) => s.id === "join_slack_channel"),
					)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
		}),
	)

	it.effect("only completes the Slack step for this org's finalized channel", () => {
		const world = freshWorld()
		world.supportConfigured = true
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			const offered = { id: "join_slack_channel" as const, completed: false, optional: true }
			assert.deepStrictEqual((yield* service.read(tenant)).steps.at(-1), offered)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO org_support_channels (org_id, slack_channel_id, slack_channel_name, created_by_user_id, created_at, updated_at)
				 VALUES ('org_other', 'C2', 'maple-other', 'user_other', now(), now()),
				        ($1, null, null, $2, now(), now())`,
					[ORG, USER],
				),
			)
			assert.deepStrictEqual((yield* service.read(tenant)).steps.at(-1), offered)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE org_support_channels SET slack_channel_id = 'C1', slack_channel_name = 'maple-acme' WHERE org_id = $1`,
					[ORG],
				),
			)
			assert.deepStrictEqual((yield* service.read(tenant)).steps.at(-1), {
				...offered,
				completed: true,
			})
			yield* useMcpKey
			yield* connectGithub(testDb)
			assert.isTrue((yield* service.claim(tenant)).newlyClaimed)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("expires an org outside the window without asking any collaborator", () => {
		const world = freshWorld()
		const testDb = freshDb()
		return Effect.gen(function* () {
			const service = yield* OnboardingChecklistService
			yield* TestClock.adjust(`${ONBOARDING_REWARD_WINDOW_MS + 60 * 60 * 1000} millis`)
			world.rulesFail = true // would defect if reached
			const report = yield* service.read(tenant)
			assert.strictEqual(report.status, "expired")
			assert.strictEqual(report.completedCount, 0)
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})

	it.effect("marks the optional code review step done once a repository is reviewed", () =>
		Effect.gen(function* () {
			{
				const world = freshWorld()
				const testDb = freshDb()
				const reviewStep = <Step extends { readonly id: string }>(report: {
					readonly steps: ReadonlyArray<Step>
				}) =>
					Option.getOrUndefined(
						Arr.findFirst(report.steps, (step) => step.id === "review_pull_requests"),
					)
				yield* Effect.gen(function* () {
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
						executeSql(
							testDb,
							`UPDATE vcs_repositories SET pr_review_enabled = true WHERE org_id = $1`,
							[ORG],
						),
					)
					const report = yield* service.read(tenant)
					assert.deepStrictEqual(reviewStep(report), {
						id: "review_pull_requests",
						completed: true,
						optional: true,
					})
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// treats an org the provider cannot date as expired
				const world = freshWorld()
				world.orgLookupFails = true
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* OnboardingChecklistService
					const report = yield* service.read(tenant)
					assert.strictEqual(report.status, "expired")
					assert.strictEqual(report.deadlineAtMs, null)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// counts the MCP step only once a key has actually been used
				const world = freshWorld()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* OnboardingChecklistService
					const keys = yield* ApiKeysService
					const mcpStep = (report: { steps: ReadonlyArray<{ id: string; completed: boolean }> }) =>
						Option.getOrUndefined(
							Arr.findFirst(report.steps, (step) => step.id === "connect_mcp_agent"),
						)?.completed

					assert.strictEqual(mcpStep(yield* service.read(tenant)), false)
					const created = yield* keys.create(ORG, USER, { name: "cursor", kind: "mcp" })
					assert.strictEqual(mcpStep(yield* service.read(tenant)), false)
					yield* keys.touchLastUsed(created.id)
					assert.strictEqual(mcpStep(yield* service.read(tenant)), true)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
		}),
	)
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
		const testDb = freshDb()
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
		const testDb = freshDb()
		return Effect.gen(function* () {
			assert.isFalse(yield* stampFirstData)
			assert.isTrue(Option.isNone(yield* (yield* OnboardingService).findState(ORG)))
		}).pipe(Effect.provide(makeLayer(world, testDb)))
	})
})

describe("OnboardingChecklistService.claim", () => {
	it.effect("rolls the reservation back when Autumn refuses outright, so the org can retry", () => {
		const world = freshWorld()
		world.supportConfigured = true
		world.redeemStatus = 400
		const testDb = freshDb()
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
		const testDb = freshDb()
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

	it.effect("refuses an org whose plan lapsed: no card on file, so the card step is undone", () =>
		Effect.gen(function* () {
			{
				const world = freshWorld()
				world.subscriptions = [{ planId: "startup", status: "expired" }]
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					yield* useMcpKey
					yield* connectGithub(testDb)
					const service = yield* OnboardingChecklistService
					const error = yield* Effect.flip(service.claim(tenant))
					assert.strictEqual(
						error._tag === "@maple/http/errors/OnboardingRewardNotClaimableError"
							? error.reason
							: null,
						"incomplete",
					)
					assert.strictEqual(world.redeems.length, 0)
					assert.strictEqual(yield* reservedAtInDb(testDb), null)
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
			{
				// lets exactly one of two concurrent claims reach Autumn; the other is told to retry
				const world = freshWorld()
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
					assert.strictEqual(
						loser.failure._tag,
						"@maple/http/errors/OnboardingRewardNotClaimableError",
					)
					assert.strictEqual(
						loser.failure._tag === "@maple/http/errors/OnboardingRewardNotClaimableError"
							? loser.failure.reason
							: null,
						"in_progress",
					)
					assert.strictEqual(world.redeems.length, 1)
					assert.strictEqual((yield* service.read(tenant)).status, "claimed")
				}).pipe(Effect.provide(makeLayer(world, testDb)))
			}
		}),
	)
})
