import { Number as Num, Schema, Array as Arr, String as Str } from "effect"
import {
	type AwsAccountId,
	type AwsConnectionId,
	AwsMetricNamespace,
	AwsModule,
	AwsRegion,
} from "@maple/primitives"

const isAwsModule = Schema.is(AwsModule)

/**
 * Bumped whenever the setup's IAM shape changes. The role carries it as a tag, so a connection
 * whose stack predates a change says "update the stack" instead of failing a read.
 */
export const AWS_TEMPLATE_VERSION = 2

/** Tag keys the stack puts on the role; the connection check reads them back. */
export const AWS_ROLE_TAGS = {
	templateVersion: "maple:template-version",
	connectionId: "maple:connection-id",
} as const

interface AwsModuleSpec {
	readonly title: string
	/** What the module lets Maple do, in one line for the connect card. */
	readonly summary: string
	/** Whether Maple reads anything with it yet. A planned module is not offered. */
	readonly available: boolean
	/** AWS managed policies attached when the module is on. Metadata only: never data reads. */
	readonly managedPolicies: ReadonlyArray<string>
	/** Actions of the module's own policy, beyond the managed ones. */
	readonly actions: ReadonlyArray<string>
	/** What those actions may read. Everything in the account when absent. */
	readonly resource?: string
	/**
	 * All its data is sent as events, so only a stack that sends events grants it: a granted module
	 * is one that works.
	 */
	readonly needsEvents?: true
}

/** The log groups CodeBuild writes to unless a project names its own; the only ones Maple may read. */
export const CODEBUILD_LOG_GROUP_PREFIX = "/aws/codebuild/"

/** The services Maple writes a connection's builds and pipeline runs under. */
export const AWS_CI_SERVICE_NAMES = { codebuild: "aws-codebuild", codepipeline: "aws-codepipeline" } as const

/**
 * What each module grants. The setup is generated from this table, and the connection check reads
 * which module policies are attached, so a module and its permissions never drift apart.
 */
export const AWS_MODULE_SPECS = {
	observability: {
		title: "Metrics and logs",
		summary: "CloudWatch metrics and log groups of your AWS resources.",
		available: false,
		managedPolicies: [],
		actions: [
			"cloudwatch:GetMetricData",
			"cloudwatch:ListMetrics",
			"cloudwatch:DescribeAlarms",
			"logs:DescribeLogGroups",
			"tag:GetResources",
		],
	},
	inventory: {
		title: "Resource inventory",
		summary: "What runs in the account and how it connects, matched to your services.",
		available: false,
		managedPolicies: ["arn:aws:iam::aws:policy/job-function/ViewOnlyAccess"],
		actions: ["resource-explorer-2:ListIndexes", "resource-explorer-2:Search", "tag:GetResources"],
	},
	security: {
		title: "Security scan",
		summary:
			"GuardDuty, Security Hub, Inspector and Access Analyzer findings, matched to the services they affect.",
		available: true,
		managedPolicies: ["arn:aws:iam::aws:policy/SecurityAudit"],
		// Every read the findings poller makes, so none hangs on the managed policy. SecurityAudit also
		// allows CloudTrail's LookupEvents, so this module grants `audit` too.
		actions: [
			"account:ListRegions",
			"guardduty:ListDetectors",
			"guardduty:ListFindings",
			"guardduty:GetFindings",
			"securityhub:DescribeHub",
			"securityhub:GetFindings",
			"inspector2:BatchGetAccountStatus",
			"inspector2:ListFindings",
			"access-analyzer:ListAnalyzers",
			"access-analyzer:ListFindingsV2",
			"cloudtrail:LookupEvents",
		],
	},
	audit: {
		title: "Audit log",
		summary:
			"CloudTrail management write events (IAM, access keys, sign-ins, resource changes) in the audit log.",
		available: true,
		managedPolicies: [],
		actions: ["account:ListRegions", "cloudtrail:LookupEvents"],
	},
	cost: {
		title: "Cost",
		summary:
			"Daily spend by service, region and usage type. AWS bills USD 0.01 per Cost Explorer request.",
		available: true,
		managedPolicies: [],
		// Every cost read Maple plans to make: adding one later means each customer updates the stack.
		actions: [
			"ce:GetCostAndUsage",
			"ce:GetCostAndUsageWithResources",
			"ce:GetCostForecast",
			"ce:GetDimensionValues",
			"ce:GetTags",
			"ce:GetCostCategories",
			"ce:GetSavingsPlansCoverage",
			"ce:GetSavingsPlansUtilization",
			"ce:GetSavingsPlansPurchaseRecommendation",
			"ce:GetReservationCoverage",
			"ce:GetReservationUtilization",
			"ce:GetReservationPurchaseRecommendation",
			"ce:GetAnomalies",
			"ce:GetAnomalyMonitors",
			// The hub carries Compute Optimizer's rightsizing, so only its enrollment is read there.
			"cost-optimization-hub:ListEnrollmentStatuses",
			"cost-optimization-hub:ListRecommendations",
			"cost-optimization-hub:ListRecommendationSummaries",
			"cost-optimization-hub:GetRecommendation",
			"compute-optimizer:GetEnrollmentStatus",
			"bcm-data-exports:ListExports",
			"bcm-data-exports:GetExport",
			"bcm-data-exports:ListExecutions",
			"bcm-data-exports:GetExecution",
		],
	},
	deploys: {
		title: "Builds and deploys",
		summary:
			"CodeBuild and CodePipeline runs as traces, with the log of a failed build, and ECS deployments and failed tasks as logs.",
		available: true,
		managedPolicies: [],
		// The runs and deployments are sent to Maple as events; only a failed build's log is read.
		actions: ["logs:GetLogEvents"],
		needsEvents: true,
		resource: `arn:aws:logs:*:*:log-group:${CODEBUILD_LOG_GROUP_PREFIX}*`,
	},
} as const satisfies Record<AwsModule, AwsModuleSpec>

