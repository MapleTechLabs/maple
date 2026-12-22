import * as AWS from "@alchemy.run/aws"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { ConfigError } from "effect/Config"
import { SourceError } from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import {
	denyInsecureTransportStatement,
	ecsSecrets,
	resolveAwsRegion,
	S3_PUBLIC_ACCESS_BLOCK,
} from "@maple/infra/aws"
import {
	prdOrigin,
	resolveDeploymentEnvironment,
	resolveWorkerName,
	type MapleStackContext,
} from "@maple/infra/cloudflare"
import { optionalPlain, plainWithDefault, requiredPlain } from "@maple/infra/env"
import { resolveAs } from "@maple/infra/secret-guard"
import { smartAlertsSecrets } from "./alchemy/secrets.ts"

const invalid = (message: string) =>
	Effect.fail(new ConfigError(new SourceError({ message, cause: message })))

// The private build can only upload layers to this one repository. It cannot
// update the running task, read its secrets or fetch any checkpoint.
export const createShadowWorker = (
	network: Pick<AWS.EC2.Network, "vpcId" | "publicSubnetIds">,
	stage: MapleStackContext["stage"],
	region: MapleStackContext["region"],
	token: MapleStackContext["shadowToken"],
) =>
	Effect.gen(function* () {
		const { MAPLE_SHADOW_PHASE: phase } = yield* optionalPlain("MAPLE_SHADOW_PHASE")
		if (!phase) return
		if (phase !== "bootstrap" && phase !== "run") return yield* invalid("Invalid shadow phase")
		const account = yield* requiredPlain("AWS_ACCOUNT_ID")
		if (!/^\d{12}$/.test(account)) return yield* invalid("Invalid shadow AWS account")
		const name = (base: string) => resolveWorkerName(base, stage, region)
		const awsRegion = resolveAwsRegion(region)
		const tags = { Service: "maple-smart-alerts", Region: region }
		const registry = yield* AWS.ECR.Repository("shadow-images", {
			repositoryName: name("smart-alerts"),
			imageTagMutability: "IMMUTABLE",
			scanOnPush: true,
			tags,
		}).pipe(RemovalPolicy.retain())
		yield* AWS.IAM.Role("shadow-publish", {
			roleName: name("shadow-publish"),
			tags,
			assumeRolePolicyDocument: {
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Principal: {
							Federated: `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com`,
						},
						Action: ["sts:AssumeRoleWithWebIdentity"],
						Condition: {
							StringEquals: {
								"token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
								"token.actions.githubusercontent.com:sub":
									"repo:MapleTechLabs@282671153/smart-alerts@1499479535:ref:refs/heads/main",
							},
						},
					},
				],
			},
			inlinePolicies: {
				publish: {
					Version: "2012-10-17",
					Statement: [
						{ Effect: "Allow", Action: ["ecr:GetAuthorizationToken"], Resource: "*" },
						{
							Effect: "Allow",
							Action: [
								"ecr:BatchCheckLayerAvailability",
								"ecr:BatchGetImage",
								"ecr:InitiateLayerUpload",
								"ecr:UploadLayerPart",
								"ecr:CompleteLayerUpload",
								"ecr:PutImage",
								"ecr:DescribeImages",
							],
							Resource: registry.repositoryArn,
						},
					],
				},
			},
		})
		if (phase === "bootstrap") return
		const digest = yield* requiredPlain("MAPLE_SHADOW_DIGEST")
		if (!token) return yield* invalid("Missing shadow service identity")
		const secret = ecsSecrets("shadow", name("shadow"), tags)
		const key = yield* secret("shadow-internal-token", token)
		// Its own traces go to Maple's own org. The key only writes telemetry.
		const { otelIngestKey } = yield* resolveAs("smart-alerts", smartAlertsSecrets)
		const telemetryKey = yield* secret("shadow-otel-ingest-key", otelIngestKey)
		const { MAPLE_ENDPOINT: telemetryEndpoint } = yield* plainWithDefault(
			"MAPLE_ENDPOINT",
			prdOrigin("ingest"),
		)
		if (!/^sha256:[a-f0-9]{64}$/.test(digest)) {
			return yield* invalid("Invalid shadow image digest")
		}
		const bucketName = `maple-shadow-${region}-${account}`
		const arn = `arn:aws:s3:::${bucketName}`
		const bucket = yield* AWS.S3.Bucket("shadow-state", {
			bucketName,
			publicAccessBlock: S3_PUBLIC_ACCESS_BLOCK,
			encryption: { sseAlgorithm: "AES256" },
			lifecycleRules: [
				{
					ID: "expire-inactive",
					Status: "Enabled",
					Filter: { Prefix: "shadow/" },
					Expiration: { Days: 8 },
				},
			],
			policy: [denyInsecureTransportStatement(arn)],
			tags,
		}).pipe(RemovalPolicy.retain())
		const access = yield* AWS.IAM.Policy("shadow-access", {
			policyName: name("shadow-state"),
			policyDocument: {
				Version: "2012-10-17",
				Statement: [
					{
						Effect: "Allow",
						Action: ["s3:GetObject", "s3:PutObject"],
						Resource: [`${arn}/shadow/*`],
					},
					// GetObject on an absent key must return NoSuchKey, never mask a 403 as a cold start.
					{ Effect: "Allow", Action: ["s3:ListBucket"], Resource: [arn] },
				],
			},
			tags,
		})
		const sg = yield* AWS.EC2.SecurityGroup("shadow-task-sg", {
			groupName: name("shadow-task"),
			description: "Maple shadow scoring - outbound only",
			ingress: [],
			vpcId: network.vpcId,
		})
		const cluster = yield* AWS.ECS.Cluster("shadow-cluster", { clusterName: name("shadow"), tags })
		yield* AWS.ECS.Service("shadow-worker", {
			cluster,
			serviceName: name("shadow"),
			image: `${account}.dkr.ecr.${awsRegion}.amazonaws.com/${name("smart-alerts")}@${digest}`,
			mirror: false,
			runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
			command: ["--managed", "--environment", "production"],
			// Every paying org's scorer, with a week of its history, stays in this task's memory.
			cpu: 1024,
			memory: 4096,
			desiredCount: 1,
			deploymentConfiguration: {
				minimumHealthyPercent: 0,
				maximumPercent: 100,
				deploymentCircuitBreaker: { enable: true, rollback: true },
			},
			taskRoleManagedPolicyArns: [access.policyArn],
			env: {
				MAPLE_ENVIRONMENT: resolveDeploymentEnvironment(stage),
				MAPLE_ENDPOINT: telemetryEndpoint,
				OTEL_RESOURCE_ATTRIBUTES: `maple.region=${region},cloud.provider=aws`,
				// Stamp the pinned image digest (or explicit SHADOW_COMMIT_SHA) instead of the
				// repo-wide commit SHA so unrelated merges do not restart this singleton.
				...(yield* optionalPlain("SHADOW_COMMIT_SHA")),
				MAPLE_SHADOW_DIGEST: digest,
				CHECKPOINT_BUCKET: bucket.bucketName,
				OPENBLAS_NUM_THREADS: "1",
			},
			secrets: { SHADOW_INTERNAL_TOKEN: key.secretArn, MAPLE_INGEST_KEY: telemetryKey.secretArn },
			vpcId: network.vpcId,
			subnets: network.publicSubnetIds,
			securityGroups: [sg.groupId],
			assignPublicIp: true,
			logging: { retention: "14 days" },
			tags,
		})
	})
