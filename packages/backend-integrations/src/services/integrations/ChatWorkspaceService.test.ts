import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend-testing/nth"
import { vi } from "vitest"
import {
	ConfigProvider,
	Duration,
	Effect,
	Fiber,
	Layer,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { ChatConnectorId, ChatWorkspaceId, OrgId, UserId } from "@maple/domain/http"
import {
	chatConnectorConfigNames,
	ChatConnectorNotConfigured,
	ChatOutboundError,
	ChatRevokeFailed,
	ChatSettingsRejected,
	socketIngress,
	WORKSPACE_CREDENTIALS,
	type ChatConnector,
	type ChatInstallRevocation,
	type ChatOutboundTransport,
	type ChatWorkspaceSettings,
} from "@maple/chat-platform"

import { Env } from "@maple/backend-platform/Env"
import { OAuthStateRepository } from "@maple/backend-core/auth/OAuthStateRepository"
import {
	cleanupTestDbs,
	createTestDb,
	useFreshTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { ChatWorkspaceRows } from "./chat-workspace-rows"
import type { RegisteredChatConnector } from "./chat-outbound"
import { ChatConnectorRegistry, ChatWorkspaceService } from "./ChatWorkspaceService"

/**
 * The host half of the chat-platform contract, driven by a fake connector: no
 * chat platform is named here, nothing reaches the network, and every branch of
 * the install flow is reachable. A connector added tomorrow changes none of it.
 */

const ORG = Schema.decodeSync(OrgId)("org_chat_1")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_chat_2")
const USER = Schema.decodeSync(UserId)("user_chat_1")
const OTHER_USER = Schema.decodeSync(UserId)("user_chat_2")
// The signed-in Maple user and org finishing a flow: the ones that started it.
const ME = { orgId: ORG, userId: USER }
const TEST_CONNECTOR = Schema.decodeSync(ChatConnectorId)("testchat")
const IDENTITY_CONNECTOR = Schema.decodeSync(ChatConnectorId)("testchatid")

const CALLBACK = "https://api.localhost/oauth/chat/testchat/callback"
const IDENTITY_CALLBACK = "https://api.localhost/oauth/chat/testchatid/identity/callback"

/**
 * The fake connector declares a config name the HOST already resolves: the
 * runtime catalog is built from the shipped registry, so a name invented here
 * would never reach `Env` and every install would read as unconfigured.
 */
const CONFIG_NAME = chatConnectorConfigNames[0] ?? "CHAT_CONNECTOR_CONFIG_MISSING"

/** Mirrors `OAUTH_STATE_TTL_MS` in `services/auth/oauth/oauth-state.ts`. */
const STATE_TTL_MS = 10 * 60_000

/** No frame ever reaches the fake connector's socket half — see its `ingress` below. */
const unreachableStep = (): never => {
	throw new Error("the install flow drove the ingress state machine")
}

/**
 * A connector with no platform behind it: `complete` reads the workspace out of
 * the callback the test wrote, which is exactly what a real connector does with
 * whatever its platform binds to the callback credential.
 */
const testConnector: ChatConnector = {
	id: TEST_CONNECTOR,
	manifest: {
		id: TEST_CONNECTOR,
		name: "Test Chat",
		description: "A connector that exists only in this test.",
		icon: { viewBox: "0 0 24 24", paths: [{ d: "M0 0h24v24H0z" }] },
		accent: "#000000",
		settingsFields: [{ key: "approver", label: "Approver", help: "Who may approve.", kind: "text" }],
	},
	install: {
		requiredConfig: [{ name: CONFIG_NAME, secret: true }],
		authorizeUrl: ({ config, state, redirectUri }) =>
			config.has(CONFIG_NAME)
				? Effect.succeed(`https://chat.test/authorize?state=${state}&redirect_uri=${redirectUri}`)
				: Effect.fail(
						new ChatConnectorNotConfigured({
							connector: TEST_CONNECTOR,
							message: `${CONFIG_NAME} is not set`,
						}),
					),
		complete: ({ params }) =>
			Effect.succeed({
				externalWorkspaceId: params.get("workspace") ?? "workspace-default",
				name: params.get("name") ?? "Test workspace",
				// A connector whose platform mints a per-workspace secret returns it here as one
				// opaque string; one that does not returns nothing, and both must work.
				...(params.has("credentials") ? { credentials: params.get("credentials") ?? "" } : undefined),
			}),
		decodeSettings: (input: ChatWorkspaceSettings) =>
			input.approver === undefined || /^[a-z]+$/.test(input.approver)
				? Effect.succeed(input)
				: Effect.fail(
						new ChatSettingsRejected({
							connector: TEST_CONNECTOR,
							message: "approver must be lowercase letters",
						}),
					),
	},
	// The install half neither receives events nor carries a turn, so both of the
	// other halves die rather than pretending: a test that reaches one of them is
	// testing the wrong thing.
	outbound: {
		connectorId: TEST_CONNECTOR,
		limits: { maxMessageChars: 1000, minEditInterval: Duration.millis(500) },
		requiredConfig: [],
		transport: Effect.die("the install flow reached the outbound transport"),
	},
	ingress: socketIngress({
		requiredConfig: [],
		stateSchema: Schema.String,
		initialState: "",
		connectUrl: () => "wss://chat.test/gateway",
		onOpen: unreachableStep,
		onFrame: unreachableStep,
		onClose: unreachableStep,
		heartbeat: unreachableStep,
	}),
}

/**
 * The same fake connector plus the identity half, for a platform that CAN say who clicked.
 *
 * `complete` reads the account out of the callback the test wrote, standing in for the id a real
 * connector reads back from the platform with the grant. The tests below write a second, rival
 * user id into the same callback — the point being that nothing there reaches the stored row.
 */
const identityConnector: ChatConnector = {
	...testConnector,
	id: IDENTITY_CONNECTOR,
	manifest: { ...testConnector.manifest, id: IDENTITY_CONNECTOR },
	identity: {
		authorizeUrl: ({ state, redirectUri }) =>
			Effect.succeed(`https://chat.test/identity?state=${state}&redirect_uri=${redirectUri}`),
		complete: ({ params }) =>
			Effect.succeed({
				externalUserId: params.get("account") ?? "account-default",
				displayName: params.get("display") ?? undefined,
			}),
	},
}

/** A workspace whose platform no longer honours the bot's grant. */
const REVOKED_WORKSPACE = "workspace-revoked"

/** A workspace the bot was removed from. */
const KICKED_WORKSPACE = "workspace-kicked"

/**
 * The fake connector with an outbound half that can answer where alerts may go: it lists one
 * channel per workspace, named after the platform's own workspace id so a test can see which one
 * it was asked about, and refuses the grant for {@link REVOKED_WORKSPACE}.
 */
const unreachable = () => Effect.die("the destination listing reached another transport method")
const listingTransport: ChatOutboundTransport = {
	post: unreachable,
	edit: unreachable,
	whisper: unreachable,
	typing: unreachable,
	openThread: unreachable,
	directMessage: unreachable,
	conversation: unreachable,
	history: unreachable,
	destinations: (workspaceId) =>
		workspaceId === KICKED_WORKSPACE
			? Effect.fail(
					new ChatOutboundError({
						message: "Test Chat answered 404",
						connectorId: TEST_CONNECTOR,
						operation: "destinations",
						reason: "not_found",
					}),
				)
			: workspaceId === REVOKED_WORKSPACE
				? Effect.fail(
						new ChatOutboundError({
							message: "Test Chat refused the call: missing_scope",
							connectorId: TEST_CONNECTOR,
							operation: "destinations",
							reason: "auth",
						}),
					)
				: Effect.succeed([{ id: `${workspaceId}-alerts`, name: "alerts", private: false }]),
}
const listingConnector: ChatConnector = {
	...testConnector,
	outbound: { ...testConnector.outbound, transport: Effect.succeed(listingTransport) },
}

/**
 * The fake connector with a platform that can end a grant: it records what it was asked to revoke,
 * and answers as `respond` says.
 */
const revokingConnector = (
	calls: Array<ChatInstallRevocation>,
	respond: (input: ChatInstallRevocation) => Effect.Effect<void, ChatRevokeFailed> = () => Effect.void,
): ChatConnector => ({
	...testConnector,
	install: {
		...testConnector.install,
		revoke: (input) => {
			calls.push(input)
			return respond(input)
		},
	},
})

const platformDown = () =>
	Effect.fail(new ChatRevokeFailed({ connector: TEST_CONNECTOR, message: "Test Chat answered 503" }))

const workspaceRows = (testDb: TestDb, orgId: string) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			"select count(*)::int as count from chat_workspaces where org_id = $1",
			[orgId],
		),
	).pipe(Effect.map((row) => row?.count ?? 0))

