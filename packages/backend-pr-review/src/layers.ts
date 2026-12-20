import { Layer } from "effect"
import { CiAnalyticsService } from "./services/pr-review/CiAnalyticsService"
import { CodeReviewTeamService } from "./services/pr-review/CodeReviewTeamService"
import { PrReviewAnalyticsService } from "./services/pr-review/PrReviewAnalyticsService"

/** PR review, CI analytics, and code review team services. */
export const PrReviewServicesLive = Layer.mergeAll(
	PrReviewAnalyticsService.layer,
	CiAnalyticsService.layer,
	CodeReviewTeamService.layer,
)
