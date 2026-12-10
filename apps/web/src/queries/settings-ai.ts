// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AI tab's reads: the org's OpenRouter key standing and its auto-triage settings. */
import { Query } from "effect/ui"
import {
	AiTriageSettingsDocument,
	ModelProviderDocument,
	OpenRouterKeyDocument,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"

/** A key saved, removed or the add-on attached: the standing reads again. */
export const OpenRouterKeyTag = Query.Tag("openRouterKey")
/** The org's own endpoint, saved or cleared: the row reads again. */
export const ModelProviderTag = Query.Tag("modelProvider")
/** Auto-triage turned on or off, or its ceilings saved. */
export const AiTriageTag = Query.Tag("aiTriageSettings")

export class ReadOpenRouterKey extends Query.Service<ReadOpenRouterKey>()("maple/ReadOpenRouterKey", {
	args: { orgId: Schema.String },
	success: OpenRouterKeyDocument,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OpenRouterKeyTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.openRouterKey.get(), toLoadFailure),
		),
	)
}

export class ReadAiTriageSettings extends Query.Service<ReadAiTriageSettings>()(
	"maple/ReadAiTriageSettings",
	{
		args: { orgId: Schema.String },
		success: AiTriageSettingsDocument,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AiTriageTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.aiTriage.getSettings(), toLoadFailure),
		),
	)
}

export class ReadModelProvider extends Query.Service<ReadModelProvider>()("maple/ReadModelProvider", {
	args: { orgId: Schema.String },
	success: ModelProviderDocument,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ModelProviderTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.modelProvider.get(), toLoadFailure),
		),
	)
}
