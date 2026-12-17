import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	chatConnectorId,
	chatConnectorOutboundConfigKeys,
	ChatOutboundError,
	ConnectorCredentials,
	socketIngress,
	WORKSPACE_CREDENTIALS,
	type ChatBlock,
	type ChatTarget,
} from "@maple/chat-platform"
import { ChatWorkspaceId, OrgId } from "@maple/domain/http"
import { ConfigProvider, Duration, Effect, Fiber, Layer, Option, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { Env } from "@maple/backend/platform/Env"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { parseSecretKeyring } from "@maple/backend/platform/SecretBox"
import { sealChatWorkspaceCredentials } from "@maple/backend/services/integrations/chat-workspace-credentials"
import {
	ChatConnectorRegistry,
	type RegisteredChatConnector,
} from "@maple/backend/services/integrations/chat-outbound"
import { ChatAlertPoster } from "./ChatAlertPoster"

/**
 * The `chat` destination's reach into a linked workspace, against a fake connector: which
 * workspace a destination may post into, and what the connector is handed to post with.
 */

const ORG = Schema.decodeSync(OrgId)("org_chat_alerts_1")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_chat_alerts_2")
const TESTCHAT = chatConnectorId("testchat")
const KEY = Buffer.alloc(32, 7)
const WORKSPACE = Schema.decodeSync(ChatWorkspaceId)("11111111-1111-4111-8111-111111111111")
const REVOKED = Schema.decodeSync(ChatWorkspaceId)("22222222-2222-4222-8222-222222222222")

/** A deployment-wide outbound key the host already resolves, so it reaches `Env`. */
const OUTBOUND_KEY = chatConnectorOutboundConfigKeys[0]?.name ?? "CHAT_OUTBOUND_KEY_MISSING"

interface Posted {
	readonly target: ChatTarget
	readonly blocks: ReadonlyArray<ChatBlock>
	readonly config: ReadonlyMap<string, string>
}

const unreachable = () => Effect.die("the alert reached another transport method")

/** `hang` is a platform that never answers the post; `rejects` says which messages it refuses. */
const makeConnector = (
	posted: Array<Posted>,
	hang = false,
	built: Array<true> = [],
	rejects: (blocks: ReadonlyArray<ChatBlock>) => boolean = () => false,
): RegisteredChatConnector => ({
	id: TESTCHAT,
	manifest: {
		id: TESTCHAT,
		name: "Test Chat",
		description: "A connector that exists only in this test.",
		icon: { viewBox: "0 0 24 24", paths: [] },
		accent: "#000000",
		settingsFields: [],
	},
	install: {
		requiredConfig: [],
		authorizeUrl: unreachable,
		complete: unreachable,
		decodeSettings: unreachable,
	},
	outbound: {
		connectorId: TESTCHAT,
		limits: { maxMessageChars: 1000, minEditInterval: Duration.millis(500) },
		requiredConfig: [{ name: OUTBOUND_KEY, secret: true }],
		transport: Effect.gen(function* () {
			const config = yield* yield* ConnectorCredentials
			built.push(true)
			return {
				post: (target, blocks) =>
					hang
						? Effect.never
						: target.workspaceId === "workspace-revoked"
							? Effect.fail(
									new ChatOutboundError({
										message: "Test Chat refused the call: token_revoked",
										connectorId: TESTCHAT,
										operation: "post",
										reason: "auth",
									}),
								)
							: rejects(blocks)
								? Effect.fail(
										new ChatOutboundError({
											message: "Test Chat refused the call: invalid_attachments",
											connectorId: TESTCHAT,
											operation: "post",
											reason: "rejected",
										}),
									)
								: Effect.sync(() => {
										posted.push({ target, blocks, config })
										return { target, messageId: "message-1" }
									}),
				edit: unreachable,
				whisper: unreachable,
				typing: unreachable,
				openThread: unreachable,
				directMessage: unreachable,
				conversation: unreachable,
				history: unreachable,
				destinations: () =>
					Effect.succeed([
						{ id: "channel-1", name: "incidents", private: false },
						{ id: "channel-2", name: "oncall", private: true },
					]),
			}
		}),
	},
	ingress: socketIngress({
		requiredConfig: [],
		stateSchema: Schema.String,
		initialState: "",
		connectUrl: () => "wss://chat.test/gateway",
		onOpen: (state) => ({ state }),
		onFrame: (state) => ({ state }),
		onClose: (state) => ({ state }),
		heartbeat: (state) => ({ state }),
	}),
})

const config = (withOutboundConfig = true) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: KEY.toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_APP_BASE_URL: "https://web.localhost",
			...(withOutboundConfig ? { [OUTBOUND_KEY]: "deployment-wide-value" } : undefined),
		}),
	)

