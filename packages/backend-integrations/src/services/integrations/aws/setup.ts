import {
	AWS_MODULE_SPECS,
	AWS_ROLE_NAME_PREFIX,
	AWS_TEMPLATE_VERSION,
	type AwsMetricStream,
	type AwsSetupPlan,
} from "@maple/domain/aws"
import type { AwsAccountId, AwsConnectionId } from "@maple/primitives"
import { Effect, Schema, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { forPaste } from "../paste-script"
import { type AwsEventModule, awsEventModulesOf, awsEventPattern } from "./events"
import { AWS_EVENTS_KEY_HEADER } from "./events-key"

const DOCS_URL = "https://maple.dev/docs/integrations/aws"
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
/**
 * Stacks live in a region while IAM does not: one fixed region lets the cleanup find the stack
 * whatever region CloudShell opened in, and a re-run update it instead of colliding on the role.
 */
export const AWS_STACK_REGION = "us-east-1"

/** CloudFormation logical id of a module's policy: `ObservabilityPolicy`. */
const policyLogicalId = (module: string) =>
	`${Str.toUpperCase(Str.slice(0, 1)(module))}${Str.slice(1)(module)}Policy`

/** The trust policy with its federated principal swapped for `principal`. */
const trustingPrincipal = (plan: AwsSetupPlan, principal: unknown) => ({
	...plan.trustPolicy,
	Statement: Arr.map(plan.trustPolicy.Statement, (statement) => ({
		...statement,
		Principal: { Federated: principal },
	})),
})

/** Where a connection whose modules read events sends them, and the key it sends. */
export interface AwsEventsTarget {
	readonly endpoint: string
	readonly key: string
}

/** The rule of each module that reads events: its CloudFormation logical id and what it forwards. */
const EVENT_RULES = {
	security: { logicalId: "FindingsRule", carries: "security findings" },
	deploys: { logicalId: "DeploysRule", carries: "builds, pipeline runs and ECS deployments" },
} as const satisfies Record<AwsEventModule, { readonly logicalId: string; readonly carries: string }>

/** One rule per event module, all with the same target: a pattern has a 2048 character limit. */
const eventRules = (
	connectionId: AwsConnectionId,
	modules: ReadonlyArray<AwsEventModule>,
	destination: string,
	target: Readonly<Record<string, unknown>>,
	condition?: string,
) =>
	Rec.fromEntries(
		Arr.map(modules, (module) => [
			EVENT_RULES[module].logicalId,
			{
				Type: "AWS::Events::Rule",
				...Option.match(Option.fromUndefinedOr(condition), {
					onNone: () => undefined,
					onSome: (condition) => ({ Condition: condition }),
				}),
				Properties: {
					Description: `Maple integration ${connectionId}: ${EVENT_RULES[module].carries} to ${destination}`,
					EventPattern: awsEventPattern(module),
					State: "ENABLED",
					Targets: [target],
				},
			},
		]),
	)

/** A role EventBridge assumes to deliver one rule's events, allowed `action` on `resource` only. */
const eventsRole = (description: string, action: string, resource: unknown) => ({
	Type: "AWS::IAM::Role",
	Condition: "DeliverEvents",
	Properties: {
		Description: description,
		AssumeRolePolicyDocument: {
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Principal: { Service: "events.amazonaws.com" },
					Action: "sts:AssumeRole",
					Condition: { StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } } },
				},
			],
		},
		Policies: [
			{
				PolicyName: "deliver",
				PolicyDocument: {
					Version: "2012-10-17",
					Statement: [{ Effect: "Allow", Action: action, Resource: resource }],
				},
			},
		],
	},
})

/**
 * The main stack's part of events, when its `EventsKey` is set (the setup script sets it;
 * a stack made from the template alone has none and is only polled). Its region's events go to
 * Maple's API destination; every other region's forwarder stack sends its events here first, so
 * the account keeps one connection, and one secret, however many regions it uses.
 */
