import { makeAlertDestinationConfig, makeValidationError } from "./AlertDestinationConfig"
import {
	decodeAlertDestinationIdSync,
	destinationDocumentFromRow,
	rowToDestinationDocument,
	makeDestinationList,
	normalizeOptionalString,
	decodeStoredAlertRuleDestinationIds,
} from "./destination-reads"
import {
	type AlertDeliveryFailure,
	AlertDestinationDecryptionError,
	AlertDestinationDeleteResponse,
	AlertDestinationDocument,
	AlertDestinationEncryptionError,
	AlertDestinationStoredConfigInvalidError,
	AlertDestinationInUseError,
	AlertDestinationTestResponse,
	type AlertDestinationsListResponse,
	AlertForbiddenError,
	AlertDestinationNotFoundError,
	AlertPersistenceError,
	AlertRuleDocument,
	AlertRuleStoredConfigInvalidError,
	AlertValidationError,
	type AlertDestinationCreateRequest,
	type AlertDestinationUpdateRequest,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	type AlertDestinationRow,
	AlertEscalationRuns,
	AlertLinearIssues,
	AlertRules,
	ErrorNotificationPolicies,
	EscalationChains,
	IssueEscalationPolicies,
	SecurityFindingPolicies,
	SmartAlertsSettings,
} from "@maple/db/tables"
import { Context, Effect, Layer, Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { HttpClient } from "effect/http"
import type { EncryptedValue } from "@maple/backend-platform/Crypto"
import { sealSecret, type SecretKeyring } from "@maple/backend-platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend-platform/secret-slots"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { currentTxid, readTxid } from "@maple/backend-platform/electric-txid"
import {
	LinearOAuthService,
	type LinearOAuthServiceApi,
} from "@maple/backend-integrations/oauth/LinearOAuthService"
import * as Policy from "@maple/domain/policy"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { flowsSendingTo } from "./alert-flow-references"
import { OrgMembersService, type OrgMembersServiceApi } from "@maple/backend-core/org/OrgMembersService"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { PAGERDUTY_ROUTING_KEY_PATTERN, verifyPagerDutyRoutingKey } from "./delivery/transports/pagerduty"
import {
	fetchTelegramChats,
	TELEGRAM_BOT_TOKEN_PATTERN,
	verifyTelegramCredentials,
	type TelegramChat,
} from "./delivery/transports/telegram"
import { type DestinationSecretConfig } from "./AlertDestinationHydration"
import { AlertDestinationDelivery, alertDestinationKeyringFromEnv } from "./AlertDestinationDelivery"
import { AlertRuntime } from "./AlertRuntime"

const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)

type AlertDestinationDependencyError =
	| Effect.Error<ReturnType<OrgMembersServiceApi["resolveMembers"]>>
	| Effect.Error<ReturnType<LinearOAuthServiceApi["getTeam"]>>

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const encryptSecret = (
	secretConfig: DestinationSecretConfig,
	keyring: SecretKeyring,
	ref: { readonly orgId: OrgId; readonly id: AlertDestinationDocument["id"] },
): Effect.Effect<EncryptedValue, AlertDestinationEncryptionError> => {
	const encryptionError = () =>
		new AlertDestinationEncryptionError({
			message: "Failed to encrypt destination secret",
			destinationId: ref.id,
		})
	return Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(secretConfig).pipe(
		Effect.mapError(encryptionError),
		Effect.flatMap((plaintext) =>
			sealSecret(keyring, alertDestinationSecretSlot, ref, plaintext, encryptionError),
		),
	)
}

const TELEGRAM_MALFORMED_TOKEN_MESSAGE =
	"Telegram bot token must look like `123456789:ABC-DEF…` — copy it from @BotFather without the `bot` prefix."

const UPDATE_DESTINATION_ATTEMPTS = 3

const hasDestinationRowChanged = (existing: AlertDestinationRow, locked: AlertDestinationRow): boolean =>
	locked.updatedAt !== existing.updatedAt ||
	locked.enabled !== existing.enabled ||
	locked.disabledAt !== existing.disabledAt ||
	locked.disabledReason !== existing.disabledReason ||
	locked.secretCiphertext !== existing.secretCiphertext ||
	locked.secretIv !== existing.secretIv ||
	locked.secretTag !== existing.secretTag