const makeLayer = (
	testDb: TestDb | Layer.Layer<Database>,
	posted: Array<Posted>,
	options: {
		readonly outboundConfig?: boolean
		readonly hang?: boolean
		readonly built?: Array<true>
		readonly rejects?: (blocks: ReadonlyArray<ChatBlock>) => boolean
	} = {},
) =>
	ChatAlertPoster.layer.pipe(
		Layer.provide(
			Layer.succeed(ChatConnectorRegistry, [
				makeConnector(posted, options.hang, options.built, options.rejects),
			]),
		),
		Layer.provide("layer" in testDb ? testDb.layer : testDb),
		Layer.provide(Env.layer),
		Layer.provide(config(options.outboundConfig)),
	)

/** Link a workspace with a sealed credential, as a completed install leaves it. */
const linkWorkspace = (testDb: TestDb, id: ChatWorkspaceId, externalWorkspaceId: string) =>
	Effect.gen(function* () {
		const keyring = yield* parseSecretKeyring(
			{ primary: KEY.toString("base64"), decryptOnly: Option.none() },
			(message) => message,
		).pipe(Effect.orDie)
		const sealed = yield* sealChatWorkspaceCredentials(
			"a-workspaces-own-token",
			keyring,
			{ orgId: ORG, connector: TESTCHAT, externalWorkspaceId },
			(message) => message,
		).pipe(Effect.orDie)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`insert into chat_workspaces (id, org_id, connector, external_workspace_id, name, settings,
				   credentials_ciphertext, credentials_iv, credentials_tag, created_at)
				 values ($1, $2, $3, $4, 'Acme', '{}'::jsonb, $5, $6, $7, now())`,
				[id, ORG, TESTCHAT, externalWorkspaceId, sealed.ciphertext, sealed.iv, sealed.tag],
			),
		)
	})

const blocks: ReadonlyArray<ChatBlock> = [{ kind: "prose", markdown: "**Checkout error rate** — Triggered" }]

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const post = (orgId = ORG, workspaceId = WORKSPACE) =>
	Effect.gen(function* () {
		const poster = yield* ChatAlertPoster
		return yield* poster.post({ orgId, workspaceId, channelId: "channel-1", blocks })
	})

