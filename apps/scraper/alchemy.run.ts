import { resolve } from "node:path"
import * as AWS from "@alchemy.run/aws"
import * as Command from "alchemy/Command"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ecsSecrets } from "@maple/infra/aws"
import {
	prdOrigin,
	resolveDeploymentEnvironment,
	resolveWorkerName,
	type MapleStackContext,
} from "@maple/infra/cloudflare"
import { commitShaEnv, plainWithDefault } from "@maple/infra/env"
import { resolveAs } from "@maple/infra/secret-guard"
import { scraperSecrets } from "./alchemy/secrets.ts"

/** Absolute on purpose: alchemy has changed how a relative `dockerfile` resolves (docs/infra.md). */
const BUNDLE_DOCKERFILE = resolve(import.meta.dirname, "Dockerfile.prebuilt")

/** Port of the `/health` endpoint (`PORT` in `apps/scraper/src/Env.ts`). */
const SCRAPER_PORT = 3475

export interface CreateMapleScraperOptions extends Pick<MapleStackContext, "stage" | "region" | "profile"> {
	/** The ingest VPC: a second `AWS.EC2.Network` in one stack fights over the internet gateway. */
	network: Pick<AWS.EC2.Network, "vpcId" | "publicSubnetIds">
	/** Public API origin serving `/api/internal/scrape-*`. */
	apiUrl: string
	/** Public ingest origin the scraped metrics are posted to (the ALB admits only Cloudflare). */
	ingestUrl: string
}

/**
 * The Prometheus scraper on ECS Fargate: a singleton Bun process with no inbound traffic.
 * It shares ingest's VPC and reaches the API and ingest through their public hostnames.
 */
export const createMapleScraper = ({
	stage,
	region,
	profile,
	network,
	apiUrl,
	ingestUrl,
}: CreateMapleScraperOptions) =>
	Effect.gen(function* () {
		const name = (base: string) => resolveWorkerName(base, stage, region)
		const tags = { Service: "maple-scraper", Region: region }

		// No ingress: the scraper only calls out. `/health` is probed from inside the task.
		const taskSecurityGroup = yield* AWS.EC2.SecurityGroup("scraper-task-sg", {
			vpcId: network.vpcId,
			groupName: name("scraper-task"),
			description: "Maple Prometheus scraper - egress only",
			ingress: [],
		})

		const cluster = yield* AWS.ECS.Cluster("scraper-cluster", {
			clusterName: name("scraper"),
			tags,
		})

		const secret = ecsSecrets("scraper", name("scraper"), tags)
		const secrets = yield* resolveAs("scraper", scraperSecrets)
		const internalToken = yield* secret("internal-token", secrets.internalToken)
		const otelIngestKey = yield* secret("otel-ingest-key", secrets.otelIngestKey)
		const probeSdkKey = Option.isSome(secrets.probeSdkKey)
			? yield* secret("probe-sdk-key", secrets.probeSdkKey.value)
			: undefined

		// Bundle into `apps/scraper/dist` inside the Alchemy graph so deploys build on demand
		// and skip the bundle when scraper sources and lockfile are unchanged (and on destroy).
		const bundle = yield* Command.Build("scraper-bundle", {
			command: "bun run bundle",
			cwd: import.meta.dirname,
			outdir: "dist",
			memo: {
				include: ["src/**", "package.json", "../../packages/*/src/**", "../../lib/*/src/**"],
				lockfile: true,
			},
		})

		// Its own telemetry goes to the internal org's ingest, like the Workers' (US even for EU).
		const { MAPLE_ENDPOINT: telemetryEndpoint } = yield* plainWithDefault(
			"MAPLE_ENDPOINT",
			prdOrigin("ingest"),
		)

		yield* AWS.ECS.Service("scraper", {
			cluster,
			serviceName: name("scraper"),

			context: bundle.outdir,
			dockerfile: BUNDLE_DOCKERFILE,
			runtimePlatform: { cpuArchitecture: "ARM64", operatingSystemFamily: "LINUX" },
			cpu: profile.scraper.taskSize.cpu,
			memory: profile.scraper.taskSize.memory,

			// Singleton: two copies would scrape every target twice. 0%/100% stops the old task
			// first, a gap of one scrape interval per deploy.
			desiredCount: 1,
			deploymentConfiguration: {
				minimumHealthyPercent: 0,
				maximumPercent: 100,
				deploymentCircuitBreaker: { enable: true, rollback: true },
			},

			vpcId: network.vpcId,
			subnets: network.publicSubnetIds,
			securityGroups: [taskSecurityGroup.groupId],
			// No NAT in the ingest VPC, so the task needs a public IP to reach anything.
			assignPublicIp: true,

			// Liveness only: any answer counts, so ECS replaces a process whose server no longer
			// responds. `/health`'s 503 means the API is unreachable, not that this task is stuck.
			// The image has no curl; bun does the probe. Starting `bun -e` on a busy 0.5 vCPU task
			// can take seconds, so the probe gets 10s and five misses (~2.5 min) before a replace.
			healthCheck: {
				command: [
					"CMD",
					"bun",
					"-e",
					`fetch("http://127.0.0.1:${SCRAPER_PORT}/health").then(() => process.exit(0), () => process.exit(1))`,
				],
				interval: "30 seconds",
				timeout: "10 seconds",
				retries: 5,
				startPeriod: "60 seconds",
			},

			logging: { retention: "30 days" },

			secrets: {
				SD_INTERNAL_TOKEN: internalToken.secretArn,
				MAPLE_INGEST_KEY: otelIngestKey.secretArn,
				...(probeSdkKey ? { MAPLE_PROBE_SDK_KEY: probeSdkKey.secretArn } : undefined),
			},

			env: {
				MAPLE_API_URL: apiUrl,
				MAPLE_INGEST_URL: ingestUrl,
				PORT: String(SCRAPER_PORT),
				MAPLE_ENDPOINT: telemetryEndpoint,
				MAPLE_ENVIRONMENT: resolveDeploymentEnvironment(stage),
				OTEL_RESOURCE_ATTRIBUTES: `maple.region=${region},cloud.provider=aws`,
				// `SCRAPER_COMMIT_SHA` (prd) is the scraper's own revision so unrelated commits
				// do not force a 0%/100% singleton restart and scrape gap.
				...(yield* commitShaEnv("SCRAPER_COMMIT_SHA")),
			},

			tags,
		})
	})
