import { Layer } from "effect"
import { OnboardingChecklistService } from "./services/lifecycle/OnboardingChecklistService"
import { OrganizationDeletionService } from "./services/lifecycle/OrganizationDeletionService"
import { SetupAuditService } from "./services/lifecycle/SetupAuditService"

/** Cross-domain org lifecycle services (onboarding checklist, setup audit, org deletion). */
export const LifecycleServicesLive = Layer.mergeAll(
	OnboardingChecklistService.layer,
	OrganizationDeletionService.layer,
	SetupAuditService.layer,
)
