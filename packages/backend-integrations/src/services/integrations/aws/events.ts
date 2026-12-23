import type { AwsModule } from "@maple/primitives"
import { Array as Arr, Option } from "effect"

/** Security Hub also carries GuardDuty, Inspector and Access Analyzer findings, read from them directly. */
export const AGGREGATED_PRODUCTS = ["GuardDuty", "Inspector", "IAM Access Analyzer"]

interface AwsEventSpec {
	/** The module the event belongs to: it is forwarded, and kept, only while that module is on. */
	readonly module: AwsModule
	/** EventBridge's `source` and the `detail-type`s of it that Maple reads. */
	readonly source: string
	readonly detailTypes: ReadonlyArray<string>
	/** Narrows the rule further, as an EventBridge `detail` pattern. */
	readonly detail?: Readonly<Record<string, unknown>>
}

/**
 * Every event a connection can send Maple. The setup's EventBridge rules are generated from this
 * list and the receiver routes by it, so an event is forwarded exactly when something reads it.
 */
export const AWS_EVENTS = [
	{ module: "security", source: "aws.guardduty", detailTypes: ["GuardDuty Finding"] },
	{
		module: "security",
		source: "aws.securityhub",
		detailTypes: ["Security Hub Findings - Imported"],
		detail: { findings: { ProductName: [{ "anything-but": AGGREGATED_PRODUCTS }] } },
	},
	{ module: "security", source: "aws.inspector2", detailTypes: ["Inspector2 Finding"] },
	{
		module: "security",
		source: "aws.access-analyzer",
		detailTypes: ["Access Analyzer Finding", "Unused Access Finding for IAM entities"],
	},
	{
		module: "deploys",
		source: "aws.codebuild",
		detailTypes: ["CodeBuild Build State Change"],
		detail: { "build-status": [{ "anything-but": ["IN_PROGRESS"] }] },
	},
	{
		module: "deploys",
		source: "aws.codepipeline",
		detailTypes: ["CodePipeline Pipeline Execution State Change"],
		detail: { state: ["SUCCEEDED", "FAILED", "STOPPED", "SUPERSEDED", "CANCELED"] },
	},
	{
		module: "deploys",
		source: "aws.codepipeline",
		detailTypes: ["CodePipeline Action Execution State Change"],
		detail: { state: ["SUCCEEDED", "FAILED", "ABANDONED", "CANCELED"] },
	},
	{
		module: "deploys",
		source: "aws.ecs",
		detailTypes: ["ECS Deployment State Change"],
		detail: { eventName: ["SERVICE_DEPLOYMENT_COMPLETED", "SERVICE_DEPLOYMENT_FAILED"] },
	},
	{
		module: "deploys",
		source: "aws.ecs",
		detailTypes: ["ECS Task State Change"],
		detail: { lastStatus: ["STOPPED"], stopCode: ["TaskFailedToStart", "EssentialContainerExited"] },
	},
	// The scheduler replaces a task that fails its health checks, and says so only in the reason.
	{
		module: "deploys",
		source: "aws.ecs",
		detailTypes: ["ECS Task State Change"],
		detail: {
			lastStatus: ["STOPPED"],
			stopCode: ["ServiceSchedulerInitiated"],
			stoppedReason: [{ prefix: "Task failed" }],
		},
	},
] as const satisfies ReadonlyArray<AwsEventSpec>

/** A module that is sent events; the receiver needs a handler for each. */
export type AwsEventModule = (typeof AWS_EVENTS)[number]["module"]

const specs: ReadonlyArray<AwsEventSpec & { readonly module: AwsEventModule }> = AWS_EVENTS

/** The modules that are sent events, among `modules`, each once. */
export const awsEventModulesOf = (modules: ReadonlyArray<AwsModule>): ReadonlyArray<AwsEventModule> =>
	Arr.dedupe(
		Arr.map(
			Arr.filter(specs, (spec) => modules.includes(spec.module)),
			(spec) => spec.module,
		),
	)

/** Whose event this is; none for one no module reads. */
export const awsEventModuleOf = (source: string, detailType: string): Option.Option<AwsEventModule> =>
	Option.map(
		Arr.findFirst(specs, (spec) => spec.source === source && spec.detailTypes.includes(detailType)),
		(spec) => spec.module,
	)

/** The EventBridge pattern matching everything `module` reads. */
export const awsEventPattern = (module: AwsEventModule) => ({
	$or: Arr.map(
		Arr.filter(specs, (spec) => spec.module === module),
		(spec) => ({
			source: [spec.source],
			"detail-type": spec.detailTypes,
			...Option.match(Option.fromUndefinedOr(spec.detail), {
				onNone: () => undefined,
				onSome: (detail) => ({ detail }),
			}),
		}),
	),
})
