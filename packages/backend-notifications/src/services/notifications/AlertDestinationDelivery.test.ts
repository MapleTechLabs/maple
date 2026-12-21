import { assert, describe, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Exit, Layer, Option, Schema, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import {
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDestinationDecryptionError,
	AlertDestinationId,
	AlertDestinationStoredConfigInvalidError,
	AlertIncidentId,
	AlertRuleId,
	OrgId,
} from "@maple/domain/http"
import { MAPLE_PRODUCT_ID, ProductId } from "@maple/domain/product"
import { EmailSender } from "@maple/backend-platform/bindings"
import {
	EmailDeliveryError,
	EmailService,
	isPermanentEmailRejection,
} from "@maple/backend-platform/EmailService"
import { destinationTestKey, sealTestDestination } from "./alert-destination-test-support"
import { OrgProductService, type OrgLinks } from "@maple/backend-core/org/OrgProductService"
import { requestBodyText } from "@maple/backend-core/warehouse/warehouse-driver-test-support"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	AlertDestinationDelivery,
	emailDeliverySender,
	type DeliverableDestination,
} from "./AlertDestinationDelivery"
import { makeAlertNotificationPayload } from "./AlertNotificationPayload"
import { AlertRuntime, type AlertRuntimeApi } from "./AlertRuntime"
import { ChatAlertPoster } from "./ChatAlertPoster"
import type { WithinLease } from "./delivery/Transport"
import { LinearIssueTracker } from "./LinearIssueTracker"

const freshDb = useFreshTestDb()

const asOrgId = Schema.decodeSync(OrgId)
const asDestinationId = Schema.decodeSync(AlertDestinationId)
const asRuleId = Schema.decodeSync(AlertRuleId)
const asIncidentId = Schema.decodeSync(AlertIncidentId)
const asProductId = Schema.decodeSync(ProductId)

const PagerDutyBodySchema = Schema.fromJsonString(
	Schema.Struct({
		payload: Schema.Struct({
			custom_details: Schema.Struct({
				linkUrl: Schema.String,
				chatUrl: Schema.String,
			}),
		}),
		links: Schema.Array(Schema.Struct({ href: Schema.String, text: Schema.String })),
	}),
)

const ORG = asOrgId("org_delivery_service_test")
const DESTINATION_ID = asDestinationId("00000000-0000-4000-8000-000000000101")
const RULE_ID = asRuleId("00000000-0000-4000-8000-000000000202")
const INCIDENT_ID = asIncidentId("00000000-0000-4000-8000-000000000303")
const APP_BASE_URL = "http://127.0.0.1:3471"
const BRANDED_BASE_URL = "https://console.acme-cloud.example"

const BRANDED_LINKS: OrgLinks = {
	productId: asProductId("acme"),
	name: "Acme Cloud",
	baseUrl: BRANDED_BASE_URL,
	fromName: "Acme Cloud Alerts",
	emailMarkUrl: "https://cdn.acme-cloud.example/mark.png",
}

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3476",
			MCP_PORT: "3477",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: APP_BASE_URL,
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: destinationTestKey,
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const sealDestinationRow = (
	secret: unknown,
	overrides: Partial<Pick<DeliverableDestination, "type" | "configJson">> = {},
) =>
	sealTestDestination(
		{
			id: DESTINATION_ID,
			orgId: ORG,
			name: "Primary",
			type: "pagerduty",
			configJson: { summary: "PagerDuty", channelLabel: null },
			...overrides,
		},
		secret,
	)

