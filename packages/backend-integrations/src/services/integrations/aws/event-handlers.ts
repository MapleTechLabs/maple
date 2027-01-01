import type { IntegrationsPersistenceError } from "@maple/domain/http"
import type { AwsAccountId, AwsConnectionId, OrgId, SourceId } from "@maple/primitives"
import { Context, Effect, Layer, Schema } from "effect"

/** The connection an event's key was accepted for. */
export interface AwsEventConnection {
	readonly connectionId: AwsConnectionId
	readonly orgId: OrgId
	readonly accountId: AwsAccountId
	/** The source its telemetry is sent as; null for a connection not linked to one yet. */
	readonly sourceId: SourceId | null
}

/** An event as EventBridge sends every one; its module reads `detail`. */
export const AwsEvent = Schema.Struct({
	/** The same for every delivery of one event. */
	id: Schema.optionalKey(Schema.String),
	source: Schema.String,
	"detail-type": Schema.String,
	account: Schema.optionalKey(Schema.String),
	region: Schema.optionalKey(Schema.String),
	time: Schema.optionalKey(Schema.String),
	/** The ARNs the event is about. */
	resources: Schema.optionalKey(Schema.Array(Schema.String)),
	detail: Schema.optionalKey(Schema.Unknown),
})
export type AwsEvent = typeof AwsEvent.Type

/** What an event did. `ignored` is acknowledged, so AWS does not retry it. */
export type AwsEventReceipt =
	| { readonly outcome: "stored" }
	| { readonly outcome: "ignored"; readonly reason: string }

export const AWS_EVENT_STORED: AwsEventReceipt = { outcome: "stored" }
export const ignoredAwsEvent = (reason: string): AwsEventReceipt => ({ outcome: "ignored", reason })

/** Reads one of its module's events. A failure is retried by AWS. */
export type AwsEventHandler = (
	connection: AwsEventConnection,
	event: AwsEvent,
	receivedAt: number,
) => Effect.Effect<AwsEventReceipt, IntegrationsPersistenceError>

/**
 * The security module's handler. Implemented by `services/cloud-security` so integrations stay
 * below security.
 */
export class AwsSecurityEventHandler extends Context.Service<
	AwsSecurityEventHandler,
	{ readonly handle: AwsEventHandler }
>()("@maple/backend/services/integrations/AwsSecurityEventHandler") {
	static readonly noop = Layer.succeed(this, {
		handle: () => Effect.succeed(ignoredAwsEvent("no_handler")),
	})
}