const eventsResources = (
	connectionId: AwsConnectionId,
	modules: ReadonlyArray<AwsEventModule>,
	events: Pick<AwsEventsTarget, "endpoint">,
) => ({
	EventsConnection: {
		Type: "AWS::Events::Connection",
		Condition: "DeliverEvents",
		Properties: {
			Description: `Maple integration ${connectionId}: the key Maple checks on each event`,
			AuthorizationType: "API_KEY",
			AuthParameters: {
				ApiKeyAuthParameters: {
					ApiKeyName: AWS_EVENTS_KEY_HEADER,
					ApiKeyValue: { Ref: "EventsKey" },
				},
			},
		},
	},
	EventsDestination: {
		Type: "AWS::Events::ApiDestination",
		Condition: "DeliverEvents",
		Properties: {
			Description: `Maple integration ${connectionId}: events to Maple`,
			ConnectionArn: { "Fn::GetAtt": ["EventsConnection", "Arn"] },
			InvocationEndpoint: events.endpoint,
			HttpMethod: "POST",
			InvocationRateLimitPerSecond: 20,
		},
	},
	EventsDeliveryRole: eventsRole("Lets EventBridge send events to Maple", "events:InvokeApiDestination", {
		"Fn::GetAtt": ["EventsDestination", "Arn"],
	}),
	EventsForwardRole: eventsRole(
		"Lets other regions' EventBridge forward events to this region",
		"events:PutEvents",
		{ "Fn::Sub": "arn:${AWS::Partition}:events:${AWS::Region}:${AWS::AccountId}:event-bus/default" },
	),
	...eventRules(
		connectionId,
		modules,
		"Maple",
		{
			Id: "maple",
			Arn: { "Fn::GetAtt": ["EventsDestination", "Arn"] },
			RoleArn: { "Fn::GetAtt": ["EventsDeliveryRole", "Arn"] },
			RetryPolicy: { MaximumEventAgeInSeconds: 86400, MaximumRetryAttempts: 185 },
		},
		"DeliverEvents",
	),
})

/**
 * One region's forwarder: its events go to the main stack's region, whose rule sends them
 * on to Maple. An event keeps the region it came from.
 */
