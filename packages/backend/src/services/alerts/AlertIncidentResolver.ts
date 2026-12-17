import { Context, Effect, Layer } from "effect"
import { AlertIncidentLifecycle, type AlertIncidentLifecycleApi } from "./AlertIncidentLifecycle"

export interface AlertIncidentResolverApi {
	/** Resolves an open incident by hand and queues its all-clear with the resolve. */
	readonly resolve: AlertIncidentLifecycleApi["resolveIncident"]
}

/**
 * Resolving an incident by hand, as a capability of its own: the incident routes hold this and
 * the read services, not the whole evaluation and dispatch service.
 */
export class AlertIncidentResolver extends Context.Service<AlertIncidentResolver, AlertIncidentResolverApi>()(
	"@maple/backend/services/alerts/AlertIncidentResolver",
	{
		make: Effect.map(AlertIncidentLifecycle, (lifecycle): AlertIncidentResolverApi => ({
			resolve: lifecycle.resolveIncident,
		})),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AlertIncidentLifecycle.layer))
}
