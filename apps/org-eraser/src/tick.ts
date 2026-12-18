/**
 * Per-invocation runtime for org erasure Effect Cluster activities and hourly reconciliation.
 * Imported lazily on the first wake so the service graph stays off Worker startup.
 */
import type * as Cloudflare from "@alchemy.run/cloudflare"
import { ReplayBlobEraser, SourceMapEraser } from "@maple/backend/platform/bindings"
import { type ChatSessionNamespace, layerChatSessions } from "@maple/backend/platform/chat-sessions"
import { DatabasePgLive } from "@maple/backend/platform/DatabasePgLive"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import {
	listPendingErasureOrgs,
	runOrgErasures,
	runOrgErasureStep,
} from "@maple/backend/services/org/org-erasure"
import { WarehouseDeleteClient } from "@maple/backend/services/warehouse/WarehouseDeleteClient"
import { WarehouseDeleteToken } from "@maple/infra/secrets"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import { OrgId } from "@maple/primitives"
import { Effect, Layer, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { prefixEraser } from "./replay-eraser.ts"

const decodeOrgId = Schema.decodeUnknownOption(OrgId)

const erasurePorts = (
	env: Record<string, unknown>,
	chatSessions: ChatSessionNamespace,
	replayBlobs: Cloudflare.R2.ReadWriteBucketClient,
	sourceMaps: Cloudflare.R2.ReadWriteBucketClient,
) => {
	const config = workerEnvLayer(env)
	const connection = layerMapleDbConnection(env)
	return Layer.mergeAll(
		DatabasePgLive.pipe(Layer.provide(connection)),
		connection,
		layerChatSessions(chatSessions, env),
		Layer.succeed(ReplayBlobEraser, prefixEraser(replayBlobs)),
		Layer.succeed(SourceMapEraser, prefixEraser(sourceMaps)),
		WarehouseDeleteClient.layer.pipe(
			Layer.provide([WarehouseDeleteToken.layer, FetchHttpClient.layer]),
			Layer.provide(config),
		),
	)
}

export const runTick = (
	env: Record<string, unknown>,
	chatSessions: ChatSessionNamespace,
	replayBlobs: Cloudflare.R2.ReadWriteBucketClient,
	sourceMaps: Cloudflare.R2.ReadWriteBucketClient,
) =>
	withPgConnectionScope(runOrgErasures).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- invocation boundary
		Effect.provide(erasurePorts(env, chatSessions, replayBlobs, sourceMaps)),
	)

export const runOrgStep = (
	env: Record<string, unknown>,
	chatSessions: ChatSessionNamespace,
	replayBlobs: Cloudflare.R2.ReadWriteBucketClient,
	sourceMaps: Cloudflare.R2.ReadWriteBucketClient,
	orgIdRaw: string,
) => {
	const orgId = decodeOrgId(orgIdRaw)
	if (Option.isNone(orgId)) return Effect.succeed({ nextAtMs: null })
	return withPgConnectionScope(runOrgErasureStep(orgId.value)).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- workflow activity boundary
		Effect.provide(erasurePorts(env, chatSessions, replayBlobs, sourceMaps)),
	)
}

export const listPendingOrgs = (
	env: Record<string, unknown>,
	chatSessions: ChatSessionNamespace,
	replayBlobs: Cloudflare.R2.ReadWriteBucketClient,
	sourceMaps: Cloudflare.R2.ReadWriteBucketClient,
) =>
	withPgConnectionScope(listPendingErasureOrgs).pipe(
		// oxlint-disable-next-line effecttsgo/strict-effect-provide -- reconcile invocation boundary
		Effect.provide(erasurePorts(env, chatSessions, replayBlobs, sourceMaps)),
	)