const makeConfig = (withConnectorConfig: boolean, environment: string | undefined) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			...Option.match(Option.fromUndefinedOr(environment), {
				onNone: () => undefined,
				onSome: (environment) => ({ MAPLE_ENVIRONMENT: environment }),
			}),
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_APP_BASE_URL: "https://web.localhost",
			// Every config name the shipped registry declares, so `available` is true
			// for the fake connector and the real ones alike.
			...(withConnectorConfig
				? Rec.fromEntries(Arr.map(chatConnectorConfigNames, (name) => [name, `${name}-value`]))
				: undefined),
		}),
	)

const makeLayer = (
	testDb: TestDb,
	options?: {
		readonly configured?: boolean
		readonly registry?: ReadonlyArray<RegisteredChatConnector>
		/** `MAPLE_ENVIRONMENT`; unset is what a deployment that does not say reads as. */
		readonly environment?: string
	},
) =>
	Layer.effect(ChatWorkspaceService, ChatWorkspaceService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		// Merged, not just provided: the state-row assertions read the repository too.
		Layer.provideMerge(OAuthStateRepository.layer),
		Layer.provide(Layer.succeed(ChatConnectorRegistry, options?.registry ?? [testConnector])),
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(makeConfig(options?.configured ?? true, options?.environment)),
	)