/** Whether Maple offers the module, and lets a connection turn it on. */
export const isAwsModuleAvailable = (module: AwsModule): boolean => AWS_MODULE_SPECS[module].available

/** Every connection's role starts with it. The cleanup keeps the OIDC provider while one is left. */
export const AWS_ROLE_NAME_PREFIX = "MapleIntegration-"

/**
 * Names of what a connection's setup creates in the customer's account. Derived from the
 * connection id alone, so a caller can never pick the role Maple assumes.
 */
export const awsConnectionResourceNames = (connectionId: AwsConnectionId) => {
	const hex = Str.slice(0, 24)(Str.replaceAll("-", "")(connectionId))
	const name = `${AWS_ROLE_NAME_PREFIX}${hex}`
	return {
		roleName: name,
		stackName: `maple-integration-${hex}`,
		/** The customer managed policy of one module. */
		modulePolicyName: (module: AwsModule) => `${name}-${module}`,
		/** What Maple names its sessions on the role, as CloudTrail shows them. */
		sessionName: `maple-${hex}`,
		/** The stack of one region's metric stream; the same name in every region it runs in. */
		metricsStackName: `maple-metrics-${hex}`,
		metricStreamName: `maple-${hex}`,
		/** The stack that forwards one region's events to the main stack's region. */
		eventsStackName: `maple-events-${hex}`,
	}
}

/**
 * A connection's CloudWatch metric stream. Streams are regional, so the setup deploys one stack
 * per region, each sending these namespaces to Maple through Firehose.
 */
export const AwsMetricStream = Schema.Struct({
	regions: Schema.Array(AwsRegion).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
	namespaces: Schema.Array(AwsMetricNamespace).check(Schema.isMinLength(1)),
})
export type AwsMetricStream = typeof AwsMetricStream.Type

export const awsRoleArn = (accountId: AwsAccountId, roleName: string) =>
	`arn:aws:iam::${accountId}:role/${roleName}`

/** The audience of Maple's tokens: what the customer's OIDC provider lists as its client id. */
export const AWS_OIDC_AUDIENCE = "sts.amazonaws.com"

/** The issuer customer accounts trust: `{api}/oidc/aws`. It is permanent once an account trusts it. */
export const awsOidcIssuer = (apiBaseUrl: string) => {
	// A scan, not a `/\/+$/` regex: that one backtracks on a long run of slashes.
	let end = apiBaseUrl.length
	while (end > 0 && apiBaseUrl[Num.decrement(end)] === "/") end = Num.decrement(end)
	return `${Str.slice(0, end)(apiBaseUrl)}/oidc/aws`
}

