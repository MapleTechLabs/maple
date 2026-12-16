import * as AWS from "@alchemy.run/aws"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { ConfigError } from "effect/Config"
import { SourceError } from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import { ecsSecrets } from "@maple/infra/aws"
import { resolveDeploymentEnvironment, type MapleStackContext } from "@maple/infra/cloudflare"
import { resolveAs } from "@maple/infra/secret-guard"
import { ShadowApiKey } from "@maple/infra/secrets"
import { commitShaEnv, optionalPlain, requiredPlain } from "@maple/infra/env"

const invalid = (message: string) =>
	Effect.fail(new ConfigError(new SourceError({ message, cause: message })))

// The private build can only upload layers to this one repository. It cannot
// update the running task, read its secrets or fetch any checkpoint.
export const createShadowWorker = (
	network: Pick<AWS.EC2.Network, "vpcId" | "publicSubnetIds">,
	stage: MapleStackContext["stage"],
	region: MapleStackContext["region"],
) =>
	Effect.gen(function* () {
		const { MAPLE_SHADOW_PHASE: phase } = yield* optionalPlain("MAPLE_SHADOW_PHASE")
		if (!phase) return
		if (phase !== "bootstrap" && phase !== "run") return yield* invalid("Invalid shadow phase")
		const account = yield* requiredPlain("AWS_ACCOUNT_ID")
		if (!/^\d{12}$/.test(account)) return yield* invalid("Invalid shadow AWS account")
		const tags = { Service: "maple-smart-alerts", Region: "us" }
		const registry = yield* AWS.ECR.Repository("shadow-images", {
			repositoryName: "maple-smart-alerts",
			imageTagMutability: "IMMUTABLE",
			scanOnPush: true,
			tags,
		}).pipe(RemovalPolicy.retain())
		yield* AWS.IAM.Role("shadow-publish", {
			roleName: "maple-shadow-publish",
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
		const apiKey = yield* resolveAs("smart-alerts", ShadowApiKey.requiredValue)
		const key = yield* ecsSecrets("maple-shadow", tags)("shadow-api-key", apiKey)
		const org = yield* requiredPlain("MAPLE_SHADOW_ORG_ARN")
		const prefix = `arn:aws:secretsmanager:us-east-1:${account}:secret:maple-shadow/`
		if (!/^sha256:[a-f0-9]{64}$/.test(digest) || !new RegExp(`^${prefix}org-[a-zA-Z0-9]{6}$`).test(org)) {
			return yield* invalid("Invalid shadow image or Secrets Manager references")
		}
		const bucketName = `maple-shadow-us-${account}`
		const arn = `arn:aws:s3:::${bucketName}`
		const bucket = yield* AWS.S3.Bucket("shadow-state", {
			bucketName,
			publicAccessBlock: {
				blockPublicAcls: true,
				blockPublicPolicy: true,
				ignorePublicAcls: true,
				restrictPublicBuckets: true,
			},
			encryption: { sseAlgorithm: "AES256" },
			lifecycleRules: [
				{
					ID: "expire-inactive",
					Status: "Enabled",
					Filter: { Prefix: "shadow/" },
					Expiration: { Days: 8 },
				},
			],
			policy: [
				{
					Sid: "DenyInsecureTransport",
					Effect: "Deny",
					Principal: "*",
					Action: ["s3:*"],
					Resource: [arn, `${arn}/*`],
					Condition: { Bool: { "aws:SecureTransport": "false" } },
				},
			],
			tags,
		}).pipe(RemovalPolicy.retain())
		const access = yield* AWS.IAM.Policy("shadow-access", {
			policyName: "maple-shadow-state",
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
			groupName: "maple-shadow-task",
			description: "Maple shadow scoring - outbound only",
			ingress: [],
			vpcId: network.vpcId,
		})
		const cluster = yield* AWS.ECS.Cluster("shadow-cluster", { clusterName: "maple-shadow", tags })
		yield* AWS.ECS.Service("shadow-worker", {
			cluster,
			serviceName: "maple-shadow",
			image: `${account}.dkr.ecr.us-east-1.amazonaws.com/maple-smart-alerts@${digest}`,
			mirror: false,
			runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
			command: ["--managed", "--environment", "production"],
			cpu: 512,
			memory: 1024,
			desiredCount: 1,
			deploymentConfiguration: {
				minimumHealthyPercent: 0,
				maximumPercent: 100,
				deploymentCircuitBreaker: { enable: true, rollback: true },
			},
			taskRoleManagedPolicyArns: [access.policyArn],
			env: {
				MAPLE_ENVIRONMENT: resolveDeploymentEnvironment(stage),
				OTEL_RESOURCE_ATTRIBUTES: `maple.region=${region},cloud.provider=aws`,
				...(yield* commitShaEnv()),
				CHECKPOINT_BUCKET: bucket.bucketName,
				OPENBLAS_NUM_THREADS: "1",
			},
			secrets: { MAPLE_API_KEY: key.secretArn, MAPLE_ORG: org },
			vpcId: network.vpcId,
			subnets: network.publicSubnetIds,
			securityGroups: [sg.groupId],
			assignPublicIp: true,
			logging: { retention: "14 days" },
			tags,
		})
	})