export interface AlertDestinationsServiceApi {
	readonly listDestinations: (
		orgId: OrgId,
	) => Effect.Effect<
		AlertDestinationsListResponse,
		AlertPersistenceError | AlertDestinationStoredConfigInvalidError
	>
	readonly createDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertDestinationCreateRequest,
	) => Effect.Effect<
		AlertDestinationDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertDestinationEncryptionError
		| AlertDestinationDependencyError
	>
	readonly updateDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
		request: AlertDestinationUpdateRequest,
	) => Effect.Effect<
		AlertDestinationDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDestinationEncryptionError
		| AlertDestinationDecryptionError
		| AlertDestinationStoredConfigInvalidError
		| AlertDestinationDependencyError
	>
	readonly deleteDestination: (
		orgId: OrgId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
	) => Effect.Effect<
		AlertDestinationDeleteResponse,
		| AlertForbiddenError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDestinationInUseError
		| AlertRuleStoredConfigInvalidError
	>
	readonly listTelegramChats: (
		permissions: Policy.Grants,
		botToken: string,
	) => Effect.Effect<ReadonlyArray<TelegramChat>, AlertForbiddenError | AlertValidationError>
	readonly testDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
	) => Effect.Effect<
		AlertDestinationTestResponse,
		| AlertForbiddenError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDeliveryFailure
		| AlertDestinationDecryptionError
		| AlertDestinationStoredConfigInvalidError
	>
}

export class AlertDestinationsService extends Context.Service<
	AlertDestinationsService,
	AlertDestinationsServiceApi