/** The `sub` of a connection's tokens, the one value its role's trust policy accepts. */
export const awsOidcSubject = (connectionId: AwsConnectionId) => `aws-connection:${connectionId}`

/** The issuer as IAM names it: without its scheme, in provider ARNs and condition keys. */
const issuerHostPath = (issuer: string) => Str.replace(/^https:\/\//u, "")(issuer)

export const awsOidcProviderArn = (accountId: AwsAccountId, issuer: string) =>
	`arn:aws:iam::${accountId}:oidc-provider/${issuerHostPath(issuer)}`

/** Which module a customer managed policy name stands for, given the connection's role name. */
export const awsModuleOfPolicyName = (roleName: string, policyName: string): AwsModule | undefined => {
	const prefix = `${roleName}-`
	if (!Str.startsWith(prefix)(policyName)) return undefined
	const rest = Str.slice(prefix.length)(policyName)
	return isAwsModule(rest) ? rest : undefined
}

/**
 * Whether a role with these module policies attached can do what `module` needs. Security scan's
 * SecurityAudit policy allows CloudTrail's LookupEvents, so it also covers the audit log. The
 * attached list itself stays exact: it is compared with the asked-for modules to spot a stale stack.
 */
export const awsModuleGranted = (attached: ReadonlyArray<string> | null, module: AwsModule): boolean =>
	attached !== null && (attached.includes(module) || (module === "audit" && attached.includes("security")))

/**
 * Whether the deployed role matches what is asked for: every asked-for module is granted (one
 * covered by another's policy counts), and no module policy is left attached that is not asked for.
 */
export const awsGrantsMatch = (modules: ReadonlyArray<string>, attached: ReadonlyArray<string>): boolean =>
	Arr.every(modules, (module) => isAwsModule(module) && awsModuleGranted(attached, module)) &&
	Arr.every(attached, (module) => isAwsModule(module) && modules.includes(module))

export interface AwsSetupPlanInput {
	readonly connectionId: AwsConnectionId
	readonly accountId: AwsAccountId
	/** Maple's OIDC issuer, from {@link awsOidcIssuer}. */
	readonly issuer: string
	readonly modules: ReadonlyArray<AwsModule>
}

interface IamStatement {
	readonly Effect: "Allow"
	readonly Action: string | ReadonlyArray<string>
	readonly Resource?: string | ReadonlyArray<string>
	readonly Principal?: { readonly Federated: string }
	readonly Condition?: Record<string, Record<string, string>>
}

interface IamDocument {
	readonly Version: "2012-10-17"
	readonly Statement: ReadonlyArray<IamStatement>
}

export interface AwsSetupPlan {
	readonly roleName: string
	readonly stackName: string
	readonly metricsStackName: string
	readonly metricStreamName: string
	readonly eventsStackName: string
	readonly roleArn: string
	/** The account's IAM OIDC provider for Maple's issuer, shared by every connection to it. */
	readonly oidcProvider: { readonly arn: string; readonly url: string; readonly audience: string }
	readonly trustPolicy: IamDocument
	/** Lets the role read its own tags and attached policies: how Maple checks the setup. */
	readonly selfReadPolicy: IamDocument
	readonly modules: ReadonlyArray<{
		readonly module: AwsModule
		readonly policyName: string
		/** Granted only by a stack that sends events. */
		readonly needsEvents: boolean
		readonly managedPolicies: ReadonlyArray<string>
		readonly policy: IamDocument
	}>
	readonly tags: ReadonlyArray<{ readonly Key: string; readonly Value: string }>
}

/** Everything the setup creates, as data. The CloudFormation and Terraform renderings read it. */
export const awsSetupPlan = (input: AwsSetupPlanInput): AwsSetupPlan => {
	const names = awsConnectionResourceNames(input.connectionId)
	const roleArn = awsRoleArn(input.accountId, names.roleName)
	const providerArn = awsOidcProviderArn(input.accountId, input.issuer)
	const issuer = issuerHostPath(input.issuer)
	return {
		roleName: names.roleName,
		stackName: names.stackName,
		metricsStackName: names.metricsStackName,
		metricStreamName: names.metricStreamName,
		eventsStackName: names.eventsStackName,
		roleArn,
		oidcProvider: { arn: providerArn, url: input.issuer, audience: AWS_OIDC_AUDIENCE },
		// Only a token Maple signed for this connection: the audience every Maple token carries,
		// and the subject no other connection's token has.
		trustPolicy: {
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Principal: { Federated: providerArn },
					Action: "sts:AssumeRoleWithWebIdentity",
					Condition: {
						StringEquals: {
							[`${issuer}:aud`]: AWS_OIDC_AUDIENCE,
							[`${issuer}:sub`]: awsOidcSubject(input.connectionId),
						},
					},
				},
			],
		},
		selfReadPolicy: {
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Action: ["iam:GetRole", "iam:ListAttachedRolePolicies"],
					Resource: roleArn,
				},
			],
		},
		modules: Arr.map(input.modules, (module) => {
			const spec: AwsModuleSpec = AWS_MODULE_SPECS[module]
			return {
				module,
				policyName: names.modulePolicyName(module),
				needsEvents: spec.needsEvents ?? false,
				managedPolicies: spec.managedPolicies,
				policy: {
					Version: "2012-10-17",
					Statement: [
						{
							Effect: "Allow",
							Action: [...spec.actions].sort(),
							Resource: spec.resource ?? "*",
						},
					],
				},
			}
		}),
		tags: [
			{ Key: AWS_ROLE_TAGS.templateVersion, Value: String(AWS_TEMPLATE_VERSION) },
			{ Key: AWS_ROLE_TAGS.connectionId, Value: input.connectionId },
		],
	}
}

