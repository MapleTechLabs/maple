/**
 * The provider → message seam.
 *
 * Before this existed, the six providers were inline arms of one `Match` inside
 * `dispatchDelivery`, each re-deriving the same boilerplate: build a body,
 * time the fetch, check `!response.ok`, read the body, hand-concatenate
 * `"<Provider> delivery failed with <status>: <detail>"`. That sentence was
 * written out five separate times, and no arm had a span, so the outbound calls
 * to PagerDuty/Discord were invisible.
 *
 * Here each provider declares only what is genuinely provider-specific, and
 * `runHttpTransport` owns everything shared: the spans, the timeout, the SSRF
 * guard, the error construction and the metrics.
 *
 * `render` is deliberately PURE — no Effect, no fetch, no Clock. That is what
 * makes a provider assertable as `render(input) → HttpRequestSpec` with no stub
 * of any kind, which is why the four unverified providers were expensive to
 * cover before and are cheap now.
 */
import type { ChatBlock } from "@maple/chat-platform"
import type { EmailBrand } from "@maple/email/brand"
import type {
	AlertDeliveryFailure,
	AlertDestinationId,
	AlertDestinationType,
	ChatWorkspaceId,
	LinearFeatureSwitches,
	OrgId,
} from "@maple/domain/http"
import type { Effect, Result, Schema } from "effect"
import type { DestinationSecretConfig } from "../AlertDestinationHydration"
import type { DispatchContext, DispatchResult } from "./context"

/** Everything a transport is given. Assembled once by the runner. */
export interface RenderInput<Config> {
	/** Narrowed secret config — a transport never re-discriminates on `type`. */
	readonly config: Config
	readonly context: DispatchContext
	readonly linkUrl: string
	/** The org's product, as its links read ("Open in Maple"). */
	readonly productName: string
	/** The alert rule's page. No button links it; PagerDuty's `custom_details` carry it. */
	readonly chatUrl: string
	/**
	 * The canonical wire payload. `webhook` ships it verbatim and HMAC-signs it,
	 * so it is a customer-facing contract, not an internal detail.
	 */
	readonly payloadJson: string
	/**
	 * The rule's custom template resolved for THIS destination type, or null
	 * when it has none (the transport then uses its hardcoded format). Resolved
	 * once by the runner instead of by six separate per-arm calls.
	 */
	readonly templated: ResolvedTitleBody | null
}

export interface ResolvedTitleBody {
	readonly title: string
	readonly body: string
}

/** What a transport wants sent. Pure data. */
export interface HttpRequestSpec {
	readonly url: string
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
	/**
	 * `true` → route through the SSRF `guard` client, because the host came
	 * from user configuration. `false` → the plain client, because the host
	 * is a compile-time vendor constant and there is nothing to validate.
	 */
	readonly guarded: boolean
	/**
	 * `true` when the URL path itself carries a credential: Discord
	 * webhook URLs embed their delivery token in the path. The runner then
	 * annotates `server.address` only, never `url.path`.
	 *
	 * Declared rather than inferred from `guarded`: the two coincide today and
	 * a future provider could easily break that.
	 */
	readonly sensitivePath: boolean
}

/** What the provider said on success. */
export interface ProviderAck {
	readonly providerMessage: string
	readonly providerReference: string | null
}

export interface HttpTransport<Config> {
	readonly kind: "http"
	readonly type: AlertDestinationType
	/** Span `peer.service` — this is what draws the provider on the service map. */
	readonly peerService: string
	/** The noun in generated error messages: "Discord delivery failed with 500". */
	readonly providerLabel: string
	/** PURE. The unit-testable heart of each provider. */
	readonly render: (input: RenderInput<Config>) => HttpRequestSpec
	/**
	 * PURE. Requests sent after `render`'s succeeds, in order; any non-2xx fails
	 * the delivery like the primary would. The paging providers (`pagerduty`,
	 * `incident-io`) implement this, to close the alert a rule's other severity
	 * opened. They must be idempotent: a retry sends the primary and every
	 * follow-up again.
	 */
	readonly followUps?: (input: RenderInput<Config>) => ReadonlyArray<HttpRequestSpec>
	/**
	 * PURE. Give a non-2xx a better message than the generic one. Return null to
	 * fall through to the runner's default.
	 */
	readonly describeStatus?: (status: number) => string | null
	/**
	 * PURE. For a provider that answers 200 and reports failure in the body.
	 * Only `telegram` implements this — the Bot API returns `{ ok: false }`
	 * with HTTP 200, so the body is the source of truth, not the status.
	 */
	readonly interpret?: (
		input: RenderInput<Config>,
		rawBody: string,
	) => Result.Result<ProviderAck, AlertDeliveryFailure>
	/** PURE. The success shape when `interpret` is absent. */
	readonly ack: (input: RenderInput<Config>) => ProviderAck
}

