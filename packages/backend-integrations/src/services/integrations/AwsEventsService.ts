import { timingSafeEqual } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AwsConnections } from "@maple/db/tables"
import { IntegrationsPersistenceError } from "@maple/domain/http"
import { AwsConnectionId, type AwsModule } from "@maple/primitives"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { ingestKeyLookupHmacKey } from "@maple/backend-platform/Crypto"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import {
	AwsEvent,
	type AwsEventConnection,
	type AwsEventHandler,
	type AwsEventReceipt,
	AwsSecurityEventHandler,
	ignoredAwsEvent,
} from "./aws/event-handlers"
import { AwsDeployEventHandler } from "./aws/AwsDeployEventHandler"
import { type AwsEventModule, awsEventModuleOf } from "./aws/events"
import { awsEventsKey } from "./aws/events-key"

// The events EventBridge delivers from a connection's account, through the API destination its
// setup deploys. The delivery carries the connection's events key; the event goes to the handler of
// the module it belongs to (`aws/events.ts`).

/** Why a delivery was refused. `bad_key` and `unknown_connection` are never retried by AWS. */
export class AwsEventRejected extends Schema.TaggedError<AwsEventRejected>()(
	"@maple/backend/integrations/AwsEventRejected",
	{
		message: Schema.String,
		reason: Schema.Literals(["unknown_connection", "bad_key", "malformed"]),
	},
) {}

/** The connection a delivery's key was accepted for. */
export interface AwsEventSender extends AwsEventConnection {
	readonly modules: ReadonlyArray<AwsModule>
	readonly verifiedAt: number | null
}

export interface AwsEventsServiceApi {
	/** Whose delivery this is, from its path and key alone: nothing of the body is needed yet. */
	readonly authenticate: (
		rawConnectionId: string,
		presentedKey: string | undefined,
	) => Effect.Effect<AwsEventSender, AwsEventRejected | IntegrationsPersistenceError>
	/** Hands an authenticated delivery's event to its module. */
	readonly accept: (
		sender: AwsEventSender,
		body: string,
	) => Effect.Effect<AwsEventReceipt, AwsEventRejected | IntegrationsPersistenceError>
}

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"AWS events are unavailable",
)

const decodeConnectionId = Schema.decodeUnknownOption(AwsConnectionId)
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const decodeEvent = Schema.decodeUnknownOption(AwsEvent)

const sameKey = (presented: string, expected: string) => {
	const a = Buffer.from(presented, "utf8")
	const b = Buffer.from(expected, "utf8")
	// `timingSafeEqual` throws on a length mismatch; the length of a derived key is not a secret.
	return a.length === b.length && timingSafeEqual(a, b)
}

/** A connection's salt; null for one made before salts, and for one that is gone. */
const saltOf = (row: Option.Option<{ readonly eventsKeySalt: string | null }>) =>
	Option.getOrNull(Option.flatMapNullishOr(row, (found) => found.eventsKeySalt))

const unknownConnection = () =>
	new AwsEventRejected({ message: "Unknown events endpoint", reason: "unknown_connection" })
const badKey = () => new AwsEventRejected({ message: "Invalid events key", reason: "bad_key" })

export class AwsEventsService extends Context.Service<AwsEventsService, AwsEventsServiceApi>()(
	"@maple/backend/services/AwsEventsService",
	{
		make: Effect.gen(function* () {
			const lookupKey = yield* CredentialLookupKey
			const database = yield* Database
			const security = yield* AwsSecurityEventHandler
			const deploys = yield* AwsDeployEventHandler
			const handlers = {
				security: security.handle,
				deploys: deploys.handle,
			} satisfies Record<AwsEventModule, AwsEventHandler>
			const dbExecute = makeDbExecute(database, "AwsEventsService", toPersistenceError)
			const persistence = (message: string) => new IntegrationsPersistenceError({ message })

			const connectionRow = (connectionId: AwsConnectionId) =>
				Effect.map(
					dbExecute((db) =>
						db.run(
							PG.from(AwsConnections)
								.select(($) => ({
									orgId: $.orgId,
									accountId: $.accountId,
									sourceId: $.sourceId,
									modules: $.modules,
									verifiedAt: $.verifiedAt,
									eventsKeySalt: $.eventsKeySalt,
								}))
								.where(($) => [$.id.eq(connectionId)])
								.limit(1),
						),
					),
					Arr.head,
				)

			const keyOf = (connectionId: AwsConnectionId, salt: string | null) =>
				Effect.map(ingestKeyLookupHmacKey(lookupKey, persistence), (hmacKey) =>
					awsEventsKey(hmacKey, connectionId, salt),
				)

			const authenticate = Effect.fn("AwsEventsService.authenticate")(function* (
				rawConnectionId: string,
				presentedKey: string | undefined,
			) {
				const connectionId = decodeConnectionId(rawConnectionId)
				if (Option.isNone(connectionId)) return yield* unknownConnection()
				yield* Effect.annotateCurrentSpan("maple.aws.connection_id", connectionId.value)
				// A delivery without a key costs no database read.
				if (presentedKey === undefined) return yield* badKey()
				const row = yield* connectionRow(connectionId.value)
				// A connection that is gone is checked against the key its id alone gives, so a wrong
				// key learns nothing about which connections exist.
				const expected = yield* keyOf(connectionId.value, saltOf(row))
				if (!sameKey(presentedKey, expected)) return yield* badKey()
				if (Option.isNone(row)) return yield* unknownConnection()
				yield* Effect.annotateCurrentSpan("orgId", row.value.orgId)
				return {
					connectionId: connectionId.value,
					orgId: row.value.orgId,
					accountId: row.value.accountId,
					sourceId: row.value.sourceId,
					modules: row.value.modules,
					verifiedAt: row.value.verifiedAt,
				} satisfies AwsEventSender
			})

			const accept = Effect.fn("AwsEventsService.accept")(function* (
				sender: AwsEventSender,
				body: string,
			) {
				const { connectionId, orgId } = sender
				yield* Effect.annotateCurrentSpan({ "maple.aws.connection_id": connectionId, orgId })
				// Until a check has assumed the role, the account is not known to be the customer's.
				if (sender.verifiedAt === null) return ignoredAwsEvent("not_verified")
				const json = decodeJson(body)
				if (Option.isNone(json)) {
					return yield* new AwsEventRejected({ message: "Malformed event", reason: "malformed" })
				}
				const event = decodeEvent(json.value)
				if (Option.isNone(event)) return ignoredAwsEvent("not_an_event")
				const { source, "detail-type": detailType } = event.value
				const module = awsEventModuleOf(source, detailType)
				if (Option.isNone(module)) return ignoredAwsEvent("unread_event")
				yield* Effect.annotateCurrentSpan({
					"maple.aws.module": module.value,
					"maple.aws_events.source": source,
					"maple.aws_events.detail_type": detailType,
				})
				// A stack left deployed after the module was turned off: acknowledged, not kept.
				if (!Arr.contains(sender.modules, module.value)) return ignoredAwsEvent("module_off")
				const receivedAt = yield* Clock.currentTimeMillis
				return yield* handlers[module.value](sender, event.value, receivedAt)
			})

			return { authenticate, accept } satisfies AwsEventsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AwsDeployEventHandler.layer))
}