export const renderAwsEventsForwarderCloudFormation = (
	connectionId: AwsConnectionId,
	modules: ReadonlyArray<AwsEventModule>,
) =>
	`${encodePrettyJson({
		AWSTemplateFormatVersion: "2010-09-09",
		Description: `Maple integration ${connectionId}: forwards this region's events to ${AWS_STACK_REGION}, where they go to Maple. ${DOCS_URL}`,
		Parameters: {
			ForwardRoleArn: {
				Type: "String",
				Description: "The main stack's role that may put events on the default bus there",
			},
		},
		Resources: {
			...eventRules(connectionId, modules, AWS_STACK_REGION, {
				Id: "maple-home",
				Arn: {
					"Fn::Sub": `arn:\${AWS::Partition}:events:${AWS_STACK_REGION}:\${AWS::AccountId}:event-bus/default`,
				},
				RoleArn: { Ref: "ForwardRoleArn" },
			}),
		},
	})}\n`

const eventModules = (plan: AwsSetupPlan) => awsEventModulesOf(Arr.map(plan.modules, ({ module }) => module))

/**
 * The stack as a CloudFormation template (JSON, which CloudFormation reads as it reads YAML). An
 * account has one OIDC provider per issuer, shared by every connection to it: the stack creates it
 * only when told to (the console default), and keeps it when deleted, since another role may trust it.
 */
export const renderAwsCloudFormation = (
	connectionId: AwsConnectionId,
	plan: AwsSetupPlan,
	events: Pick<AwsEventsTarget, "endpoint"> | null = null,
) => {
	const modules = Arr.filter(plan.modules, (module) => events !== null || !module.needsEvents)
	const policies = Rec.fromEntries(
		Arr.map(modules, (module) => [
			policyLogicalId(module.module),
			{
				Type: "AWS::IAM::ManagedPolicy",
				...(module.needsEvents && { Condition: "DeliverEvents" }),
				Properties: {
					ManagedPolicyName: module.policyName,
					Description: `Maple ${module.module} access`,
					PolicyDocument: module.policy,
				},
			},
		]),
	)
	const template = {
		AWSTemplateFormatVersion: "2010-09-09",
		Description: `Maple integration ${connectionId} (setup v${AWS_TEMPLATE_VERSION}): a read-only role Maple assumes. ${DOCS_URL}`,
		Parameters: {
			CreateOidcProvider: {
				Type: "String",
				AllowedValues: ["true", "false"],
				Default: "true",
				Description: `Whether to register Maple's identity provider (${plan.oidcProvider.url}). Choose false if this account already has it.`,
			},
			...(events !== null && {
				EventsKey: {
					Type: "String",
					NoEcho: true,
					Default: "",
					Description:
						"Sent with each event so Maple knows the connection. Empty: no events are sent, Maple only polls.",
				},
			}),
		},
		Conditions: {
			CreateOidcProvider: { "Fn::Equals": [{ Ref: "CreateOidcProvider" }, "true"] },
			...(events !== null && {
				DeliverEvents: { "Fn::Not": [{ "Fn::Equals": [{ Ref: "EventsKey" }, ""] }] },
			}),
		},
		Resources: {
			MapleOidcProvider: {
				Type: "AWS::IAM::OIDCProvider",
				Condition: "CreateOidcProvider",
				DeletionPolicy: "Retain",
				UpdateReplacePolicy: "Retain",
				Properties: { Url: plan.oidcProvider.url, ClientIdList: [plan.oidcProvider.audience] },
			},
			...policies,
			MapleRole: {
				Type: "AWS::IAM::Role",
				Properties: {
					RoleName: plan.roleName,
					Description: "Assumed by Maple to read this account",
					// Through the provider the stack creates, when it does, so the role waits for it.
					AssumeRolePolicyDocument: trustingPrincipal(plan, {
						"Fn::If": ["CreateOidcProvider", { Ref: "MapleOidcProvider" }, plan.oidcProvider.arn],
					}),
					MaxSessionDuration: 3600,
					ManagedPolicyArns: [
						...new Set(Arr.flatMap(modules, (module) => module.managedPolicies)),
						...Arr.map(modules, (module) => {
							const policy = { Ref: policyLogicalId(module.module) }
							return module.needsEvents
								? { "Fn::If": ["DeliverEvents", policy, { Ref: "AWS::NoValue" }] }
								: policy
						}),
					],
					Policies: [{ PolicyName: "maple-self-read", PolicyDocument: plan.selfReadPolicy }],
					Tags: plan.tags,
				},
			},
			...(events !== null && eventsResources(connectionId, eventModules(plan), events)),
		},
		Outputs: {
			RoleArn: { Description: "The role Maple assumes", Value: { "Fn::GetAtt": ["MapleRole", "Arn"] } },
			...(events !== null && {
				EventsForwardRoleArn: {
					Condition: "DeliverEvents",
					Description: "The role other regions' forwarder stacks put events with",
					Value: { "Fn::GetAtt": ["EventsForwardRole", "Arn"] },
				},
			}),
		},
	}
	return `${encodePrettyJson(template)}\n`
}

/** A connection's metric stream as its setup renders it. */
export interface AwsStreamTarget extends AwsMetricStream {
	/** The ingest URL the Firehose posts to, and the secret it sends as its access key. */
	readonly endpoint: string
	readonly accessKey: string
}

/**
 * One region's metric stream: CloudWatch streams that region's metrics to a Firehose, which posts
 * them to Maple. Failed batches land in a bucket that empties itself after 7 days.
 */