/**
 * A provider that is not an HTTP request at all. `email` fans out over
 * workspace members through the platform email channel, and its partial-success
 * case is a *success* with a degraded message — there is no per-member attempt
 * state, so retrying would re-mail the members who already received it. `chat`
 * posts through a chat connector's own transport, which owns its HTTP.
 */
export interface EffectTransport<Config> {
	readonly kind: "effect"
	readonly type: AlertDestinationType
	readonly peerService: string
	readonly providerLabel: string
	readonly send: (
		input: RenderInput<Config>,
		deps: EffectTransportDeps,
	) => Effect.Effect<DispatchResult, AlertDeliveryFailure>
}

/** One alert, addressed to a channel in one of the org's linked chat workspaces. */
export interface ChatAlertPost {
	readonly timeoutMs?: number
	readonly orgId: OrgId
	/** The `chat_workspaces` row id, not the platform's. */
	readonly workspaceId: ChatWorkspaceId
	readonly channelId: string
	readonly blocks: ReadonlyArray<ChatBlock>
}

/** What the connector answered: who posted it, and the message it made. */
export interface ChatAlertPosted {
	readonly connectorName: string
	/** Null when the workspace has alert notifications switched off: nothing was posted. */
	readonly messageId: string | null
}

/** The Linear issue an alert thread keeps (`alert_linear_issues`). */
export interface LinearThread {
	readonly orgId: OrgId
	readonly destinationId: AlertDestinationId
	readonly threadKey: string
	readonly linearTeamId: string
	readonly linearIssueId: string
	readonly linearIdentifier: string
	readonly linearUrl: string
	/** The incident behind the thread's latest trigger; error-issue notifications carry none. */
	readonly incidentId: string | null
}

export interface LinearOperation {
	readonly name: string
	readonly document: string
	readonly variables: Record<string, unknown>
}

/** The org's Linear workspace, and where each alert thread's issue is remembered. */
export interface LinearDeliveryPort {
	/**
	 * Run one GraphQL operation with the org's token and decode `data`. Null only when an option
	 * allows it: an entity that is gone or hidden from Maple, or a create whose id already exists.
	 */
	readonly request: <A>(
		orgId: OrgId,
		operation: LinearOperation,
		schema: Schema.Decoder<A>,
		options?: {
			readonly missingIsNull?: boolean
			/** Also null for FORBIDDEN: only reads, where a hidden entity is as good as gone. */
			readonly hiddenIsNull?: boolean
			readonly duplicateIsSuccess?: boolean
		},
	) => Effect.Effect<A | null, AlertDeliveryFailure>
	readonly findThread: (
		orgId: OrgId,
		destinationId: AlertDestinationId,
		threadKey: string,
	) => Effect.Effect<LinearThread | null, AlertDeliveryFailure>
	readonly saveThread: (thread: LinearThread) => Effect.Effect<void, AlertDeliveryFailure>
	/** The org's Linear switches (`INTEGRATION_FEATURES.linear`); all on until changed. */
	readonly features: (orgId: OrgId) => Effect.Effect<LinearFeatureSwitches, AlertDeliveryFailure>
}

/**
 * Bounds one outbound send step by the delivery's claim: the step does not start, or is interrupted,
 * once the worker can no longer be sure it still holds the row. The identity outside a claimed delivery.
 */
export type WithinLease = <A, R>(
	effect: Effect.Effect<A, AlertDeliveryFailure, R>,
) => Effect.Effect<A, AlertDeliveryFailure, R>

export interface EffectTransportDeps {
	/** The org's product, for what an email is branded as; Maple when absent. */
	readonly brand?: EmailBrand
	readonly sendEmail: (
		to: string,
		subject: string,
		html: string,
	) => Effect.Effect<void, AlertDeliveryFailure>
	/**
	 * Posts through the workspace's connector. Resolves the workspace by id AND org, so a
	 * destination can only ever reach a workspace its own org linked.
	 */
	readonly postChatAlert: (post: ChatAlertPost) => Effect.Effect<ChatAlertPosted, AlertDeliveryFailure>
	readonly linear: LinearDeliveryPort
}

/** Narrows the secret-config union to the member a given destination type carries. */
export type SecretConfigOf<T extends DestinationSecretConfig["type"]> = Extract<
	DestinationSecretConfig,
	{ type: T }
>
