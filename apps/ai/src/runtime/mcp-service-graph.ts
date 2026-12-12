import { Layer } from "effect"
import { AiCredits } from "@maple/backend/services/billing/AiCredits"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { McpServicesLive } from "./mcp-tool-graph"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { Env } from "@maple/backend/platform/Env"
import { GithubAppClientSecret, GithubAppPrivateKey, GithubAppWebhookSecret } from "@maple/infra/secrets"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { OrgOpenRouterKeyService } from "@maple/backend/services/org/OrgOpenRouterKeyService"
import { OrgModelProviderService } from "@maple/backend/services/org/OrgModelProviderService"
import { PrReviewService } from "@maple/backend/services/pr-review/PrReviewService"
import { PrReviewConversationService } from "@maple/backend/services/pr-review/PrReviewConversationService"

/**
 * What applying a proposal somebody approved from a chat platform needs, and nothing else.
 *
 * Its own export rather than three lines at the call site: the two services beyond the executor
 * are both there to answer "who is this change being made by" — the connector's agent actor when
 * nobody can be named, and the linked user's current org roles when somebody can. A third one
 * added to that question belongs here.
 *
 * No model layers: `McpToolRuntimeRequirements` has no model member, so no approval-gated tool can
 * reach one.
 */
export const ChatApplyServicesLive = Layer.mergeAll(
	McpServicesLive,
	ErrorActorsService.layer,
	OrgMembershipService.layer,
).pipe(Layer.provide(Layer.mergeAll(Env.layer, EdgeCacheServiceLive)))

/** The GitHub App's secrets, for the reviews' reads of the repository. */
const GithubAppSecretsLive = Layer.mergeAll(
	GithubAppPrivateKey.layer,
	GithubAppClientSecret.layer,
	GithubAppWebhookSecret.layer,
)

/** What a chat turn's runtime needs beyond the tools: the two completion tools' services. */
export const InvestigationServicesLive = Layer.mergeAll(
	McpServicesLive,
	// The turn resolves its own actor before the run: a connector turn acts as the linked Maple
	// user under their current roles, or as the connector's agent when nobody is linked.
	ErrorActorsService.layer,
	OrgMembershipService.layer.pipe(Layer.provide(Layer.mergeAll(Env.layer, EdgeCacheServiceLive))),
	InvestigationService.layer.pipe(Layer.provide(Env.layer)),
	// The review reads production telemetry through the warehouse, which caches at the edge.
	PrReviewService.layer.pipe(
		Layer.provide(Layer.mergeAll(Env.layer, GithubAppSecretsLive, EdgeCacheServiceLive)),
	),
	PrReviewConversationService.layer.pipe(
		Layer.provide(Layer.mergeAll(Env.layer, GithubAppSecretsLive, EdgeCacheServiceLive)),
	),
	// The org's own OpenRouter key, when it holds the add-on; the add-on check reads the cached customer.
	OrgOpenRouterKeyService.layer.pipe(Layer.provide(Layer.mergeAll(Env.layer, EdgeCacheServiceLive))),
	OrgModelProviderService.layer.pipe(Layer.provide(Layer.mergeAll(Env.layer, EdgeCacheServiceLive))),
	// Which org pays for the turn: a member org's AI credits are its billing org's.
	BillingCustomerResolver.layer.pipe(Layer.provide(EdgeCacheServiceLive)),
	// Whether the paying org may spend AI credits on the turn at all, checked before the model runs.
	AiCredits.layer.pipe(Layer.provide(Layer.mergeAll(Env.layer, EdgeCacheServiceLive))),
)