>()("@maple/backend/services/alerts/AlertDestinationsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const listDestinations = makeDestinationList(database)
		const env = yield* Env
		const runtime = yield* AlertRuntime
		const httpClient = yield* HttpClient.HttpClient
		const linearOAuth = yield* LinearOAuthService
		const orgMembers = yield* OrgMembersService
		const chatAlertPoster = yield* ChatAlertPoster
		const keyring = yield* alertDestinationKeyringFromEnv(env)
		const delivery = (yield* AlertDestinationDelivery).withRuntime(runtime)

		const dbExecute = makeDbExecute(database, "AlertDestinationsService", makePersistenceError)

		const requireAlertsPermission = Effect.fn("AlertDestinationsService.requireAlertsPermission")(
			function* (permissions: Policy.Grants) {
				return yield* Policy.check(
					permissions,
					"alerts:manage",
					(denial) =>
						new AlertForbiddenError({
							message: denial.message,
						}),
				)
			},
		)

		const requireDestinationRow = Effect.fn("AlertDestinationsService.requireDestinationRow")(function* (
			orgId: OrgId,
			destinationId: AlertDestinationDocument["id"],
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
						.limit(1),
				),
			)
			if (rows[0] !== undefined) return rows[0]
			return yield* new AlertDestinationNotFoundError({
				message: "Alert destination not found",
				destinationId,
			})
		})

		const markDestinationTest = Effect.fn("AlertDestinationsService.markDestinationTest")(function* (
			orgId: OrgId,
			destinationId: AlertDestinationDocument["id"],
			errorMessage: string | null,
		) {
			const timestamp = yield* runtime.now
			yield* dbExecute((db) =>
				db.run(
					PG.update(AlertDestinations)
						.set({
							lastTestedAt: timestamp,
							lastTestError: errorMessage,
							// A test that got through proves the destination is reachable, so
							// it clears the auto-disable counter the same way a real delivery
							// does. A failed test is left alone: only the delivery queue,
							// which knows whether the failure was terminal, counts up.
							...(errorMessage === null
								? { consecutiveFailures: 0, lastFailureAt: null }
								: undefined),
							updatedAt: timestamp,
						})
						.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)]),
				),
			)
		})

		const validatePagerDutyKey = Effect.fn("AlertDestinationsService.validatePagerDutyKey")(function* (
			integrationKey: string,
		) {
			if (!PAGERDUTY_ROUTING_KEY_PATTERN.test(integrationKey)) {
				return yield* makeValidationError(
					"PagerDuty integration key must be a 32-character Events API v2 routing key — a REST API token won't work.",
				)
			}
			const result = yield* verifyPagerDutyRoutingKey(
				integrationKey,
				runtime.deliveryTimeoutMs(),
				`maple-keycheck-${runtime.makeUuid()}`,
			).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
			if (result.status === "invalid") {
				return yield* makeValidationError(`PagerDuty rejected this routing key: ${result.reason}`)
			}
		})

		const validateTelegramCredentials = Effect.fn("AlertDestinationsService.validateTelegramCredentials")(
			function* (botToken: string, chatId: string) {
				if (!TELEGRAM_BOT_TOKEN_PATTERN.test(botToken)) {
					return yield* makeValidationError(TELEGRAM_MALFORMED_TOKEN_MESSAGE)
				}
				const result = yield* verifyTelegramCredentials(
					botToken,
					chatId,
					runtime.deliveryTimeoutMs(),
				).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
				if (result.status === "invalid") {
					return yield* makeValidationError(result.reason)
				}
			},
		)

		const listTelegramChats: AlertDestinationsServiceApi["listTelegramChats"] = Effect.fn(
			"AlertDestinationsService.listTelegramChats",
		)(function* (permissions, botToken) {
			// Gated for the same reason a chat workspace's channel list is: it reads
			// somebody's chat inventory, and it accepts an arbitrary token, so it
			// must not be a probe any org member can drive.
			yield* requireAlertsPermission(permissions)
			const trimmed = Str.trim(botToken)
			if (!TELEGRAM_BOT_TOKEN_PATTERN.test(trimmed)) {
				return yield* makeValidationError(TELEGRAM_MALFORMED_TOKEN_MESSAGE)
			}
			const result = yield* fetchTelegramChats(trimmed, runtime.deliveryTimeoutMs()).pipe(
				Effect.provideService(HttpClient.HttpClient, httpClient),
			)
			if (result.status === "invalid") return yield* makeValidationError(result.reason)
			return result.chats
		})

		const config = makeAlertDestinationConfig({
			resolveMembers: (orgId, ids) => orgMembers.resolveMembers(orgId, ids),
			getTeam: (orgId, teamId) => linearOAuth.getTeam(orgId, teamId),
			findChannel: (orgId, workspaceId, channelId) =>
				chatAlertPoster.findChannel(orgId, workspaceId, channelId),
			validatePagerDutyKey,
			validateTelegramCredentials,
		})
		const createDestination: AlertDestinationsServiceApi["createDestination"] = Effect.fn(
			"AlertDestinationsService.createDestination",
		)(function* (orgId, userId, permissions, request) {
			yield* requireAlertsPermission(permissions)

			const { publicConfig, secretConfig } = yield* config.create(orgId, request)
			const destinationId = decodeAlertDestinationIdSync(runtime.makeUuid())
			const encryptedSecret = yield* encryptSecret(secretConfig, keyring, { orgId, id: destinationId })
			const timestamp = yield* runtime.now
			const row = {
				id: destinationId,
				orgId,
				name: Str.trim(request.name),
				type: request.type,
				enabled: request.enabled !== false,
				configJson: publicConfig,
				secretCiphertext: encryptedSecret.ciphertext,
				secretIv: encryptedSecret.iv,
				secretTag: encryptedSecret.tag,
				lastTestedAt: null,
				lastTestError: null,
				consecutiveFailures: 0,
				lastFailureAt: null,
				disabledAt: null,
				disabledReason: null,
				createdAt: timestamp,
				updatedAt: timestamp,
				createdBy: userId,
				updatedBy: userId,
			}
			const writeRows = yield* dbExecute((db) =>
				db.run(
					PG.insertInto(AlertDestinations)
						.values(row)
						.returning(() => ({ txid: currentTxid })),
				),
			)
			const txid = readTxid(writeRows)
			const document = destinationDocumentFromRow(row, publicConfig)
			return txid === undefined ? document : new AlertDestinationDocument({ ...document, txid })
		})

		const updateDestination: AlertDestinationsServiceApi["updateDestination"] = Effect.fn(
			"AlertDestinationsService.updateDestination",
		)(function* (orgId, userId, permissions, destinationId, request) {
			yield* requireAlertsPermission(permissions)

			const attempt = (
				attemptsLeft: number,
			): Effect.Effect<
				AlertDestinationDocument,
				| AlertValidationError
				| AlertPersistenceError
				| AlertDestinationNotFoundError
				| AlertDestinationEncryptionError
				| AlertDestinationDecryptionError
				| AlertDestinationStoredConfigInvalidError
				| AlertDestinationDependencyError
			> =>
				Effect.gen(function* () {
					const existing = yield* requireDestinationRow(orgId, destinationId)
					if (existing.type !== request.type) {
						return yield* makeValidationError("Destination type cannot be changed")
					}
					const hydrated = yield* delivery.hydrateDestination(existing)

					const { nextPublicConfig, nextSecretConfig, linearTeamChanged } = yield* config.update(
						orgId,
						destinationId,
						request,
						hydrated,
					)
					const encryptedSecret = yield* encryptSecret(nextSecretConfig, keyring, {
						orgId: existing.orgId,
						id: existing.id,
					})
					const timestamp = yield* runtime.now
					const nextName = normalizeOptionalString(request.name) ?? existing.name
					const nextEnabled = request.enabled === undefined ? existing.enabled : request.enabled
					// An edit that enables (or explicitly toggles) a destination clears
					// the failure state; without this the counter stays at the threshold
					// and the very next terminal failure disables it again immediately.
					// An edit that leaves an already-disabled destination disabled keeps
					// its disabled metadata (such as a concurrent revocation reason).
					const failureState =
						nextEnabled || request.enabled !== undefined
							? ({
									consecutiveFailures: 0,
									lastFailureAt: null,
									disabledAt: null,
									disabledReason: null,
								} as const)
							: {
									consecutiveFailures: existing.consecutiveFailures,
									lastFailureAt: existing.lastFailureAt,
									disabledAt: existing.disabledAt,
									disabledReason: existing.disabledReason,
								}
					const committed = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								// Lock the row `FOR UPDATE` and verify nothing changed since the pre-lock
								// read so concurrent `AlertDestinationRevocation` stripping an ex-member
								// or disabling the destination is never silently reverted.
								const [locked] = yield* db.run(
									PG.from(AlertDestinations)
										.select()
										.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
										.forUpdate()
										.limit(1),
								)
								if (locked === undefined) {
									return yield* new AlertDestinationNotFoundError({
										message: "Alert destination not found",
										destinationId,
									})
								}
								if (hasDestinationRowChanged(existing, locked)) {
									return Option.none()
								}
								const nextUpdatedAt = Num.ReducerMax.combine(
									timestamp,
									Num.increment(locked.updatedAt),
								)
								const rows = yield* db.run(
									PG.update(AlertDestinations)
										.set({
											name: nextName,
											enabled: nextEnabled,
											configJson: nextPublicConfig,
											secretCiphertext: encryptedSecret.ciphertext,
											secretIv: encryptedSecret.iv,
											secretTag: encryptedSecret.tag,
											...failureState,
											updatedAt: nextUpdatedAt,
											updatedBy: userId,
										})
										.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
										.returning(() => ({ txid: currentTxid })),
								)
								if (linearTeamChanged) {
									yield* db.run(
										PG.deleteFrom(AlertLinearIssues).where(($) => [
											$.orgId.eq(orgId),
											$.destinationId.eq(destinationId),
										]),
									)
								}
								return Option.some({ rows, updatedAt: nextUpdatedAt })
							}),
						),
					)
					if (Option.isNone(committed)) {
						if (attemptsLeft <= 1) {
							return yield* new AlertPersistenceError({
								message:
									"The alert destination kept changing while it was being saved. Try again.",
							})
						}
						return yield* attempt(Num.decrement(attemptsLeft))
					}
					const txid = readTxid(committed.value.rows)
					const document = yield* rowToDestinationDocument(
						{
							...existing,
							name: nextName,
							enabled: nextEnabled,
							configJson: nextPublicConfig,
							secretCiphertext: encryptedSecret.ciphertext,
							secretIv: encryptedSecret.iv,
							secretTag: encryptedSecret.tag,
							...failureState,
							updatedAt: committed.value.updatedAt,
							updatedBy: userId,
						},
						nextPublicConfig,
					)
					return txid === undefined ? document : new AlertDestinationDocument({ ...document, txid })
				})

			return yield* attempt(UPDATE_DESTINATION_ATTEMPTS)
		})

		const deleteDestination: AlertDestinationsServiceApi["deleteDestination"] = Effect.fn(
			"AlertDestinationsService.deleteDestination",
		)(function* (orgId, permissions, destinationId) {
			yield* requireAlertsPermission(permissions)
			yield* requireDestinationRow(orgId, destinationId)
			const dependentRules = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertRules)
						.select(($) => ({
							id: $.id,
							name: $.name,
							// Read as untyped jsonb: a corrupt stored value must reach
							// decodeStoredAlertRuleDestinationIds, not fail the row codec.
							destinationIdsJson: PG.undecoded($.destinationIdsJson),
						}))
						// A retired anomaly rule cannot be edited, so it must not hold a destination in place.
						.where(($) => [$.orgId.eq(orgId), $.signalType.neq("anomaly")]),
				),
			)
			const decodedRules = yield* Effect.forEach(dependentRules, (row) =>
				decodeStoredAlertRuleDestinationIds(row.id, row.destinationIdsJson).pipe(
					Effect.map((destinationIds) => ({ row, destinationIds })),
				),
			)
			const referencedByRules = Arr.filter(decodedRules, ({ destinationIds }) =>
				destinationIds.includes(destinationId),
			)
			if (referencedByRules.length > 0) {
				const ruleIds = Arr.map(referencedByRules, ({ row }) => decodeAlertRuleIdSync(row.id))
				const ruleNames = Arr.map(referencedByRules, ({ row }) => row.name)
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by alert rules: ${Arr.join(ruleNames, ", ")}`,
					destinationId,
					ruleIds,
					ruleNames,
				})
			}
			// The scan above is the rich-message UX path; this transaction is the
			// correctness gate. Rule writes validate destinations under the same
			// per-org advisory lock, so re-checking references inside it closes the
			// race where a rule commits a reference between our scan and the delete.
			const deleteResult = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}))`)
						const stillReferenced = yield* db.run(
							PG.from(AlertRules)
								.select("id", "name")
								.where(($) => [
									$.orgId.eq(orgId),
									$.signalType.neq("anomaly"),
									PG.sql
										.cond`${$.destinationIdsJson} @> ${encodeJson([destinationId])}::jsonb`,
								]),
						)
						if (stillReferenced.length > 0) {
							return {
								referencedBy: stillReferenced,
								chainNames: [],
								flowNames: [],
								policyNames: [],
								deleted: [],
							}
						}
						// Chain writes validate their step destinations under the same lock.
						const chains = yield* db.run(
							PG.from(EscalationChains)
								.select("name")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql.cond`${$.stepsJson} @> ${encodeJson([
										{ targets: [{ type: "destination", destinationId }] },
									])}::jsonb`,
								]),
						)
						// A running escalation pages from its own snapshot, so a chain edited or deleted since
						// can still name the destination until the run ends.
						const runs = yield* db.run(
							PG.from(AlertEscalationRuns)
								.select("chainName")
								.where(($) => [
									$.orgId.eq(orgId),
									$.status.in_("active", "acknowledged"),
									PG.sql.cond`${$.stepsJson} @> ${encodeJson([
										{ targets: [{ type: "destination", destinationId }] },
									])}::jsonb`,
								]),
						)
						const usedBy = Arr.dedupe([
							...Arr.map(chains, (chain) => chain.name),
							...Arr.map(runs, (run) => `${run.chainName} (escalating an open incident)`),
						])
						if (usedBy.length > 0) {
							return {
								referencedBy: [],
								chainNames: usedBy,
								flowNames: [],
								policyNames: [],
								deleted: [],
							}
						}
						const flowNames = yield* flowsSendingTo(db, orgId, {
							kind: "notify",
							destination_ids: [destinationId],
						})
						if (flowNames.length > 0) {
							return {
								referencedBy: [],
								chainNames: [],
								flowNames,
								policyNames: [],
								deleted: [],
							}
						}
						// A policy left naming a deleted destination stops notifying and refuses every later save.
						const errorPolicy = yield* db.run(
							PG.from(ErrorNotificationPolicies)
								.select("orgId")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql
										.cond`(${$.destinationIdsJson} @> ${encodeJson([destinationId])}::jsonb
										or ${$.environmentRoutesJson} @> ${encodeJson([{ destinationIds: [destinationId] }])}::jsonb)`,
								]),
						)
						const issuePolicy = yield* db.run(
							PG.from(IssueEscalationPolicies)
								.select("orgId")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql.cond`${$.rulesJson} @> ${encodeJson([
										{ destinationIds: [destinationId] },
									])}::jsonb`,
								]),
						)
						const securityPolicy = yield* db.run(
							PG.from(SecurityFindingPolicies)
								.select("orgId")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql
										.cond`${$.overdueDestinationIds} @> ${encodeJson([destinationId])}::jsonb`,
								]),
						)
						// Its backing rule names them too, but settings can exist before it does.
						const smartAlerts = yield* db.run(
							PG.from(SmartAlertsSettings)
								.select("orgId")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql
										.cond`(${$.pageDestinationIdsJson} @> ${encodeJson([destinationId])}::jsonb
										or ${$.warningDestinationIdsJson} @> ${encodeJson([destinationId])}::jsonb)`,
								]),
						)
						const policyNames = [
							...(errorPolicy.length > 0 ? ["error notifications"] : []),
							...(issuePolicy.length > 0 ? ["issue escalation"] : []),
							...(securityPolicy.length > 0 ? ["security due dates"] : []),
							...(smartAlerts.length > 0 ? ["Maple AI Alerts"] : []),
						]
						if (policyNames.length > 0) {
							return {
								referencedBy: [],
								chainNames: [],
								flowNames: [],
								policyNames,
								deleted: [],
							}
						}
						const deleted = yield* db.run(
							PG.deleteFrom(AlertDestinations)
								.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
								.returning(() => ({ txid: currentTxid })),
						)
						return { referencedBy: [], chainNames: [], flowNames: [], policyNames: [], deleted }
					}),
				),
			)
			if (deleteResult.chainNames.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by escalation chains: ${Arr.join(deleteResult.chainNames, ", ")}`,
					destinationId,
					ruleIds: [],
					ruleNames: [],
				})
			}
			if (deleteResult.flowNames.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by alert flows: ${Arr.join(deleteResult.flowNames, ", ")}`,
					destinationId,
					ruleIds: [],
					ruleNames: [],
				})
			}
			if (deleteResult.policyNames.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by the settings for ${Arr.join(deleteResult.policyNames, ", ")}`,
					destinationId,
					ruleIds: [],
					ruleNames: [],
				})
			}
			if (deleteResult.referencedBy.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by alert rules: ${Arr.join(
						Arr.map(deleteResult.referencedBy, (rule) => rule.name),
						", ",
					)}`,
					destinationId,
					ruleIds: Arr.map(deleteResult.referencedBy, (rule) => decodeAlertRuleIdSync(rule.id)),
					ruleNames: Arr.map(deleteResult.referencedBy, (rule) => rule.name),
				})
			}
			const txid = readTxid(deleteResult.deleted)
			return new AlertDestinationDeleteResponse({
				id: destinationId,
				...Option.match(Option.fromUndefinedOr(txid), {
					onNone: () => undefined,
					onSome: (txid) => ({ txid }),
				}),
			})
		})

		const testDestination: AlertDestinationsServiceApi["testDestination"] = Effect.fn(
			"AlertDestinationsService.testDestination",
		)(function* (orgId, _userId, permissions, destinationId) {
			yield* requireAlertsPermission(permissions)
			const row = yield* requireDestinationRow(orgId, destinationId)
			const sent = yield* delivery
				.sendImmediateNotification(row, {
					// One key per press: a provider deduping on it would swallow a repeated test.
					deliveryKey: `${orgId}:${destinationId}:test:${runtime.makeUuid()}`,
					ruleId: decodeAlertRuleIdSync(runtime.makeUuid()),
					ruleName: "Test alert",
					groupKey: null,
					signalType: "throughput",
					severity: "warning",
					comparator: "lt",
					threshold: 1,
					thresholdUpper: null,
					windowMinutes: 5,
					eventType: "test",
					incidentId: null,
					incidentStatus: "resolved",
					dedupeKey: `${orgId}:${destinationId}:test`,
					value: 0,
					sampleCount: 0,
					linkUrl: delivery.composeLinkUrl(null),
					sentAtMs: yield* runtime.now,
				})
				.pipe(
					Effect.tapError((error) =>
						markDestinationTest(
							orgId,
							destinationId,
							error instanceof Error ? error.message : "Destination test failed",
						),
					),
				)
			yield* markDestinationTest(orgId, destinationId, null)
			return new AlertDestinationTestResponse({
				success: true,
				// A Linear test opens no issue, and a chat workspace with alerts off posts nothing:
				// either way "sent" would be untrue, so the transport's own words are the answer.
				message:
					row.type === "linear" || (row.type === "chat" && sent.providerReference === null)
						? sent.providerMessage
						: "Test notification sent",
			})
		})

		return {
			listDestinations,
			createDestination,
			updateDestination,
			deleteDestination,
			listTelegramChats,
			testDestination,
		} satisfies AlertDestinationsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				AlertDestinationDelivery.layer,
				ChatAlertPoster.layer,
				LinearOAuthService.layer,
				OrgMembersService.layer,
			),
		),
	)
}
