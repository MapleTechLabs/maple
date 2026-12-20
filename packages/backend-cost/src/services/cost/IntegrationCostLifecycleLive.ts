import { Layer } from "effect"
import { IntegrationCostLifecycle } from "@maple/backend-integrations/integration-lifecycle-hooks"
import { reconcileAwsCostSources } from "./aws-cost-sources"
import {
	releasePlanetScaleCostSources,
	removePlanetScaleCostSources,
	removePlanetScaleCostSourcesOfOthers,
} from "./planetscale-cost-sources"
import { releaseVercelCostSources, removeVercelCostSources } from "./vercel-cost-sources"

export const IntegrationCostLifecycleLive = Layer.succeed(IntegrationCostLifecycle, {
	reconcileAwsCostSources: (db, now, orgId) => reconcileAwsCostSources(db, now, orgId),
	removeVercelCostSources: (db, orgId) => removeVercelCostSources(db, orgId),
	releaseVercelCostSources: (db, orgId, now) => releaseVercelCostSources(db, orgId, now),
	removePlanetScaleCostSources: (db, orgId) => removePlanetScaleCostSources(db, orgId),
	removePlanetScaleCostSourcesOfOthers: (db, orgId, organization) =>
		removePlanetScaleCostSourcesOfOthers(db, orgId, organization),
	releasePlanetScaleCostSources: (db, orgId, now) => releasePlanetScaleCostSources(db, orgId, now),
})