/** A stream delivers about every minute: this long without one, it has stopped. */
export const AWS_STREAM_STALE_MS = Num.multiply(30, 60_000)
/** A stream's first delivery comes minutes after its stack; past this after the role, it is not deployed. */
export const AWS_FIRST_DELIVERY_MS = Num.multiply(30, 60_000)

/**
 * Where a connection's metric stream stands. `off`: none asked for. `waiting`: no delivery yet,
 * within reason. `undelivered`: none long after the role and the stream were set up. `refused`:
 * the last delivery was refused. `silent`: deliveries stopped. `delivering`: they arrive.
 */
export type AwsStreamState =
	| { readonly _tag: "off" }
	| { readonly _tag: "waiting" }
	| { readonly _tag: "undelivered"; readonly since: number }
	| { readonly _tag: "refused"; readonly error: string; readonly receivedAt: number | null }
	| { readonly _tag: "silent"; readonly receivedAt: number }
	| { readonly _tag: "delivering"; readonly receivedAt: number }

export interface AwsStreamFacts {
	readonly verifiedAt: number | null
	readonly metricStream: AwsMetricStream | null
	/** When the stream was last turned on or changed; null for one set before this was kept. */
	readonly metricStreamChangedAt: number | null
	readonly metricsLastReceivedAt: number | null
	readonly metricsLastError: string | null
}

export const awsStreamState = (facts: AwsStreamFacts, now: number): AwsStreamState => {
	if (facts.metricStream === null) return { _tag: "off" }
	const receivedAt = facts.metricsLastReceivedAt
	if (facts.metricsLastError !== null) return { _tag: "refused", error: facts.metricsLastError, receivedAt }
	if (receivedAt === null) {
		// Due once both the role and the stream asked for are past the window.
		if (facts.verifiedAt === null) return { _tag: "waiting" }
		const since = Num.ReducerMax.combine(facts.verifiedAt, facts.metricStreamChangedAt ?? 0)
		return Num.subtract(now, since) > AWS_FIRST_DELIVERY_MS
			? { _tag: "undelivered", since }
			: { _tag: "waiting" }
	}
	return Num.subtract(now, receivedAt) > AWS_STREAM_STALE_MS
		? { _tag: "silent", receivedAt }
		: { _tag: "delivering", receivedAt }
}

export const AWS_METRICS_OFF = "No metric stream: Maple receives nothing from this account"
export const AWS_NO_DELIVERY =
	"No metrics have arrived. Run the setup script again to deploy the metric stream"
