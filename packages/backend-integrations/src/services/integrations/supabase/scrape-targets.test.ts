import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import {
	CreateScrapeTargetRequest,
	OrgId,
	ScrapeTargetId,
	UserId,
	UpdateScrapeTargetRequest,
} from "@maple/domain/http"

import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { SupabaseOAuthService } from "@maple/backend-integrations/oauth/SupabaseOAuthService"
import { ScrapeTargetsService } from "../ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "../ScrapeTargetRuntimeService"
import { SupabaseConnectionService } from "../SupabaseConnectionService"
import {
	FAKE_CLIENT_ID,
	FAKE_CLIENT_SECRET,
	fakeProject,
	makeFakeSupabase,
} from "./__fixtures__/fake-supabase-api"
import { IntegrationCostLifecycle } from "../integration-lifecycle-hooks"

const freshDb = useFreshTestDb()

const config = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
	SUPABASE_OAUTH_CLIENT_ID: FAKE_CLIENT_ID,
	SUPABASE_OAUTH_CLIENT_SECRET: FAKE_CLIENT_SECRET,
}

type Fake = ReturnType<typeof makeFakeSupabase>

const makeLayer = (testDb: TestDb, fake: Fake) =>
	Layer.mergeAll(
		SupabaseConnectionService.layer,
		SupabaseOAuthService.layer,
		ScrapeTargetsService.layer,
		ScrapeTargetRuntimeService.layer,
	).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
		Layer.merge(fake.layer),
	)

const ORG = Schema.decodeSync(OrgId)("org_a")

const asTargetId = Schema.decodeUnknownSync(ScrapeTargetId)

const REF_A = "abcdefghijklmnopqrst"
const REF_B = "bcdefghijklmnopqrstu"

/** The OAuth callback: exchange and bind, without discovery. */
const finalize = (fake: Fake) =>
	Effect.gen(function* () {
		const oauth = yield* SupabaseOAuthService
		const { redirectUrl, state } = yield* oauth.startConnect(ORG, Schema.decodeSync(UserId)("user_a"), {
			callbackUrl: "https://api.example.com/api/integrations/supabase/callback",
		})
		fake.state.codeChallenge = new URL(redirectUrl).searchParams.get("code_challenge")
		const granted = yield* oauth.completeConnect("code", state, {
			orgId: ORG,
			userId: Schema.decodeSync(UserId)("user_a"),
		})
		return yield* (yield* SupabaseConnectionService).finalizeConnect(
			granted.orgId,
			granted.connectedByUserId,
			granted.organization,
		)
	})

/** The callback, then the dashboard's sync, which runs the first discovery. */
const connect = (fake: Fake) =>
	Effect.gen(function* () {
		yield* finalize(fake)
		return yield* (yield* SupabaseConnectionService).sync(ORG)
	})

interface TargetRow {
	readonly id: string
	readonly enabled: boolean
	readonly managed_by: string | null
	readonly target_type: string
	readonly auth_type: string
	readonly url: string
	readonly service_name: string | null
	readonly scrape_interval_seconds: number
	readonly labels_json: Record<string, string> | null
	readonly source_matches: boolean
	readonly updated_at: Date
}

/** The managed target a project points at, or null when it has none. */
const targetOf = (testDb: TestDb, ref: string) =>
	Effect.promise(() =>
		queryFirstRow<TargetRow>(
			testDb,
			`SELECT t.id, t.enabled, t.managed_by, t.target_type, t.auth_type, t.url, t.service_name,
				t.scrape_interval_seconds, t.labels_json, t.source_id = c.source_id AS source_matches, t.updated_at
			FROM supabase_projects p
			JOIN supabase_connections c ON c.id = p.connection_id
			JOIN scrape_targets t ON t.id = p.scrape_target_id
			WHERE p.project_ref = $1`,
			[ref],
		),
	).pipe(Effect.map((row) => row ?? null))

