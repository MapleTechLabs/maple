import { Layer } from "effect"
import { AnthropicCostConnectionService } from "./services/cost/AnthropicCostConnectionService"
import { CloudflareCostConnectionService } from "./services/cost/CloudflareCostConnectionService"
import { CostBudgetsService } from "./services/cost/CostBudgetsService"
import { CostServiceLinksService } from "./services/cost/CostServiceLinksService"
import { GcpCostSourceService } from "./services/cost/GcpCostSourceService"
import { GithubCostSourceService } from "./services/cost/GithubCostSourceService"
import { MorphCostConnectionService } from "./services/cost/MorphCostConnectionService"
import { OpenAiCostConnectionService } from "./services/cost/OpenAiCostConnectionService"
import { OpenRouterCostConnectionService } from "./services/cost/OpenRouterCostConnectionService"
import { PlanetScaleCostSourceService } from "./services/cost/PlanetScaleCostSourceService"
import { VercelCostSourceService } from "./services/cost/VercelCostSourceService"

/** Cost source connections, budgets, and service-link services. */
export const CostServicesLive = Layer.mergeAll(
	OpenRouterCostConnectionService.layer,
	CloudflareCostConnectionService.layer,
	AnthropicCostConnectionService.layer,
	OpenAiCostConnectionService.layer,
	MorphCostConnectionService.layer,
	GithubCostSourceService.layer,
	PlanetScaleCostSourceService.layer,
	VercelCostSourceService.layer,
	GcpCostSourceService.layer,
	CostBudgetsService.layer,
	CostServiceLinksService.layer,
)
