import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Schema } from "effect"
import {
	AlertDestinationCreateRequest,
	AlertDestinationUpdateRequest,
	AlertDestinationId,
	OrgId,
	type UserId,
	ChatConnectorId,
} from "@maple/domain/http"
import { emailPublicConfig, emailSecretConfig, makeAlertDestinationConfig } from "./AlertDestinationConfig"

const org = Schema.decodeSync(OrgId)("org_config")
const id = Schema.decodeSync(AlertDestinationId)("11111111-1111-4111-8111-111111111111")
const createRequest = Schema.decodeUnknownSync(AlertDestinationCreateRequest)
const updateRequest = Schema.decodeUnknownSync(AlertDestinationUpdateRequest)
const lookups = {
	resolveMembers: (_org: typeof org, ids: ReadonlyArray<UserId>) =>
		Effect.succeed(
			Arr.map(ids, (userId) => ({
				userId,
				email: userId === "user_ops" ? "ops@example.com" : "lead@example.com",
				name: userId === "user_ops" ? "Ops" : "Lead",
				imageUrl: null,
			})),
		),
	findChannel: () =>
		Effect.succeed({
			connector: Schema.decodeSync(ChatConnectorId)("slack"),
			workspaceName: "Example",
			channelName: "ops",
		}),
	getTeam: (_org: typeof org, teamId: string) =>
		Effect.succeed({ id: teamId, key: "ENG", name: "Engineering" }),
	validatePagerDutyKey: () => Effect.void,
	validateTelegramCredentials: () => Effect.void,
}
const config = makeAlertDestinationConfig(lookups)
const webhook = {
	type: "webhook",
	name: "Ops",
	url: "https://example.com/notify",
	signingSecret: "secret-value",
}
const providers = [
	webhook,
	{ type: "discord", webhookUrl: "https://discord.com/api/webhooks/123/secret-value" },
	{
		type: "google-chat",
		webhookUrl: "https://chat.googleapis.com/v1/spaces/AAAAops/messages?key=api-key&token=secret-value",
	},
	{
		type: "microsoft-teams",
		webhookUrl:
			"https://default0a1b2c3d.47.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/9f8e7d6c5b4a3928/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=secret-value",
	},
	{ type: "incident-io", alertSourceConfigId: "01GW2G3V0S59R238FAHPDS1R66", token: "secret-value" },
	{ type: "chat", workspaceId: "33333333-3333-4333-8333-333333333333", channelId: "C1" },
	{ type: "email", memberUserIds: ["user_ops"] },
	{ type: "linear", teamId: "team_1" },
	{ type: "pagerduty", integrationKey: "secret-value" },
	{ type: "telegram", botToken: "secret-value", chatId: "@ops" },
]
describe("Alert destination configuration", () => {
	for (const input of providers) {
		it.effect(`preserves ${input.type} configuration on a rename`, () =>
			Effect.gen(function* () {
				const current = yield* config.create(org, createRequest({ ...input, name: "Ops" }))
				assert.strictEqual(current.secretConfig.type, input.type)
				assert.notInclude(JSON.stringify(current.publicConfig), "secret-value")
				const edit = yield* config.update(
					org,
					id,
					updateRequest({ type: input.type, name: "New name" }),
					current,
				)
				assert.deepStrictEqual(edit.nextPublicConfig, current.publicConfig)
				assert.deepStrictEqual(edit.nextSecretConfig, current.secretConfig)
				assert.isFalse(edit.linearTeamChanged)
			}),
		)
	}
	for (const [signingSecret, expected] of [
		["", null],
		["   ", null],
		[" new ", "new"],
	] as const) {
		it.effect(`normalizes an explicit signing secret of '${signingSecret}'`, () =>
			Effect.gen(function* () {
				const current = yield* config.create(org, createRequest(webhook))
				const edit = yield* config.update(org, id, { type: "webhook", signingSecret }, current)
				assert.deepStrictEqual(edit.nextSecretConfig, {
					type: "webhook",
					url: webhook.url,
					signingSecret: expected,
				})
			}),
		)
	}
	it.effect("validates the new Telegram chat with the existing bot", () =>
		Effect.gen(function* () {
			const checks: Array<readonly [string, string]> = []
			const telegram = makeAlertDestinationConfig({
				...lookups,
				validateTelegramCredentials: (token, chat) =>
					Effect.sync(() => {
						checks.push([token, chat])
					}),
			})
			const current = yield* telegram.create(
				org,
				createRequest({ type: "telegram", name: "Ops", botToken: "bot", chatId: "@ops" }),
			)
			yield* telegram.update(org, id, { type: "telegram", enabled: true }, current)
			yield* telegram.update(org, id, { type: "telegram", chatId: "@alerts" }, current)
			assert.deepStrictEqual(checks, [
				["bot", "@ops"],
				["bot", "@alerts"],
			])
		}),
	)
	it.effect("rejects a malformed incident.io source on create and edit", () =>
		Effect.gen(function* () {
			const source = {
				type: "incident-io",
				name: "Ops",
				token: "secret",
				alertSourceConfigId: "https://api.incident.io/v2/alert_events/http/source",
			}
			const error = yield* Effect.flip(config.create(org, createRequest(source)))
			const current = yield* config.create(
				org,
				createRequest({ ...source, alertSourceConfigId: "01GW2G3V0S59R238FAHPDS1R66" }),
			)
			const editError = yield* Effect.flip(config.update(org, id, updateRequest(source), current))
			assert.include(error.message, "config ID")
			assert.strictEqual(editError.message, error.message)
		}),
	)
	it("builds email public and secret configs from structural member subsets and retains unrelated public fields", () => {
		const existing = {
			summary: "Old summary",
			channelLabel: "old@example.com",
			memberUserIds: ["user_old"],
			linearTeamId: "team_keep",
		}
		assert.deepStrictEqual(emailPublicConfig([], existing), {
			summary: "Email",
			channelLabel: null,
			memberUserIds: [],
			linearTeamId: "team_keep",
		})
		assert.deepStrictEqual(
			emailPublicConfig([{ userId: "user_1", email: "one@example.com" }], existing),
			{
				summary: "one@example.com",
				channelLabel: "one@example.com",
				memberUserIds: ["user_1"],
				linearTeamId: "team_keep",
			},
		)
		assert.deepStrictEqual(
			emailPublicConfig(
				[
					{ userId: "user_1", email: "one@example.com", name: "Alice" },
					{ userId: "user_2", email: "two@example.com", name: null },
					{ userId: "user_3", email: "three@example.com" },
				],
				existing,
			),
			{
				summary: "Alice +2 more",
				channelLabel: "one@example.com",
				memberUserIds: ["user_1", "user_2", "user_3"],
				linearTeamId: "team_keep",
			},
		)
		assert.deepStrictEqual(
			emailSecretConfig([
				{ userId: "user_1", email: "one@example.com", name: "Alice" },
				{ userId: "user_2", email: "two@example.com", name: null },
				{ userId: "user_3", email: "three@example.com" },
			]),
			{
				type: "email",
				members: [
					{ userId: "user_1", email: "one@example.com", name: "Alice" },
					{ userId: "user_2", email: "two@example.com", name: null },
					{ userId: "user_3", email: "three@example.com" },
				],
			},
		)
	})
	it.effect("rebuilds the public config from the selected recipients on a manual email edit", () =>
		Effect.gen(function* () {
			const current = yield* config.create(
				org,
				createRequest({ type: "email", name: "Ops", memberUserIds: ["user_ops"] }),
			)
			assert.deepStrictEqual(current.publicConfig.memberUserIds, ["user_ops"])
			const edit = yield* config.update(
				org,
				id,
				updateRequest({ type: "email", memberUserIds: ["user_lead"] }),
				{
					...current,
					publicConfig: { ...current.publicConfig, linearTeamId: "team_keep" },
				},
			)
			assert.deepStrictEqual(edit.nextPublicConfig, {
				summary: "Lead",
				channelLabel: "lead@example.com",
				memberUserIds: ["user_lead"],
			})
			assert.deepStrictEqual(edit.nextSecretConfig, {
				type: "email",
				members: [{ userId: "user_lead", email: "lead@example.com", name: "Lead" }],
			})
		}),
	)
})