const targetCount = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			"SELECT count(*)::int AS count FROM scrape_targets WHERE target_type = 'supabase'",
		),
	).pipe(Effect.map((row) => row?.count ?? 0))

describe("Supabase managed scrape targets", () => {
	it.effect("reconnecting to a different organization deletes the old organization's targets", () => {
		const testDb = freshDb()
		const fake = makeFakeSupabase({ projects: [fakeProject(REF_A), fakeProject(REF_B)] })
		return Effect.gen(function* () {
			yield* connect(fake)
			assert.strictEqual(yield* targetCount(testDb), 2)
			const other = { id: "otherorgidotherorgid", slug: "otherorg", name: "Other" }
			fake.state.organizations = [other]
			yield* finalize(fake)
			assert.strictEqual(yield* targetCount(testDb), 0)
			assert.isNull(yield* targetOf(testDb, REF_A))
		}).pipe(Effect.provide(makeLayer(testDb, fake)))
	})

	it.effect(
		"the scraper's target list carries the grant's Bearer token, and a revoked grant fails as revoked",
		() => {
			const testDb = freshDb()
			const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
			return Effect.gen(function* () {
				const scrapeTargetRuntime = yield* ScrapeTargetRuntimeService
				yield* connect(fake)
				const [row] = Arr.filter(
					yield* scrapeTargetRuntime.listAllEnabled(),
					(target) => target.targetType === "supabase",
				)
				assert.isDefined(row)
				if (row === undefined) return
				assert.deepStrictEqual(yield* scrapeTargetRuntime.authHeaders(row), {
					Authorization: "Bearer sbp_oauth_access_1",
				})

				// The grant dies upstream; discovery's refresh fails and stamps it revoked.
				fake.state.validAccessTokens.clear()
				fake.state.refreshRevoked = true
				yield* TestClock.adjust("1 hour")
				yield* (yield* SupabaseConnectionService).discoverOrg(ORG)
				const error = yield* scrapeTargetRuntime.authHeaders(row).pipe(Effect.flip)
				assert.strictEqual(error._tag, "@maple/http/errors/IntegrationsRevokedError")
			}).pipe(Effect.provide(makeLayer(testDb, fake)))
		},
	)

	it.effect(
		"the generic scrape-target API refuses Supabase targets and the supabase_oauth auth type",
		() => {
			const testDb = freshDb()
			const fake = makeFakeSupabase({ projects: [fakeProject(REF_A)] })
			return Effect.gen(function* () {
				const scrapeTargets = yield* ScrapeTargetsService
				const asSupabase = yield* scrapeTargets
					.create(ORG, new CreateScrapeTargetRequest({ name: "sb", targetType: "supabase" }))
					.pipe(Effect.flip)
				assert.strictEqual(asSupabase._tag, "@maple/http/errors/ScrapeTargetValidationError")
				const withOAuth = yield* scrapeTargets
					.create(
						ORG,
						new CreateScrapeTargetRequest({
							name: "sb",
							url: "https://metrics.example.com/metrics",
							authType: "supabase_oauth",
						}),
					)
					.pipe(Effect.flip)
				assert.strictEqual(withOAuth._tag, "@maple/http/errors/ScrapeTargetValidationError")

				yield* connect(fake)
				const managed = yield* targetOf(testDb, REF_A)
				const targetId = asTargetId(managed?.id ?? "")
				const edit = yield* scrapeTargets
					.update(ORG, targetId, new UpdateScrapeTargetRequest({ enabled: false }))
					.pipe(Effect.flip)
				assert.strictEqual(edit._tag, "@maple/http/errors/ScrapeTargetValidationError")
				const removal = yield* scrapeTargets.delete(ORG, targetId).pipe(Effect.flip)
				assert.strictEqual(removal._tag, "@maple/http/errors/ScrapeTargetValidationError")
				assert.isTrue((yield* targetOf(testDb, REF_A))?.enabled ?? false)
			}).pipe(Effect.provide(makeLayer(testDb, fake)))
		},
	)
})
