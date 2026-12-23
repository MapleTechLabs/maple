import { AWS_CI_SERVICE_NAMES } from "@maple/domain/aws"
import type { IntegrationFeatureSignal, IntegrationFeatureSpec } from "@maple/domain/integration-features"
import { AppRoute, hrefOf } from "../../../../../route/index"
import { type AwsModuleInfo, type AwsOptInModule } from "./aws"

export const AWS_FLOW_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } }))

const COST_HREF = hrefOf(AppRoute.Cost({ search: {} }))

interface ModuleCopy {
	readonly signal: IntegrationFeatureSignal
	/** What it sends goes through ingest, so it counts as the org's usage. */
	readonly countsTowardIngest: boolean
	/** The role allows it, the stack is not deployed yet. */
	readonly waiting: string
	/** Asked for on a deployed role that does not grant it yet. */
	readonly needsUpdate: string
	readonly open: Readonly<{ href: string; label: string }>
}

/** How each opt-in module reads on a connection card; a module with no copy here is a type error. */
export const MODULE_COPY = {
	deploys: {
		signal: "events",
		countsTowardIngest: true,
		waiting:
			"AWS starts sending builds and deployments once the CloudShell script has run. The console template and Terraform do not set up events.",
		needsUpdate:
			"AWS does not send builds and deployments yet. Run the CloudShell script again to add the event rule; the console template and Terraform do not set it up.",
		open: {
			href: hrefOf(
				AppRoute.Traces({
					search: { services: [AWS_CI_SERVICE_NAMES.codebuild, AWS_CI_SERVICE_NAMES.codepipeline] },
				}),
			),
			label: "Open builds",
		},
	},
	cost: {
		signal: "metrics",
		countsTowardIngest: false,
		waiting: "Maple starts reading this account's cost once the stack is deployed.",
		needsUpdate:
			"The role does not allow cost reads yet. Update the stack to add read-only billing access.",
		open: { href: COST_HREF, label: "Open Cost" },
	},
	audit: {
		signal: "events",
		countsTowardIngest: false,
		waiting: "Maple starts reading CloudTrail once the stack is deployed.",
		needsUpdate: "The role does not allow CloudTrail reads yet. Update the stack to add them.",
		open: {
			href: hrefOf(AppRoute.SecurityAuditLog({ search: { provider: "aws" } })),
			label: "Open audit log",
		},
	},
	security: {
		signal: "events",
		countsTowardIngest: false,
		waiting: "Maple starts reading this account's security findings once the stack is deployed.",
		needsUpdate:
			"The role does not allow security reads yet. Update the stack to add read-only security access.",
		open: { href: hrefOf(AppRoute.SecurityCloud({ search: {} })), label: "Open cloud findings" },
	},
} as const satisfies Record<AwsOptInModule, ModuleCopy>

/** What the metric stream sends: the account's main data, picked by region and service, not a policy. */
export const METRICS_SPEC: IntegrationFeatureSpec = {
	id: "metrics",
	title: "Infrastructure metrics",
	summary:
		"CloudWatch metrics of the services you pick (ECS, EC2, RDS, Lambda, load balancers and more), streamed from each region you pick to the Infrastructure pages.",
	signal: "metrics",
	defaultEnabled: true,
	countsTowardIngest: true,
	apply: "setupUpdate",
}

/** A module as the feature list names it. Every module is a policy on the role: it takes a stack update. */
export const moduleSpec = (module: AwsOptInModule, info: AwsModuleInfo): IntegrationFeatureSpec => ({
	id: module,
	title: info.title,
	summary: info.summary,
	signal: MODULE_COPY[module].signal,
	defaultEnabled: false,
	countsTowardIngest: MODULE_COPY[module].countsTowardIngest,
	apply: "setupUpdate",
})
