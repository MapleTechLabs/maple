/**
 * Every route the AI Worker serves except `/mcp`, as one layer. `/mcp` is its
 * own graph (`./mcp-http-graph`), so a cold `/mcp` request never loads these.
 *
 * Several surfaces, and they are deliberately different shapes:
 *
 *   - `/api/chat/sessions/*`: the transport for an investigation's follow-up
 *     conversation, raw because `HttpApi` cannot model an open `text/event-stream`.
 *   - `/internal/chat/apply` — a typed `HttpApi` group, because deciding an
 *     approval-gated proposal is an ordinary request/response with a schema
 *     worth pinning.
 *   - `/internal/mcp/tools`: the public tool catalog for Settings > MCP, typed and
 *     served here because the registry lives in this Worker.
 *   - `/internal/cancellation-review/read`: the model's read of a plan
 *     cancellation, asked by api's cancellation review over the same binding.
 *   - `/api/security-audit/*`: the scheduled security audit's writes and settings, typed and
 *     served here because the Workflow that runs them is hosted in this Worker. Its reads are
 *     api's (`SecurityAuditReadsApiGroup`), which stays warm.
 *   - `/internal/triage/classify` — the decision model behind the investigation
 *     gate, typed for the same reason. Reached only over a service binding: api
 *     does not forward it, and the callers are the Workers that open incidents.
 *
 * The api still owns the hostname and forwards the public ones here over a
 * service binding.
 */
import { MapleAiApi } from "@maple/domain/http"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { HttpChatLive } from "../routes/internal/chat.http"
import { HttpTriageLive } from "../routes/internal/triage.http"
import {
	CancellationModelLive,
	HttpCancellationReviewLive,
} from "../routes/internal/cancellation-review.http"
import { HttpMcpToolsLive } from "../routes/internal/mcp-tools.http"
import { layerDecisionModelFromConfig } from "@maple/ai-platform/llm"
import { WorkersAiGateway } from "@maple/ai-platform/workers-ai-http-client"
import { ChatSessionsRouter } from "../routes/chat-sessions.http"
import { API_CORS_OPTIONS } from "@maple/backend-platform/http/api-cors"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { rawRoutes } from "@maple/backend-platform/http/raw-routes"
import type { AiPortsLayer } from "../worker/bindings"

const RawRoutes = rawRoutes<Layer.Success<AiPortsLayer>>()(ChatSessionsRouter)

/**
 * The decision model the triage route asks, built once per isolate from the
 * Worker's config: the same layers the investigation turn builds per turn in
 * `turn-runner.ts`, on the same AI Gateway binding.
 */
const DecisionModelLive = Layer.unwrap(Effect.map(WorkersAiGateway, layerDecisionModelFromConfig))

const AiInternalRoutes = HttpApiBuilder.layer(MapleAiApi).pipe(
	Layer.provide(HttpChatLive),
	Layer.provide(HttpMcpToolsLive),
	Layer.provide(HttpTriageLive.pipe(Layer.provide(DecisionModelLive))),
	Layer.provide(HttpCancellationReviewLive.pipe(Layer.provide(CancellationModelLive))),
	Layer.provide(ApiErrorBoundaryLive),
)

export const AllRoutes = Layer.mergeAll(AiInternalRoutes, RawRoutes).pipe(
	Layer.provideMerge(HttpRouter.cors(API_CORS_OPTIONS)),
)
