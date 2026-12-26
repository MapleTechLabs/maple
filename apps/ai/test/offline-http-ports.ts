/** Offline graph fixtures. Every external operation fails rather than reaching a real service. */
import { Effect, Layer, Option } from "effect"
import { fakeChatSessionsLayer } from "@maple/backend-testing/chat-sessions-fake"
import { PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { envPorts } from "@maple/backend-platform/env-ports"
import {
	AuditEventsQueueProducer,
	DataSourceDevelopmentCallLimit,
	DataSourceProductionCallLimit,
	DataSourceSqlQueryLimit,
	MapleDbConnection,
	McpToolsRateLimit,
} from "@maple/backend-platform/bindings"
import { WorkersAiGateway } from "@maple/ai-platform/workers-ai-http-client"

const rejectIO = () => Effect.die("Unexpected external I/O in an offline graph")

/** The offline ports over exactly `env`. */
export const offlinePortsOver = (env: Record<string, unknown>) =>
	Layer.mergeAll(
		Layer.succeed(WorkersAiGateway, Option.none()),
		Layer.succeed(McpToolsRateLimit, { limit: rejectIO }),
		Layer.succeed(DataSourceProductionCallLimit, { limit: rejectIO }),
		Layer.succeed(DataSourceDevelopmentCallLimit, { limit: rejectIO }),
		Layer.succeed(DataSourceSqlQueryLimit, { limit: rejectIO }),
		Layer.succeed(AuditEventsQueueProducer, { sendBatch: rejectIO }),
		Layer.succeed(PollersClusterWake, { trigger: rejectIO }),
		Layer.succeed(MapleDbConnection, Option.none()),
		fakeChatSessionsLayer(() => ({})),
		envPorts(env),
	)

export const offlinePorts = offlinePortsOver({
	TINYBIRD_HOST: "https://warehouse.invalid",
	TINYBIRD_TOKEN: "offline",
	MAPLE_ROOT_PASSWORD: "offline-benchmark-only",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
})