describe("makeAlertNotificationPayload", () => {
	it.effect("composes links and builds product-rebased payloads without transport or keyring deps", () =>
		Effect.gen(function* () {
			const branded = makeAlertNotificationPayload({
				appBaseUrl: APP_BASE_URL,
				orgProduct: { links: () => Effect.succeed(BRANDED_LINKS) },
			})
			assert.strictEqual(
				branded.composeLinkUrl("checkout", INCIDENT_ID),
				`${APP_BASE_URL}/alerts/incidents/${INCIDENT_ID}`,
			)
			assert.strictEqual(branded.composeLinkUrl("checkout"), `${APP_BASE_URL}/services/checkout`)
			assert.strictEqual(branded.composeLinkUrl(null), `${APP_BASE_URL}/alerts`)

			const payload = yield* branded.buildPayload(
				{
					ruleId: RULE_ID,
					ruleName: "Checkout error rate",
					groupKey: null,
					signalType: "error_rate",
					severity: "critical",
					comparator: "gt",
					threshold: 5,
					thresholdUpper: null,
					windowMinutes: 5,
					eventType: "trigger",
					incidentId: INCIDENT_ID,
					incidentStatus: "open",
					dedupeKey: `${ORG}:${RULE_ID}`,
					value: 9.2,
					sampleCount: 120,
					linkUrl: branded.composeLinkUrl("checkout", INCIDENT_ID),
					sentAtMs: 1_710_000_000_000,
				},
				ORG,
			)
			assert.strictEqual(payload.linkUrl, `${BRANDED_BASE_URL}/alerts/incidents/${INCIDENT_ID}`)
			assert.strictEqual(payload.chatUrl, `${BRANDED_BASE_URL}/alerts/${RULE_ID}`)
			assert.deepStrictEqual(payload.product, { name: "Acme Cloud" })

			const maple = makeAlertNotificationPayload({
				appBaseUrl: APP_BASE_URL,
				orgProduct: {
					links: () =>
						Effect.succeed({
							productId: MAPLE_PRODUCT_ID,
							name: "Maple",
							baseUrl: APP_BASE_URL,
							fromName: undefined,
							emailMarkUrl: undefined,
						}),
				},
			})
			const maplePayload = yield* maple.buildPayload(
				{
					ruleId: RULE_ID,
					ruleName: "Checkout error rate",
					groupKey: null,
					signalType: "error_rate",
					severity: "critical",
					comparator: "gt",
					threshold: 5,
					thresholdUpper: null,
					windowMinutes: 5,
					eventType: "trigger",
					incidentId: null,
					incidentStatus: "resolved",
					dedupeKey: `${ORG}:${RULE_ID}`,
					value: 0,
					sampleCount: 10,
					linkUrl: maple.composeLinkUrl(null),
					sentAtMs: 1_710_000_000_000,
				},
				ORG,
			)
			assert.isUndefined(maplePayload.product)
		}),
	)
})