/** Link a workspace directly, for the paths that start from one already linked. */
const insertWorkspace = (testDb: TestDb, id: string, orgId: string, externalWorkspaceId: string) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`insert into chat_workspaces (id, org_id, connector, external_workspace_id, name, settings, created_at)
			 values ($1, $2, $3, $4, $5, '{}'::jsonb, now())`,
			[id, orgId, TEST_CONNECTOR, externalWorkspaceId, "Test workspace"],
		),
	).pipe(Effect.as(Schema.decodeSync(ChatWorkspaceId)(id)))

const stateFrom = (url: string): string => new URL(url).searchParams.get("state") ?? ""

/** The stored state row, read straight from the table. */
const storedState = (testDb: TestDb, state: string) =>
	Effect.promise(() =>
		queryFirstRow<{ provider: string; initiated_by_user_id: string }>(
			testDb,
			"select provider, initiated_by_user_id from oauth_auth_states where state = $1",
			[state],
		),
	).pipe(
		Effect.map((row) =>
			Option.fromNullishOr(row).pipe(
				Option.map((r) => ({ provider: r.provider, initiatedByUserId: r.initiated_by_user_id })),
			),
		),
	)

const callback = (state: string, workspace: string, name?: string) =>
	new URLSearchParams({
		state,
		workspace,
		...Option.match(Option.fromUndefinedOr(name), {
			onNone: () => undefined,
			onSome: (name) => ({ name }),
		}),
	})

/** A link callback, plus whatever else a test wants to see ignored. */
const identityCallback = (state: string, account: string, extra?: Record<string, string>) =>
	new URLSearchParams({ state, account, ...extra })

const freshDb = useFreshTestDb()
// The test that changes the schema needs a separate database.
const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