describe("ChatAlertPoster", () => {
	it.effect("keeps a failed workspace lookup retryable", () => {
		const failing = Layer.succeed(Database, {
			execute: () => Effect.fail(new DatabaseError({ message: "connection reset", cause: null })),
		})
		return Effect.gen(function* () {
			const failure = yield* post().pipe(Effect.flip)
			assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryError")
			assert.isTrue(failure.error.retryable)
		}).pipe(Effect.provide(makeLayer(failing, [])))
	})

	it.effect("posts nothing while the workspace has alert notifications off, and posts once on", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const posted: Array<Posted> = []
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			const setAlerts = (on: boolean) =>
				Effect.promise(() =>
					executeSql(testDb, "update chat_workspaces set alerts_enabled = $1 where id = $2", [
						on,
						WORKSPACE,
					]),
				)
			yield* Effect.gen(function* () {
				yield* setAlerts(false)
				const skipped = yield* post()
				assert.isNull(skipped.messageId)
				assert.lengthOf(posted, 0)
				yield* setAlerts(true)
				const sent = yield* post()
				assert.strictEqual(sent.messageId, "message-1")
				assert.lengthOf(posted, 1)
			}).pipe(Effect.provide(makeLayer(testDb, posted)))
		}),
	)

	it.effect("keeps a deployment's missing connector config retryable, and posts nothing", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const posted: Array<Posted> = []
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const failure = yield* post().pipe(Effect.flip)
				// Retryable, so no org's destination is disabled for this deployment's gap.
				assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryError")
				assert.isTrue(failure.error.retryable)
				assert.lengthOf(posted, 0)
			}).pipe(Effect.provide(makeLayer(testDb, posted, { outboundConfig: false })))
		}),
	)

	it.effect("times a platform that never answers out, retryably", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(post().pipe(Effect.flip))
				yield* TestClock.adjust("15 seconds")
				const failure = yield* Fiber.join(fiber)
				assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryError")
				assert.include(failure.message, "timed out after 15000ms")
				const poster = yield* ChatAlertPoster
				const overridden = yield* Effect.forkChild(
					poster
						.post({
							orgId: ORG,
							workspaceId: WORKSPACE,
							channelId: "channel-1",
							blocks,
							timeoutMs: 25,
						})
						.pipe(Effect.flip),
				)
				yield* TestClock.adjust("25 millis")
				assert.include((yield* Fiber.join(overridden)).message, "timed out after 25ms")
			}).pipe(Effect.provide(makeLayer(testDb, [], { hang: true })))
		}),
	)

	it.effect("reports a credential that will not open as a retryable reinstall prompt", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			// Moved onto another workspace id: the envelope's AAD no longer matches its row.
			yield* Effect.promise(() =>
				executeSql(testDb, "update chat_workspaces set external_workspace_id = 'workspace-moved'"),
			)
			yield* Effect.gen(function* () {
				const failure = yield* post().pipe(Effect.flip)
				// Maple's own credential, so retryable: it must never disable the destination.
				assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryError")
				assert.isTrue(failure.error.retryable)
				assert.include(failure.message, "Reinstall")
			}).pipe(Effect.provide(makeLayer(testDb, [])))
		}),
	)

	it.effect("finds only a channel the org's workspace lists, and names it from the listing", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				assert.deepStrictEqual(yield* poster.findChannel(ORG, WORKSPACE, "channel-2"), {
					connector: TESTCHAT,
					workspaceName: "Acme",
					channelName: "oncall",
				})
				// A channel from somewhere else — the case a shared bot token would otherwise post to.
				const foreign = yield* poster.findChannel(ORG, WORKSPACE, "their-channel").pipe(Effect.flip)
				assert.strictEqual(foreign._tag, "@maple/http/errors/AlertValidationError")
				const otherOrg = yield* poster
					.findChannel(OTHER_ORG, WORKSPACE, "channel-1")
					.pipe(Effect.flip)
				assert.strictEqual(otherOrg._tag, "@maple/http/errors/AlertValidationError")
			}).pipe(Effect.provide(makeLayer(testDb, [])))
		}),
	)

	it.effect("refuses to confirm a channel on a deployment without the connector's config", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				const failure = yield* poster.findChannel(ORG, WORKSPACE, "channel-1").pipe(Effect.flip)
				assert.include(failure.message, "not configured")
			}).pipe(Effect.provide(makeLayer(testDb, [], { outboundConfig: false })))
		}),
	)

	it.effect("posts through the workspace's connector, with its own credential", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const posted: Array<Posted> = []
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				const result = yield* poster.post({
					orgId: ORG,
					workspaceId: WORKSPACE,
					channelId: "channel-1",
					blocks,
				})
				assert.deepStrictEqual(result, { connectorName: "Test Chat", messageId: "message-1" })
				// The platform's own workspace id, never Maple's row id.
				assert.deepStrictEqual(posted[0]?.target, {
					workspaceId: "workspace-1",
					channelId: "channel-1",
				})
				assert.strictEqual(posted[0]?.config.get(WORKSPACE_CREDENTIALS), "a-workspaces-own-token")
				assert.strictEqual(posted[0]?.config.get(OUTBOUND_KEY), "deployment-wide-value")
			}).pipe(Effect.provide(makeLayer(testDb, posted)))
		}),
	)

	it.effect("reuses one transport for a burst to the same workspace, so it shares rate limits", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const posted: Array<Posted> = []
			const built: Array<true> = []
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.all([post(), post(), post()]).pipe(
				Effect.provide(makeLayer(testDb, posted, { built })),
			)
			assert.strictEqual(posted.length, 3)
			assert.strictEqual(built.length, 1)
		}),
	)

	it.effect("never reaches a workspace another org linked", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const posted: Array<Posted> = []
			yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
			yield* Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				const failure = yield* poster
					.post({ orgId: OTHER_ORG, workspaceId: WORKSPACE, channelId: "channel-1", blocks })
					.pipe(Effect.flip)
				assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryTargetMissingError")
				assert.isFalse(failure.error.retryable)
				assert.lengthOf(posted, 0)
			}).pipe(Effect.provide(makeLayer(testDb, posted)))
		}),
	)

	it.effect("reports a grant the platform refused as an auth failure", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* linkWorkspace(testDb, REVOKED, "workspace-revoked")
			yield* Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				const failure = yield* poster
					.post({ orgId: ORG, workspaceId: REVOKED, channelId: "channel-1", blocks })
					.pipe(Effect.flip)
				assert.strictEqual(failure._tag, "@maple/http/errors/AlertDeliveryAuthError")
			}).pipe(Effect.provide(makeLayer(testDb, [])))
		}),
	)

	describe("a message the platform rejects", () => {
		const alertCard = (imageUrl: string | null): ChatBlock => ({
			kind: "alert",
			color: "#e5484d",
			title: "Checkout error rate",
			summary: "Triggered",
			fields: [],
			imageUrl,
			imageAlt: "Checkout error rate over the alert window",
			links: [],
			footer: [],
			sentAtMs: null,
		})
		// A platform refuses a message whose image it cannot fetch.
		const hasImage = (blocks: ReadonlyArray<ChatBlock>) =>
			Arr.some(blocks, (block) => block.kind === "alert" && block.imageUrl !== null)
		const postCard = (card: ChatBlock) =>
			Effect.gen(function* () {
				const poster = yield* ChatAlertPoster
				return yield* poster.post({
					orgId: ORG,
					workspaceId: WORKSPACE,
					channelId: "channel-1",
					blocks: [card],
				})
			})

		it.effect("still delivers the alert, without the chart image it could not show", () =>
			Effect.gen(function* () {
				const testDb = createTestDb(trackedDbs)
				const posted: Array<Posted> = []
				yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
				const result = yield* postCard(alertCard("https://app.maple.test/alerts/chart/x.png")).pipe(
					Effect.provide(makeLayer(testDb, posted, { rejects: hasImage })),
				)
				assert.strictEqual(result.messageId, "message-1")
				assert.lengthOf(posted, 1)
				assert.deepInclude(posted[0]?.blocks[0], { kind: "alert", imageUrl: null })
			}),
		)

		it.effect("is a terminal rejection when there was no image to drop", () =>
			Effect.gen(function* () {
				const testDb = createTestDb(trackedDbs)
				yield* linkWorkspace(testDb, WORKSPACE, "workspace-1")
				const failure = yield* postCard({ kind: "prose", markdown: "x" }).pipe(
					Effect.provide(makeLayer(testDb, [], { rejects: () => true })),
					Effect.flip,
				)
				if (failure._tag !== "@maple/http/errors/AlertDeliveryRejectedError") {
					return assert.fail(`expected a rejected delivery, got ${failure._tag}`)
				}
				assert.isFalse(failure.error.retryable)
			}),
		)
	})
})