export const renderAwsMetricsCloudFormation = (
	connectionId: AwsConnectionId,
	streamName: string,
	stream: Pick<AwsStreamTarget, "endpoint" | "namespaces">,
) => {
	const template = {
		AWSTemplateFormatVersion: "2010-09-09",
		Description: `Maple integration ${connectionId}: streams CloudWatch metrics of this region to Maple. ${DOCS_URL}`,
		Parameters: {
			AccessKey: {
				Type: "String",
				NoEcho: true,
				MinLength: 1,
				Description: "Sent with every delivery so Maple knows which connection it is for",
			},
		},
		Resources: {
			FailedDeliveries: {
				Type: "AWS::S3::Bucket",
				Properties: {
					BucketEncryption: {
						ServerSideEncryptionConfiguration: [
							{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
						],
					},
					PublicAccessBlockConfiguration: {
						BlockPublicAcls: true,
						BlockPublicPolicy: true,
						IgnorePublicAcls: true,
						RestrictPublicBuckets: true,
					},
					OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
					LifecycleConfiguration: {
						Rules: [{ Id: "expire-failed-deliveries", Status: "Enabled", ExpirationInDays: 7 }],
					},
				},
			},
			FirehoseRole: {
				Type: "AWS::IAM::Role",
				Properties: {
					Description: "Lets the Maple Firehose keep batches Maple could not accept",
					AssumeRolePolicyDocument: {
						Version: "2012-10-17",
						Statement: [
							{
								Effect: "Allow",
								Principal: { Service: "firehose.amazonaws.com" },
								Action: "sts:AssumeRole",
								Condition: {
									StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
								},
							},
						],
					},
					Policies: [
						{
							PolicyName: "failed-deliveries",
							PolicyDocument: {
								Version: "2012-10-17",
								Statement: [
									{
										Effect: "Allow",
										Action: [
											"s3:AbortMultipartUpload",
											"s3:GetBucketLocation",
											"s3:GetObject",
											"s3:ListBucket",
											"s3:ListBucketMultipartUploads",
											"s3:PutObject",
										],
										Resource: [
											{ "Fn::GetAtt": ["FailedDeliveries", "Arn"] },
											{ "Fn::Sub": "${FailedDeliveries.Arn}/*" },
										],
									},
								],
							},
						},
					],
				},
			},
			DeliveryStream: {
				Type: "AWS::KinesisFirehose::DeliveryStream",
				Properties: {
					DeliveryStreamName: streamName,
					DeliveryStreamType: "DirectPut",
					HttpEndpointDestinationConfiguration: {
						EndpointConfiguration: {
							Name: "Maple",
							Url: stream.endpoint,
							AccessKey: { Ref: "AccessKey" },
						},
						RequestConfiguration: { ContentEncoding: "GZIP" },
						BufferingHints: { IntervalInSeconds: 60, SizeInMBs: 1 },
						RetryOptions: { DurationInSeconds: 3600 },
						RoleARN: { "Fn::GetAtt": ["FirehoseRole", "Arn"] },
						S3BackupMode: "FailedDataOnly",
						S3Configuration: {
							BucketARN: { "Fn::GetAtt": ["FailedDeliveries", "Arn"] },
							RoleARN: { "Fn::GetAtt": ["FirehoseRole", "Arn"] },
							CompressionFormat: "GZIP",
							Prefix: "failed/",
						},
					},
				},
			},
			MetricStreamRole: {
				Type: "AWS::IAM::Role",
				Properties: {
					Description: "Lets the Maple metric stream write to its Firehose",
					AssumeRolePolicyDocument: {
						Version: "2012-10-17",
						Statement: [
							{
								Effect: "Allow",
								Principal: { Service: "streams.metrics.cloudwatch.amazonaws.com" },
								Action: "sts:AssumeRole",
								Condition: {
									StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
								},
							},
						],
					},
					Policies: [
						{
							PolicyName: "put-to-firehose",
							PolicyDocument: {
								Version: "2012-10-17",
								Statement: [
									{
										Effect: "Allow",
										Action: ["firehose:PutRecord", "firehose:PutRecordBatch"],
										Resource: { "Fn::GetAtt": ["DeliveryStream", "Arn"] },
									},
								],
							},
						},
					],
				},
			},
			MetricStream: {
				Type: "AWS::CloudWatch::MetricStream",
				Properties: {
					Name: streamName,
					FirehoseArn: { "Fn::GetAtt": ["DeliveryStream", "Arn"] },
					RoleArn: { "Fn::GetAtt": ["MetricStreamRole", "Arn"] },
					OutputFormat: "opentelemetry1.0",
					IncludeFilters: Arr.map(stream.namespaces, (namespace) => ({ Namespace: namespace })),
				},
			},
		},
	}
	return `${encodePrettyJson(template)}\n`
}

export interface AwsScriptTarget {
	readonly accountId: AwsAccountId
	readonly stackName: string
	readonly metricsStackName: string
	readonly eventsStackName: string
	readonly oidcProvider: AwsSetupPlan["oidcProvider"]
}

/**
 * Registers Maple's identity provider unless the account has it: other connections may share it.
 * One made by hand may lack Maple's audience, and adding a client id it already lists is a no-op.
 */
const ensureOidcProvider = (
	provider: AwsScriptTarget["oidcProvider"],
) => `if aws iam get-open-id-connect-provider --open-id-connect-provider-arn ${provider.arn} >/dev/null 2>&1; then
  aws iam add-client-id-to-open-id-connect-provider --open-id-connect-provider-arn ${provider.arn} --client-id ${provider.audience}
else
  echo "Registering Maple's identity provider, ${provider.url}..."
  aws iam create-open-id-connect-provider --url ${provider.url} --client-id-list ${provider.audience} >/dev/null
fi
`

/** Deletes Maple's identity provider once no Maple role is left to trust it. */
const removeOidcProviderIfUnused = (
	provider: AwsScriptTarget["oidcProvider"],
) => `remaining="$(aws iam list-roles --query "Roles[?starts_with(RoleName, '${AWS_ROLE_NAME_PREFIX}')].RoleName" --output text)"
if [ -z "$remaining" ] || [ "$remaining" = "None" ]; then
  echo "Removing Maple's identity provider: no Maple role is left in the account..."
  aws iam delete-open-id-connect-provider --open-id-connect-provider-arn ${provider.arn} 2>/dev/null || true
fi
`

// Every value interpolated below is pattern-checked (account id) or derived from a UUID (stack
// name), and the template is JSON, so nothing needs shell quoting inside the quoted here-document.
const accountGuard = (
	accountId: AwsAccountId,
) => `account="$(aws sts get-caller-identity --query Account --output text)"
if [ "$account" != "${accountId}" ]; then
  echo "This shell is signed in to AWS account $account, not ${accountId}." >&2
  echo "Open CloudShell from the AWS console of account ${accountId} and paste this again." >&2
  exit 1
fi
`

/**
 * Deletes the metric stream stack from every enabled region not in `keep`. A stream turned off, or
 * a region dropped, leaves a stack only a later setup or the cleanup knows to remove.
 */
/**
 * Deletes one region's metric stream stack. CloudFormation cannot delete a bucket with objects in
 * it, and failed batches land in it, so the bucket is emptied first; once more if Firehose wrote
 * into it while the stack was being deleted.
 */
const deleteMetricsStackFunction = (stackName: string) => `delete_metrics_stack() {
  for attempt in 1 2; do
    bucket="$(aws cloudformation describe-stack-resource --region "$1" --stack-name ${stackName} --logical-resource-id FailedDeliveries --query 'StackResourceDetail.PhysicalResourceId' --output text 2>/dev/null || true)"
    if [ -n "$bucket" ] && [ "$bucket" != "None" ]; then
      aws s3 rm "s3://$bucket" --recursive --region "$1" >/dev/null 2>&1 || true
    fi
    if aws cloudformation delete-stack --region "$1" --stack-name ${stackName} &&
      aws cloudformation wait stack-delete-complete --region "$1" --stack-name ${stackName}; then
      return 0
    fi
    echo "Deleting the metric stream stack in $1 failed (attempt $attempt)." >&2
  done
  return 1
}
`

const removeMetricsStacks = (
	stackName: string,
	keep: ReadonlyArray<string>,
) => `keep=" ${Arr.join(keep, " ")} "
for region in $(aws ec2 describe-regions --region ${AWS_STACK_REGION} --query 'Regions[].RegionName' --output text); do
  case "$keep" in *" $region "*) continue ;; esac
  if aws cloudformation describe-stacks --region "$region" --stack-name ${stackName} >/dev/null 2>&1; then
    echo "Removing the metric stream from $region..."
    delete_metrics_stack "$region"
  fi
done
`

/**
 * Deploys the events forwarder to every enabled region but the main stack's, all at once: a
 * region that fails is named, and the setup goes on without its events.
 */
const deployEventsForwarders = (target: AwsScriptTarget, template: string) => `events_template="$(mktemp)"
cat > "$events_template" <<'MAPLE_EVENTS_TEMPLATE'
${template}MAPLE_EVENTS_TEMPLATE
forward_role="$(aws cloudformation describe-stacks --region ${AWS_STACK_REGION} --stack-name ${target.stackName} --query "Stacks[0].Outputs[?OutputKey=='EventsForwardRoleArn'].OutputValue" --output text)"
events_logs="$(mktemp -d)"
echo "Forwarding events from every region to ${AWS_STACK_REGION}..."
started=0
for region in $(aws ec2 describe-regions --region ${AWS_STACK_REGION} --query 'Regions[].RegionName' --output text); do
  if [ "$region" = "${AWS_STACK_REGION}" ]; then continue; fi
  (
    status="$(aws cloudformation describe-stacks --region "$region" --stack-name ${target.eventsStackName} --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
    # A stack a failed deploy or delete left behind can only be deleted; it holds nothing to keep.
    case "$status" in
      ROLLBACK_COMPLETE | *_FAILED)
        aws cloudformation delete-stack --region "$region" --stack-name ${target.eventsStackName}
        aws cloudformation wait stack-delete-complete --region "$region" --stack-name ${target.eventsStackName}
        ;;
    esac
    aws cloudformation deploy \\
      --region "$region" \\
      --stack-name ${target.eventsStackName} \\
      --template-file "$events_template" \\
      --parameter-overrides "ForwardRoleArn=$forward_role" \\
      --no-fail-on-empty-changeset
  ) >"$events_logs/$region" 2>&1 || mv "$events_logs/$region" "$events_logs/$region.failed" &
  # Six at a time: CloudShell is small.
  started=$((started + 1))
  if [ $((started % 6)) -eq 0 ]; then wait; fi
done
wait
for failed in "$events_logs"/*.failed; do
  [ -e "$failed" ] || continue
  echo "Could not forward events from $(basename "$failed" .failed); security findings there are still polled, other events are not sent:" >&2
  tail -n 3 "$failed" >&2
done
rm -rf "$events_template" "$events_logs"
`

/**
 * Deletes the events forwarder from every enabled region it is in, six regions at a time. A region
 * whose delete was refused is named with what to delete there by hand; the rest still go.
 */
const removeEventsForwarders = (stackName: string) => `events_removed="$(mktemp -d)"
started=0
for region in $(aws ec2 describe-regions --region ${AWS_STACK_REGION} --query 'Regions[].RegionName' --output text); do
  (
    if aws cloudformation describe-stacks --region "$region" --stack-name ${stackName} >/dev/null 2>&1; then
      echo "Removing the events forwarder from $region..."
      aws cloudformation delete-stack --region "$region" --stack-name ${stackName} 2>"$events_removed/$region" ||
        mv "$events_removed/$region" "$events_removed/$region.failed"
    fi
  ) &
  started=$((started + 1))
  if [ $((started % 6)) -eq 0 ]; then wait; fi
done
wait
for failed in "$events_removed"/*.failed; do
  [ -e "$failed" ] || continue
  echo "Could not remove the events forwarder from $(basename "$failed" .failed); delete the ${stackName} stack there:" >&2
  tail -n 3 "$failed" >&2
done
rm -rf "$events_removed"
`

/** Deploys the metric stream stack to each of the stream's regions. */
const deployMetricsStacks = (
	stackName: string,
	stream: AwsStreamTarget,
	template: string,
) => `metrics_template="$(mktemp)"
cat > "$metrics_template" <<'MAPLE_METRICS_TEMPLATE'
${template}MAPLE_METRICS_TEMPLATE
for region in ${Arr.join(stream.regions, " ")}; do
  status="$(aws cloudformation describe-stacks --region "$region" --stack-name ${stackName} --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
  if [ "$status" = "ROLLBACK_COMPLETE" ]; then
    delete_metrics_stack "$region"
  fi
  echo "Deploying the metric stream to $region..."
  aws cloudformation deploy \\
    --region "$region" \\
    --stack-name ${stackName} \\
    --template-file "$metrics_template" \\
    --capabilities CAPABILITY_IAM \\
    --parameter-overrides "AccessKey=${stream.accessKey}" \\
    --no-fail-on-empty-changeset
done
rm -f "$metrics_template"
`

/**
 * The script an administrator pastes into AWS CloudShell. It deploys the stack, which converges: a
 * re-run after a module change updates the role and its policies in place. With a metric stream it
 * then deploys the stream's stack to each of its regions.
 */
export const renderAwsSetupScript = (
	target: AwsScriptTarget,
	template: string,
	metrics: { readonly stream: AwsStreamTarget; readonly template: string } | null,
	events: { readonly key: string; readonly forwarderTemplate: string } | null,
) =>
	forPaste(
		"AWS",
		"MAPLE_SETUP_SCRIPT",
		`set -euo pipefail
${accountGuard(target.accountId)}template="$(mktemp)"
cat > "$template" <<'MAPLE_TEMPLATE'
${template}MAPLE_TEMPLATE
${ensureOidcProvider(target.oidcProvider)}# A first deploy that failed leaves a stack that can only be deleted, not updated.
status="$(aws cloudformation describe-stacks --region ${AWS_STACK_REGION} --stack-name ${target.stackName} --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)"
if [ "$status" = "ROLLBACK_COMPLETE" ]; then
  echo "Removing the stack a failed deploy left behind..."
  aws cloudformation delete-stack --region ${AWS_STACK_REGION} --stack-name ${target.stackName}
  aws cloudformation wait stack-delete-complete --region ${AWS_STACK_REGION} --stack-name ${target.stackName}
fi
echo "Deploying ${target.stackName} to account ${target.accountId}..."
aws cloudformation deploy \\
  --region ${AWS_STACK_REGION} \\
  --stack-name ${target.stackName} \\
  --template-file "$template" \\
  --capabilities CAPABILITY_NAMED_IAM \\
  --parameter-overrides CreateOidcProvider=false${events === null ? "" : ` "EventsKey=${events.key}"`} \\
  --no-fail-on-empty-changeset
rm -f "$template"
${events === null ? removeEventsForwarders(target.eventsStackName) : deployEventsForwarders(target, events.forwarderTemplate)}${deleteMetricsStackFunction(target.metricsStackName)}${metrics === null ? "" : deployMetricsStacks(target.metricsStackName, metrics.stream, metrics.template)}${removeMetricsStacks(target.metricsStackName, metrics?.stream.regions ?? [])}echo "Done. Go back to Maple and select Check connection. Details: ${DOCS_URL}"
`,
	)

export const renderAwsCleanupScript = (target: AwsScriptTarget) =>
	forPaste(
		"AWS",
		"MAPLE_CLEANUP_SCRIPT",
		`set -euo pipefail
${accountGuard(target.accountId)}${deleteMetricsStackFunction(target.metricsStackName)}${removeMetricsStacks(target.metricsStackName, [])}${removeEventsForwarders(target.eventsStackName)}echo "Deleting ${target.stackName} from account ${target.accountId}..."
aws cloudformation delete-stack --region ${AWS_STACK_REGION} --stack-name ${target.stackName}
aws cloudformation wait stack-delete-complete --region ${AWS_STACK_REGION} --stack-name ${target.stackName}
${removeOidcProviderIfUnused(target.oidcProvider)}echo "Done. The role Maple used is gone."
`,
	)

const hcl = (value: unknown) => encodeJson(value)

/** The same setup as a self-contained Terraform file for the `aws` provider. */
export const renderAwsTerraform = (connectionId: AwsConnectionId, plan: AwsSetupPlan) => {
	// This file sends no events, so a module made of them would be granted and never get any.
	const modules = Arr.filter(plan.modules, (module) => !module.needsEvents)
	const left = Arr.join(
		Arr.map(
			Arr.filter(plan.modules, (module) => module.needsEvents),
			(module) =>
				`#\n# Not in this file: ${AWS_MODULE_SPECS[module.module].title}. Only the CloudShell script sets it up.\n`,
		),
		"",
	)
	const modulePolicies = Arr.join(
		Arr.map(
			modules,
			(module) => `
resource "aws_iam_policy" "maple_${module.module}" {
  name   = ${hcl(module.policyName)}
  policy = jsonencode(${hcl(module.policy)})
}

resource "aws_iam_role_policy_attachment" "maple_${module.module}" {
  role       = aws_iam_role.maple.name
  policy_arn = aws_iam_policy.maple_${module.module}.arn
}
`,
		),
		"",
	)
	const managed = Arr.join(
		Arr.map(
			[...new Set(Arr.flatMap(modules, (module) => module.managedPolicies))],
			(arn, index) => `
resource "aws_iam_role_policy_attachment" "maple_managed_${index}" {
  role       = aws_iam_role.maple.name
  policy_arn = ${hcl(arn)}
}
`,
		),
		"",
	)
	const trust = Str.replace(
		'"__PROVIDER__"',
		"data.aws_iam_openid_connect_provider.maple.arn",
	)(hcl(trustingPrincipal(plan, "__PROVIDER__")))
	return `# Maple integration ${connectionId} (setup v${AWS_TEMPLATE_VERSION}): a read-only role Maple assumes.
# Apply it with credentials for the account in the role ARN below.
# Details: ${DOCS_URL}
${left}
# Maple's identity provider. An account has one per issuer, shared by every Maple connection, so
# this file only looks it up: a destroy here must not take it from the others. Register it once:
#   aws iam create-open-id-connect-provider --url ${plan.oidcProvider.url} --client-id-list ${plan.oidcProvider.audience}
data "aws_iam_openid_connect_provider" "maple" {
  url = ${hcl(plan.oidcProvider.url)}
}

resource "aws_iam_role" "maple" {
  name                 = ${hcl(plan.roleName)}
  description          = "Assumed by Maple to read this account"
  max_session_duration = 3600
  assume_role_policy   = jsonencode(${trust})
  tags                 = ${hcl(Rec.fromEntries(Arr.map(plan.tags, (tag) => [tag.Key, tag.Value])))}
}

resource "aws_iam_role_policy" "maple_self_read" {
  name   = "maple-self-read"
  role   = aws_iam_role.maple.id
  policy = jsonencode(${hcl(plan.selfReadPolicy)})
}
${modulePolicies}${managed}
output "maple_role_arn" {
  value = aws_iam_role.maple.arn
}
`
}

/** Every rendering of one connection's setup. */
export const renderAwsSetup = Effect.fn("renderAwsSetup")(function* (
	connectionId: AwsConnectionId,
	accountId: AwsAccountId,
	plan: AwsSetupPlan,
	stream: AwsStreamTarget | null,
	events: AwsEventsTarget | null,
) {
	const target = {
		accountId,
		stackName: plan.stackName,
		metricsStackName: plan.metricsStackName,
		eventsStackName: plan.eventsStackName,
		oidcProvider: plan.oidcProvider,
	}
	const template = renderAwsCloudFormation(connectionId, plan, events)
	const metrics =
		stream === null
			? null
			: {
					stream,
					template: renderAwsMetricsCloudFormation(connectionId, plan.metricStreamName, stream),
				}
	return {
		stackName: plan.stackName,
		stackRegion: AWS_STACK_REGION,
		setupScript: yield* renderAwsSetupScript(
			target,
			template,
			metrics,
			events === null
				? null
				: {
						key: events.key,
						forwarderTemplate: renderAwsEventsForwarderCloudFormation(
							connectionId,
							eventModules(plan),
						),
					},
		),
		cleanupScript: yield* renderAwsCleanupScript(target),
		cloudformationTemplate: template,
		terraform: renderAwsTerraform(connectionId, plan),
		metricsStackName: metrics === null ? null : plan.metricsStackName,
		metricsCloudformationTemplate: metrics?.template ?? null,
	}
})