describe("AlertDestinationDelivery service", () => {
	it.effect("hydrates destinations and maps public config, decryption, and secret config failures", () => {
		const testDb = freshDb()
		const layer = AlertDestinationDelivery.layer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(EmailSender.none),
			Layer.provide(testDb.layer),
			Layer.provide(EnvTestLive),
			Layer.provide(testConfig()),
		)
		return Effect.gen(function* () {
			const delivery = yield* AlertDestinationDelivery

			const badPublic = yield* sealDestinationRow(
				{ type: "webhook", url: "https://example.com/hook", signingSecret: null },
				{ type: "webhook", configJson: { missingSummary: true } },
			)
			const publicExit = yield* Effect.exit(delivery.hydrateDestination(badPublic))
			assert.isTrue(Exit.isFailure(publicExit))
			const publicError = Option.getOrUndefined(Exit.findErrorOption(publicExit))
			assert.instanceOf(publicError, AlertDestinationStoredConfigInvalidError)
			assert.strictEqual(publicError.component, "public_config")

			const badCiphertext: DeliverableDestination = {
				...(yield* sealDestinationRow(
					{ type: "webhook", url: "https://example.com/hook", signingSecret: null },
					{ type: "webhook" },
				)),
				secretCiphertext: "corrupted",
			}
			const decryptExit = yield* Effect.exit(delivery.hydrateDestination(badCiphertext))
			assert.isTrue(Exit.isFailure(decryptExit))
			const decryptError = Option.getOrUndefined(Exit.findErrorOption(decryptExit))
			assert.instanceOf(decryptError, AlertDestinationDecryptionError)

			const badSecret = yield* sealDestinationRow({ type: "webhook", url: 12345 }, { type: "webhook" })
			const secretExit = yield* Effect.exit(delivery.hydrateDestination(badSecret))
			assert.isTrue(Exit.isFailure(secretExit))
			const secretError = Option.getOrUndefined(Exit.findErrorOption(secretExit))
			assert.instanceOf(secretError, AlertDestinationStoredConfigInvalidError)
			assert.strictEqual(secretError.component, "secret_config")
		}).pipe(Effect.provide(layer))
	})

	it.effect(
		"rebases links, preserves chatUrl differences between rule deliveries and notifications, and applies branding",
		() => {
			const testDb = freshDb()
			const bodies: Array<string> = []
			const receiver: typeof fetch = async (_input, init) => {
				bodies.push(requestBodyText(init?.body))
				return new Response(JSON.stringify({ status: "success", dedup_key: "k" }), { status: 202 })
			}
			const layer = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
				Layer.provide(ChatAlertPoster.layer),
				Layer.provide(LinearIssueTracker.layer),
				Layer.provide(Layer.succeed(EmailService, { isConfigured: true, send: () => Effect.void })),
				Layer.provide(FetchHttpClient.layer),
				Layer.provide(OrgProductService.fixed(BRANDED_LINKS)),
				Layer.provide(testDb.layer),
				Layer.provide(EnvTestLive),
				Layer.provide(testConfig()),
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, receiver)),
			)
			return Effect.gen(function* () {
				const delivery = yield* AlertDestinationDelivery
				const row = yield* sealDestinationRow({
					type: "pagerduty",
					integrationKey: Str.repeat(32)("a"),
				})
				const hydrated = yield* delivery.hydrateDestination(row)

				yield* delivery.dispatchDelivery(
					{
						deliveryKey: "rule-delivery-key",
						destination: hydrated.row,
						publicConfig: hydrated.publicConfig,
						secretConfig: hydrated.secretConfig,
						ruleId: RULE_ID,
						ruleName: "Checkout error rate",
						groupKey: null,
						signalType: "error_rate",
						severity: "critical",
						comparator: "gt",
						threshold: 5,
						thresholdUpper: null,
						windowMinutes: 5,
						eventType: "trigger",
						incidentId: INCIDENT_ID,
						incidentStatus: "open",
						dedupeKey: "dedupe-rule",
						value: 12,
						sampleCount: 40,
						linkUrl: `${APP_BASE_URL}/alerts/incidents/${INCIDENT_ID}`,
						sentAtMs: 1_710_000_000_000,
					},
					"{}",
				)

				const encodedLinkUrls: Array<string> = []
				yield* delivery.dispatchNotification(
					{
						deliveryKey: "issue-delivery-key",
						destination: hydrated.row,
						publicConfig: hydrated.publicConfig,
						secretConfig: hydrated.secretConfig,
						ruleId: "issue_123",
						ruleName: "TypeError in checkout",
						groupKey: null,
						signalType: "error_rate",
						severity: "critical",
						comparator: "gt",
						threshold: 1,
						thresholdUpper: null,
						windowMinutes: 5,
						eventType: "trigger",
						incidentId: null,
						incidentStatus: "open",
						dedupeKey: "dedupe-issue",
						value: 5,
						sampleCount: 5,
					},
					`${APP_BASE_URL}/errors/issues/issue_123`,
					(linkUrl) => {
						encodedLinkUrls.push(linkUrl)
						return Effect.succeed(JSON.stringify({ linkUrl, chatUrl: linkUrl }))
					},
				)

				assert.lengthOf(bodies, 2)
				const decodePagerDutyBody = Schema.decodeUnknownSync(PagerDutyBodySchema)
				const ruleBody = decodePagerDutyBody(bodies[0])
				assert.strictEqual(
					ruleBody.payload.custom_details.linkUrl,
					`${BRANDED_BASE_URL}/alerts/incidents/${INCIDENT_ID}`,
				)
				assert.strictEqual(
					ruleBody.payload.custom_details.chatUrl,
					`${BRANDED_BASE_URL}/alerts/${RULE_ID}`,
				)
				assert.strictEqual(ruleBody.links[0]?.text, "Open in Acme Cloud")

				const issueBody = decodePagerDutyBody(bodies[1])
				assert.deepStrictEqual(encodedLinkUrls, [`${BRANDED_BASE_URL}/errors/issues/issue_123`])
				assert.strictEqual(
					issueBody.payload.custom_details.linkUrl,
					`${BRANDED_BASE_URL}/errors/issues/issue_123`,
				)
				assert.strictEqual(
					issueBody.payload.custom_details.chatUrl,
					`${BRANDED_BASE_URL}/errors/issues/issue_123`,
				)
				assert.strictEqual(issueBody.links[0]?.text, "Open in Acme Cloud")
			}).pipe(Effect.provide(layer))
		},
	)

	it.live("honors AlertRuntime overrides from both layer context and withRuntime", () => {
		const testDb = freshDb()
		const slowFetch: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new DOMException("Aborted", "AbortError"))
				})
			})
		const shortRuntime: AlertRuntimeApi = {
			now: Clock.currentTimeMillis,
			makeUuid: () => "00000000-0000-4000-8000-000000000999",
			deliveryTimeoutMs: () => 25,
			schedulerTickBudgetMs: () => 25_000,
			schedulerEvalTimeoutMs: () => 15_000,
			schedulerSpreadMs: () => 0,
		}
		const layer = AlertDestinationDelivery.layer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(EmailSender.none),
			Layer.provide(testDb.layer),
			Layer.provide(EnvTestLive),
			Layer.provide(testConfig()),
			Layer.provide(Layer.succeed(FetchHttpClient.Fetch, slowFetch)),
		)
		const layerWithRuntime = AlertDestinationDelivery.layer.pipe(
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(EmailSender.none),
			Layer.provide(testDb.layer),
			Layer.provide(EnvTestLive),
			Layer.provide(testConfig()),
			Layer.provide(Layer.succeed(AlertRuntime, shortRuntime)),
			Layer.provide(Layer.succeed(FetchHttpClient.Fetch, slowFetch)),
		)
		const runTimeoutCheck = (useWithRuntime: boolean) =>
			Effect.gen(function* () {
				const base = yield* AlertDestinationDelivery
				const delivery = useWithRuntime ? base.withRuntime(shortRuntime) : base
				const row = yield* sealDestinationRow(
					{ type: "webhook", url: "https://93.184.216.34/slow", signingSecret: null },
					{ type: "webhook" },
				)
				const hydrated = yield* delivery.hydrateDestination(row)

				const exit = yield* Effect.exit(
					delivery.dispatchNotification(
						{
							deliveryKey: "timeout-key",
							destination: hydrated.row,
							publicConfig: hydrated.publicConfig,
							secretConfig: hydrated.secretConfig,
							ruleId: "rule_timeout",
							ruleName: "Timeout rule",
							groupKey: null,
							signalType: "error_rate",
							severity: "critical",
							comparator: "gt",
							threshold: 1,
							thresholdUpper: null,
							windowMinutes: 5,
							eventType: "trigger",
							incidentId: null,
							incidentStatus: "open",
							dedupeKey: "dedupe-timeout",
							value: 2,
							sampleCount: 5,
						},
						`${APP_BASE_URL}/alerts`,
						(linkUrl) => Effect.succeed(JSON.stringify({ linkUrl })),
					),
				)
				assert.isTrue(Exit.isFailure(exit))
				const error = Option.getOrUndefined(Exit.findErrorOption(exit))
				assert.instanceOf(error, AlertDeliveryError)
				assert.include(error.message, "25ms")
			})
		return Effect.gen(function* () {
			yield* runTimeoutCheck(true).pipe(Effect.provide(layer))
			yield* runTimeoutCheck(false).pipe(Effect.provide(layerWithRuntime))
		})
	})

	it.effect("brands and rebases digest emails and runs each member send withinLease", () => {
		const testDb = freshDb()
		const sentEmails: Array<{
			readonly to: string
			readonly subject: string
			readonly html: string
			readonly fromName: string | undefined
		}> = []
		const layer = Layer.effect(AlertDestinationDelivery, AlertDestinationDelivery.make).pipe(
			Layer.provide(ChatAlertPoster.layer),
			Layer.provide(LinearIssueTracker.layer),
			Layer.provide(
				Layer.succeed(EmailService, {
					isConfigured: true,
					send: (to, subject, html, options) =>
						Effect.sync(() => {
							sentEmails.push({ to, subject, html, fromName: options?.fromName })
						}),
				}),
			),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(OrgProductService.fixed(BRANDED_LINKS)),
			Layer.provide(testDb.layer),
			Layer.provide(EnvTestLive),
			Layer.provide(testConfig()),
		)
		return Effect.gen(function* () {
			const delivery = yield* AlertDestinationDelivery
			const sendDigest = (withinLease: WithinLease) =>
				delivery.dispatchEmailDigest(
					{ orgId: ORG },
					[{ email: "ops@acme.test" }, { email: "lead@acme.test" }],
					RULE_ID,
					"Checkout error rate",
					false,
					[
						{
							ruleName: "Checkout error rate",
							groupKey: "us-east",
							eventType: "trigger",
							severity: "critical",
							linkUrl: `${APP_BASE_URL}/alerts/incidents/${INCIDENT_ID}`,
						},
					],
					withinLease,
				)
			yield* sendDigest((effect) => effect)
			assert.lengthOf(sentEmails, 2)
			assert.strictEqual(sentEmails[0]?.fromName, "Acme Cloud Alerts")
			assert.include(sentEmails[0]?.html ?? "", `${BRANDED_BASE_URL}/alerts/${RULE_ID}`)
			assert.include(sentEmails[0]?.html ?? "", "Acme Cloud")

			sentEmails.length = 0
			let leaseChecks = 0
			const partial = yield* sendDigest((effect) =>
				Effect.suspend(() => {
					leaseChecks += 1
					return leaseChecks === 2
						? Effect.fail(
								new AlertDeliveryError({ message: "lease lost", destinationType: "email" }),
							)
						: effect
				}),
			)
			assert.strictEqual(leaseChecks, 2)
			assert.include(partial.providerMessage, "lead@acme.test")
			assert.lengthOf(sentEmails, 1)
			assert.strictEqual(sentEmails[0]?.to, "ops@acme.test")
		}).pipe(Effect.provide(layer))
	})

	it.effect("maps permanent email rejections to non-retryable AlertDeliveryRejectedError", () =>
		Effect.gen(function* () {
			const suppressedMessage =
				"Cannot send emails to this recipient. This email address has been suppressed due to repeated bounces or because it reported your emails as spam"
			assert.isTrue(isPermanentEmailRejection(suppressedMessage))
			assert.isFalse(isPermanentEmailRejection("Cloudflare Email send timed out after 15s"))

			const permanentSender = emailDeliverySender({
				isConfigured: true,
				send: () =>
					Effect.fail(
						new EmailDeliveryError({
							message: `Cloudflare Email send failed: ${suppressedMessage}`,
							permanent: true,
						}),
					),
			})
			const rejected = yield* Effect.flip(permanentSender("bounced@acme.test", "Subj", "<p>hi</p>"))
			assert.instanceOf(rejected, AlertDeliveryRejectedError)
			assert.strictEqual(rejected.error.retryable, false)

			const transientSender = emailDeliverySender({
				isConfigured: true,
				send: () =>
					Effect.fail(
						new EmailDeliveryError({ message: "Cloudflare Email send timed out after 15s" }),
					),
			})
			const transient = yield* Effect.flip(transientSender("ops@acme.test", "Subj", "<p>hi</p>"))
			assert.instanceOf(transient, AlertDeliveryError)
			assert.strictEqual(transient.error.retryable, true)

			const unconfiguredSender = emailDeliverySender({
				isConfigured: false,
				send: () =>
					Effect.fail(
						new EmailDeliveryError({
							message: "Email not configured: EMAIL binding is missing",
						}),
					),
			})
			const unconfigured = yield* Effect.flip(unconfiguredSender("ops@acme.test", "Subj", "<p>hi</p>"))
			assert.instanceOf(unconfigured, AlertDeliveryError)
			assert.strictEqual(unconfigured.error.retryable, true)
		}),
	)
})