describe("ChatWorkspaceService", () => {
	it.effect("lists every registered connector, with the org's workspaces", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const id = yield* insertWorkspace(
				testDb,
				"11111111-1111-4111-8111-111111111111",
				ORG,
				"workspace-1",
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const statuses = yield* chat.list(ORG)
				assert.strictEqual(statuses.length, 1)
				const status = statuses[0]
				assert.isTrue(status?.available)
				assert.deepStrictEqual(
					Arr.map(status?.workspaces, (workspace) => workspace.id),
					[id],
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("lists where an alert can go in the org's own workspace", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const id = yield* insertWorkspace(
				testDb,
				"11111111-1111-4111-8111-111111111111",
				ORG,
				"workspace-1",
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				// The platform is asked about ITS workspace id, not Maple's row id.
				assert.deepStrictEqual(yield* chat.listDestinations(ORG, id), [
					{ id: "workspace-1-alerts", name: "alerts", private: false },
				])
				// Another org holding the id learns nothing about the workspace.
				const failure = yield* chat.listDestinations(OTHER_ORG, id).pipe(Effect.flip)
				assert.strictEqual(failure._tag, "@maple/http/errors/IntegrationsNotFoundError")
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [listingConnector] })))
		}),
	)

	it.effect("mints an authorize URL and a state row namespaced per connector", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const stored = yield* storedState(testDb, stateFrom(url))
				assert.isTrue(Option.isSome(stored))
				assert.strictEqual(Option.getOrUndefined(stored)?.provider, `chat:${TEST_CONNECTOR}`)
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("links the workspace the connector vouched for, once", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const state = stateFrom(url)
				const linked = yield* chat.completeInstall(
					TEST_CONNECTOR,
					callback(state, "workspace-7", "Acme"),
					ME,
				)
				assert.strictEqual(linked.orgId, ORG)
				assert.strictEqual(linked.name, "Acme")
				const statuses = yield* chat.list(ORG)
				assert.deepStrictEqual(
					Arr.map(nth(statuses, 0)?.workspaces, (workspace) => workspace.externalWorkspaceId),
					["workspace-7"],
				)
				// Single-use: the same callback replayed is not a second link.
				const replay = yield* chat
					.completeInstall(TEST_CONNECTOR, callback(state, "workspace-7", "Acme"), ME)
					.pipe(Effect.flip)
				assert.strictEqual(replay._tag, "@maple/http/errors/IntegrationsValidationError")
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("refuses an install state finished by a different Maple user or org", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const failure = yield* chat
					.completeInstall(TEST_CONNECTOR, callback(stateFrom(url), "workspace-victim"), {
						orgId: OTHER_ORG,
						userId: OTHER_USER,
					})
					.pipe(Effect.flip)
				assert.strictEqual(failure._tag, "@maple/http/errors/IntegrationsValidationError")
				const statuses = yield* chat.list(ORG)
				assert.deepStrictEqual(statuses[0]?.workspaces, [])
				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-victim")
				assert.isTrue(Option.isNone(resolved))
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("refuses a callback with no state, an unknown state, and an expired one", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const missing = yield* chat
					.completeInstall(TEST_CONNECTOR, new URLSearchParams({ workspace: "workspace-8" }), ME)
					.pipe(Effect.flip)
				assert.strictEqual(missing._tag, "@maple/http/errors/IntegrationsValidationError")

				const unknown = yield* chat
					.completeInstall(TEST_CONNECTOR, callback("never-issued", "workspace-8"), ME)
					.pipe(Effect.flip)
				assert.strictEqual(unknown._tag, "@maple/http/errors/IntegrationsValidationError")

				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				yield* TestClock.adjust(STATE_TTL_MS + 1)
				const expired = yield* chat
					.completeInstall(TEST_CONNECTOR, callback(stateFrom(url), "workspace-8"), ME)
					.pipe(Effect.flip)
				assert.strictEqual(expired._tag, "@maple/http/errors/IntegrationsValidationError")
				const statuses = yield* chat.list(ORG)
				assert.deepStrictEqual(statuses[0]?.workspaces, [])
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("refuses to move a workspace another organization already linked", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* insertWorkspace(testDb, "55555555-5555-4555-8555-555555555555", OTHER_ORG, "workspace-9")
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const failure = yield* chat
					.completeInstall(TEST_CONNECTOR, callback(stateFrom(url), "workspace-9"), ME)
					.pipe(Effect.flip)
				assert.strictEqual(failure._tag, "@maple/http/errors/IntegrationsForbiddenError")
				// The other org keeps it, and the bot still resolves it to them.
				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-9")
				assert.strictEqual(Option.getOrUndefined(resolved)?.orgId, OTHER_ORG)
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("refreshes the org's own workspace on a re-install, keeping its settings", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const id = yield* insertWorkspace(
				testDb,
				"66666666-6666-4666-8666-666666666666",
				ORG,
				"workspace-10",
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				yield* chat.updateWorkspace(ORG, id, { settings: { approver: "moderators" } })
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				yield* chat.completeInstall(
					TEST_CONNECTOR,
					callback(stateFrom(url), "workspace-10", "Renamed"),
					ME,
				)
				const statuses = yield* chat.list(ORG)
				const workspace = statuses[0]?.workspaces[0]
				assert.strictEqual(workspace?.id, id, "the same row, not a second link")
				assert.strictEqual(workspace?.name, "Renamed")
				assert.deepStrictEqual(workspace?.settings, { approver: "moderators" })
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("gives a workspace linked again its old id, so its alert destinations work again", () =>
		Effect.gen(function* () {
			const chat = yield* ChatWorkspaceService
			const link = Effect.gen(function* () {
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				yield* chat.completeInstall(
					TEST_CONNECTOR,
					callback(stateFrom(url), "workspace-again", "Acme"),
					ME,
				)
				return Option.getOrThrow(yield* chat.resolve(TEST_CONNECTOR, "workspace-again")).workspaceId
			})
			const first = yield* link
			yield* chat.uninstall(ORG, first)
			assert.strictEqual(yield* link, first)
		}).pipe(Effect.provide(makeLayer(freshDb()))),
	)

	it.effect("scopes settings and unlink to the owning org", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const id = yield* insertWorkspace(
				testDb,
				"33333333-3333-4333-8333-333333333333",
				ORG,
				"workspace-3",
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const settingsFailure = yield* chat
					.updateWorkspace(OTHER_ORG, id, { settings: {} })
					.pipe(Effect.flip)
				assert.strictEqual(settingsFailure._tag, "@maple/http/errors/IntegrationsNotFoundError")
				const uninstallFailure = yield* chat.uninstall(OTHER_ORG, id).pipe(Effect.flip)
				assert.strictEqual(uninstallFailure._tag, "@maple/http/errors/IntegrationsNotFoundError")
				yield* chat.uninstall(ORG, id)
				const statuses = yield* chat.list(ORG)
				assert.isTrue(Arr.every(statuses, (status) => status.workspaces.length === 0))
				// Unlinked means the bot stops resolving it — that is what uninstall buys.
				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-3")
				assert.isTrue(Option.isNone(resolved))
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("revokes the workspace's own credential at the platform, then drops the link", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const calls: Array<ChatInstallRevocation> = []
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const params = callback(stateFrom(url), "workspace-revoke", "Acme")
				params.set("credentials", '{"token":"a-workspaces-own-token"}')
				yield* chat.completeInstall(TEST_CONNECTOR, params, ME)
				const linked = yield* chat.resolve(TEST_CONNECTOR, "workspace-revoke")
				const id = Option.getOrThrow(linked).workspaceId

				yield* chat.uninstall(ORG, id)

				// The connector was handed the workspace it linked and the credential it stored.
				assert.deepStrictEqual(
					Arr.map(calls, (call) => ({
						workspace: call.externalWorkspaceId,
						credential: call.credentials.get(WORKSPACE_CREDENTIALS),
					})),
					[{ workspace: "workspace-revoke", credential: '{"token":"a-workspaces-own-token"}' }],
				)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 0)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, { registry: [revokingConnector(calls)], environment: "production" }),
				),
			)
		}),
	)

	it.effect("keeps a workspace that was linked again while its old install was revoked", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const calls: Array<ChatInstallRevocation> = []
			const relinks = {
				"a re-install over the row": "update chat_workspaces set credentials_iv = 'new-iv'",
				"a new row": "update chat_workspaces set created_at = created_at + interval '1 second'",
			}
			yield* Effect.forEach(Rec.toEntries(relinks), ([name, sql], index) =>
				Effect.gen(function* () {
					const id = yield* insertWorkspace(
						testDb,
						`55555555-5555-4555-8555-55555555556${index}`,
						ORG,
						`workspace-relinked-${index}`,
					)
					const connector = revokingConnector(calls, () =>
						Effect.promise(() => executeSql(testDb, `${sql} where id = $1`, [id])),
					)
					yield* Effect.gen(function* () {
						const chat = yield* ChatWorkspaceService
						yield* Effect.flip(chat.uninstall(ORG, id))
						assert.strictEqual(yield* workspaceRows(testDb, ORG), index + 1, name)
					}).pipe(
						Effect.provide(
							makeLayer(testDb, { registry: [connector], environment: "production" }),
						),
					)
				}),
			)
		}),
	)

	it.effect("drops the link when the platform refuses the revoke or never answers", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const calls: Array<ChatInstallRevocation> = []
			const down = yield* insertWorkspace(
				testDb,
				"55555555-5555-4555-8555-555555555551",
				ORG,
				"workspace-down",
			)
			const silent = yield* insertWorkspace(
				testDb,
				"55555555-5555-4555-8555-555555555552",
				ORG,
				"workspace-silent",
			)
			const connector = revokingConnector(calls, (input) =>
				input.externalWorkspaceId === "workspace-silent" ? Effect.never : platformDown(),
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				yield* chat.uninstall(ORG, down)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 1)

				// A platform that never answers is waited on for a bounded time, then the row goes.
				const pending = yield* Effect.forkChild(chat.uninstall(ORG, silent))
				yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(calls.length, 2)))
				yield* TestClock.adjust("1 minute")
				yield* Fiber.join(pending)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 0)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [connector], environment: "production" })))
		}),
	)

	it.effect("a connector whose revoke dies still loses its link", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const calls: Array<ChatInstallRevocation> = []
			const id = yield* insertWorkspace(
				testDb,
				"55555555-5555-4555-8555-555555555553",
				ORG,
				"workspace-buggy",
			)
			const connector = revokingConnector(calls, () => Effect.die("a bug in the connector"))
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				yield* chat.uninstall(ORG, id)
				assert.lengthOf(calls, 1)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 0)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [connector], environment: "production" })))
		}),
	)

	// A preview or a local stack may hold the chat app production runs: it must never end a grant.
	Arr.forEach(["pr-2710", "development", undefined, "staging"], (environment) =>
		it.effect(`drops the link without asking the platform when the deployment is ${environment}`, () =>
			Effect.gen(function* () {
				const testDb = freshDb()
				const calls: Array<ChatInstallRevocation> = []
				const one = yield* insertWorkspace(
					testDb,
					"77777777-7777-4777-8777-777777777771",
					ORG,
					"workspace-shared-1",
				)
				yield* insertWorkspace(
					testDb,
					"77777777-7777-4777-8777-777777777772",
					ORG,
					"workspace-shared-2",
				)
				yield* Effect.gen(function* () {
					const chat = yield* ChatWorkspaceService
					yield* chat.uninstall(ORG, one)
					const result = yield* chat.uninstallAll(ORG)
					assert.deepStrictEqual(result, { uninstalled: 1, revokeFailures: 0, unlinkFailures: 0 })
					assert.lengthOf(calls, 0)
					assert.strictEqual(yield* workspaceRows(testDb, ORG), 0)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, {
							registry: [revokingConnector(calls)],
							...Option.match(Option.fromUndefinedOr(environment), {
								onNone: () => undefined,
								onSome: (environment) => ({ environment }),
							}),
						}),
					),
				)
			}),
		),
	)

	it.effect("a link that cannot be dropped does not stop the other workspaces' revokes", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const calls: Array<ChatInstallRevocation> = []
			const held = yield* insertWorkspace(
				testDb,
				"88888888-8888-4888-8888-888888888881",
				ORG,
				"workspace-held",
			)
			yield* insertWorkspace(testDb, "88888888-8888-4888-8888-888888888882", ORG, "workspace-free")
			// A row something still references: its delete fails in the database.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"create table chat_workspace_holds (workspace_id text references chat_workspaces(id))",
				),
			)
			yield* Effect.promise(() =>
				executeSql(testDb, "insert into chat_workspace_holds (workspace_id) values ($1)", [held]),
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const result = yield* chat.uninstallAll(ORG)
				assert.deepStrictEqual(result, { uninstalled: 1, revokeFailures: 0, unlinkFailures: 1 })
				assert.sameMembers(
					Arr.map(calls, (call) => call.externalWorkspaceId),
					["workspace-held", "workspace-free"],
				)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 1)
			}).pipe(
				Effect.provide(
					makeLayer(testDb, { registry: [revokingConnector(calls)], environment: "production" }),
				),
			)
		}),
	)

	it.effect("unlinks every workspace of an org and leaves another org's alone", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			const calls: Array<ChatInstallRevocation> = []
			yield* insertWorkspace(testDb, "66666666-6666-4666-8666-666666666661", ORG, "workspace-a")
			yield* insertWorkspace(testDb, "66666666-6666-4666-8666-666666666662", ORG, "workspace-b")
			yield* insertWorkspace(testDb, "66666666-6666-4666-8666-666666666663", OTHER_ORG, "workspace-c")
			// One platform call fails; its row goes with the rest.
			const connector = revokingConnector(calls, (input) =>
				input.externalWorkspaceId === "workspace-a" ? platformDown() : Effect.void,
			)
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const result = yield* chat.uninstallAll(ORG)
				// Both links go, and the platform's refusal is reported rather than read as done.
				assert.deepStrictEqual(result, { uninstalled: 2, revokeFailures: 1, unlinkFailures: 0 })
				assert.sameMembers(
					Arr.map(calls, (call) => call.externalWorkspaceId),
					["workspace-a", "workspace-b"],
				)
				assert.strictEqual(yield* workspaceRows(testDb, ORG), 0)
				assert.strictEqual(yield* workspaceRows(testDb, OTHER_ORG), 1)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [connector], environment: "production" })))
		}),
	)

	it.effect("resolves a workspace to its org for the bot, and nothing else", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* insertWorkspace(testDb, "44444444-4444-4444-8444-444444444444", ORG, "workspace-4")
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-4")
				assert.strictEqual(Option.getOrUndefined(resolved)?.orgId, ORG)
				const missing = yield* chat.resolve(TEST_CONNECTOR, "workspace-unknown")
				assert.isTrue(Option.isNone(missing))
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("stores a connector's per-workspace credential sealed, and hands it back decrypted", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				const params = callback(stateFrom(url), "workspace-cred", "Acme")
				params.set("credentials", '{"token":"a-workspaces-own-token"}')
				yield* chat.completeInstall(TEST_CONNECTOR, params, ME)

				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-cred")
				assert.strictEqual(
					Option.getOrUndefined(resolved)?.credentials,
					'{"token":"a-workspaces-own-token"}',
				)
				// Sealed at rest: the column holds no plaintext for anyone reading the table.
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ credentials_ciphertext: string | null }>(
						testDb,
						"select credentials_ciphertext from chat_workspaces where external_workspace_id = 'workspace-cred'",
					),
				)
				assert.isString(row?.credentials_ciphertext)
				assert.notInclude(row?.credentials_ciphertext ?? "", "token")
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("resolves a connector that stores no credential with none", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginInstall(ORG, USER, TEST_CONNECTOR, CALLBACK)
				yield* chat.completeInstall(TEST_CONNECTOR, callback(stateFrom(url), "workspace-plain"), ME)
				const resolved = yield* chat.resolve(TEST_CONNECTOR, "workspace-plain")
				assert.isTrue(Option.isSome(resolved))
				assert.isUndefined(Option.getOrUndefined(resolved)?.credentials)
			}).pipe(Effect.provide(makeLayer(testDb)))
		}),
	)

	it.effect("mints a link state under the identity namespace, not the install's", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginLink(ORG, USER, IDENTITY_CONNECTOR, IDENTITY_CALLBACK)
				const stored = yield* storedState(testDb, stateFrom(url))
				assert.strictEqual(
					Option.getOrUndefined(stored)?.provider,
					`chat_identity:${IDENTITY_CONNECTOR}`,
				)
				assert.strictEqual(Option.getOrUndefined(stored)?.initiatedByUserId, USER)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [identityConnector] })))
		}),
	)

	it.effect("binds the chat account to the user who STARTED the link, not the callback", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginLink(ORG, USER, IDENTITY_CONNECTOR, IDENTITY_CALLBACK)
				const linked = yield* chat.completeLink(
					IDENTITY_CONNECTOR,
					// A rival Maple user named in the callback, which is exactly the thing
					// that must not be read: the state row is the only authority here.
					identityCallback(stateFrom(url), "account-1", {
						display: "ada",
						user_id: OTHER_USER,
						org_id: OTHER_ORG,
					}),
					ME,
				)
				assert.strictEqual(linked.orgId, ORG)
				assert.strictEqual(linked.displayName, "ada")

				const mine = yield* chat.list(ORG, USER)
				assert.isTrue(mine[0]?.supportsIdentity)
				assert.strictEqual(mine[0]?.identity?.externalUserId, "account-1")
				assert.strictEqual(mine[0]?.identity?.userId, USER)
				// The user the callback named holds nothing.
				const theirs = yield* chat.list(ORG, OTHER_USER)
				assert.isUndefined(theirs[0]?.identity)
				// And a list nobody is asking on behalf of reports no link at all.
				const anonymous = yield* chat.list(ORG)
				assert.isUndefined(anonymous[0]?.identity)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [identityConnector] })))
		}),
	)

	it.effect("refuses a link state that has expired", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* Effect.gen(function* () {
				const chat = yield* ChatWorkspaceService
				const { url } = yield* chat.beginLink(ORG, USER, IDENTITY_CONNECTOR, IDENTITY_CALLBACK)
				yield* TestClock.adjust(STATE_TTL_MS + 1)
				const expired = yield* chat
					.completeLink(IDENTITY_CONNECTOR, identityCallback(stateFrom(url), "account-3"), ME)
					.pipe(Effect.flip)
				assert.strictEqual(expired._tag, "@maple/http/errors/IntegrationsValidationError")
				const statuses = yield* chat.list(ORG, USER)
				assert.isUndefined(statuses[0]?.identity)
			}).pipe(Effect.provide(makeLayer(testDb, { registry: [identityConnector] })))
		}),
	)

	it.effect("forgets a workspace the bot was removed from, by the platform's own id", () =>
		Effect.gen(function* () {
			const testDb = freshDb()
			yield* insertWorkspace(testDb, "55555555-5555-4555-8555-555555555555", ORG, "workspace-5")
			yield* Effect.gen(function* () {
				const workspaces = yield* ChatWorkspaceRows.make
				assert.isTrue(yield* workspaces.forget(TEST_CONNECTOR, "workspace-5"))
				assert.isTrue(Option.isNone(yield* workspaces.resolve(TEST_CONNECTOR, "workspace-5", null)))
				// A removal nobody linked is not a failure — the bot can be added and removed from a
				// workspace that never reached Maple at all.
				assert.isFalse(yield* workspaces.forget(TEST_CONNECTOR, "workspace-5"))
			}).pipe(Effect.provide(testDb.layer))
		}),
	)
})
