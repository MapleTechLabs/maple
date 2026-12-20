import { Layer } from "effect"
import { AiTriageService } from "./services/errors/AiTriageService"
import { ErrorActorsService } from "./services/errors/ErrorActorsService"
import { ErrorGroupingService } from "./services/errors/ErrorGroupingService"
import { ErrorIssueMergeService } from "./services/errors/ErrorIssueMergeService"
import { ErrorIssueReadModelsService } from "./services/errors/ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./services/errors/ErrorIssueWorkflowService"
import { ErrorPolicyService } from "./services/errors/ErrorPolicyService"
import { ErrorsService } from "./services/errors/ErrorsService"
import { IncidentClassifier } from "./services/errors/IncidentClassifier"
import { InvestigationService } from "./services/errors/InvestigationService"
import { IssueFixVerificationService } from "./services/errors/IssueFixVerificationService"
import { RecommendationIssueService } from "./services/errors/RecommendationIssueService"
import { SourceMapService } from "./services/sourcemaps/SourceMapService"
import { StackSymbolicator } from "./services/sourcemaps/StackSymbolicator"

/** Error tracking, grouping, workflow, AI investigation, and source map services. */
export const ErrorsServicesLive = Layer.mergeAll(
	AiTriageService.layer,
	InvestigationService.layer,
	ErrorActorsService.layer,
	ErrorIssueWorkflowService.layer,
	ErrorIssueMergeService.layer,
	ErrorGroupingService.layer.pipe(Layer.provide(StackSymbolicator.layer)),
	ErrorPolicyService.layer,
	ErrorIssueReadModelsService.layer.pipe(Layer.provide(StackSymbolicator.layer)),
	ErrorsService.layer,
	IncidentClassifier.layer,
	IssueFixVerificationService.layer,
	RecommendationIssueService.layer,
	SourceMapService.layer,
)
