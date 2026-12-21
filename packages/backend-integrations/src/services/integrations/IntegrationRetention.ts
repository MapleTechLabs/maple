import { Context, Effect, Layer } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { prunePlanetScaleEvents } from "./planetscale-event-retention"
import { pruneScrapeChecks } from "./scrape-check-retention"
import { VcsWebhookDedupeService } from "@maple/backend-vcs/VcsWebhookDedupeService"

/** Run the hourly integration sweeps on the tick's one connection. A failed sweep cannot skip the next. */
export class IntegrationRetention extends Context.Service<IntegrationRetention>()(
	"@maple/backend/services/integrations/IntegrationRetention",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dedupe = yield* VcsWebhookDedupeService
			const run = Effect.all(
				[pruneScrapeChecks(database), prunePlanetScaleEvents(database), dedupe.pruneExpired],
				{ mode: "result", discard: true, concurrency: 1 },
			)
			return { run }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(VcsWebhookDedupeService.layer))
}

export const runIntegrationRetention = IntegrationRetention.use((retention) => retention.run)
