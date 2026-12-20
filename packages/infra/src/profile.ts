import { DEFAULT_MAPLE_REGION } from "./region.ts"
import type { MapleDeployment, MapleDomains } from "./cloudflare/stage.ts"

/**
 * How a deployment reaches the app database: `declared` (deploy-declared PlanetScale roles and
 * Hyperdrive configs on prd), `managed` (from `MAPLE_PG_URL`, dev), or `preview` (a Neon branch
 * per PR, migrated by its deploy). See docs/infra.md.
 */
export type MapleDatabaseMode = "declared" | "managed" | "preview"

/** Per-Hyperdrive connection budgets for declared prd databases (`originConnectionLimit`). */
export interface MapleDbPoolBudgets {
	readonly api: number
	/** When set, `ai` gets its own Hyperdrive pool instead of sharing `api`'s. */
	readonly ai: number | undefined
	readonly alerting: number
	/** When set, `pollers` gets its own Hyperdrive pool instead of sharing `alerting`'s. */
	readonly pollers: number | undefined
}

/**
 * The AWS account security baseline (`@maple/infra/security-baseline`). `regional` is AWS Config
 * and GuardDuty in the instance's region; `account` adds the account's one multi-region trail.
 */
export type AwsSecurityBaseline = "none" | "regional" | "account"

export interface TaskSize {
	/** ECS CPU units. 1024 = 1 vCPU. */
	readonly cpu: number
	/** ECS memory in MiB. */
	readonly memory: number
}

/** Target-tracking autoscaling for the ingest service. Shaped to flow straight into alchemy. */
export interface IngestScaling {
	readonly min: number
	readonly max: number
	/** Target average CPU utilization, percent. */
	readonly cpuUtilization: number
	readonly scaleInCooldown: `${number} ${"seconds" | "minutes"}`
	readonly scaleOutCooldown: `${number} ${"seconds" | "minutes"}`
}

/** Everything that differs between deployments, other than names and hostnames. */
export interface MapleProfile {
	readonly database: MapleDatabaseMode
	/** Whether the deploy declares its database branch (PlanetScale on prd, Neon on previews) and migrates it. */
	readonly migratesDatabase: boolean
	/** Which optional parts of the stack this deployment runs. */
	readonly deploys: {
		/** Landing and local-ui are shared across instances: `us` only. */
		readonly sharedApps: boolean
		/** The OTLP gateway on AWS. Dev runs it through docker-compose. */
		readonly ingest: boolean
		/** The OTel collector beside the gateway (`forceCollector` turns it on for one deploy). */
		readonly collector: boolean
		/** Self-hosted Electric. Needs a declared database to replicate from, so not on dev. */
		readonly electric: boolean
		/** The Prometheus scraper on Fargate, in ingest's VPC. One per instance that scrapes. */
		readonly scraper: boolean
		/** The agents' repository sandbox. Dev would pull the multi-gigabyte image. */
		readonly sandbox: boolean
		/** Session-replay payloads as R2 objects instead of inline. Flipping this is the rollback lever. */
		readonly replayBlobs: boolean
		/** prd only: previews and dev share the AWS account and must not own its audit controls. */
		readonly awsSecurityBaseline: AwsSecurityBaseline
	}
	readonly ingest: {
		/** The per-org replay byte budget is process-local, so it scales with this. */
		readonly desiredCount: number
		/** `undefined` keeps a fixed count. */
		readonly scaling: IngestScaling | undefined
		/** Graviton. The c7gd types keep the WAL on local NVMe; a t4g on its root volume (`WAL_STORAGE`). */
		readonly instanceType: "c7gd.large" | "c7gd.medium" | "t4g.small"
		/** One task per host: claims the host's vCPU and most of its memory. Change with `instanceType`. */
		readonly taskSize: TaskSize
		/** 1 GiB everywhere: the collector config's `memory_limiter` is sized for it. */
		readonly collectorTaskSize: TaskSize
		/** Head-sampling of the gateway's own traces, or `undefined` for the default 1.0. */
		readonly selfTraceSampleRatio: string | undefined
	}
	readonly scraper: {
		readonly taskSize: TaskSize
	}
	/** Cloudflare container tiers; named tiers are the only dial alongside an instance type. */
	readonly sandbox: {
		/** Full clones exhaust the smaller tiers' disk. */
		readonly instanceType: "standard-1" | "standard-2"
		/** One container per repository per org: the cap on concurrent repositories. */
		readonly maxInstances: number
		/** The cap on concurrent audit runs that execute code. */
		readonly executorMaxInstances: number
	}
	readonly electric: {
		readonly taskSize: TaskSize
		/** `ELECTRIC_DB_POOL_SIZE`, or `undefined` for Electric's default of 20. */
		readonly dbPoolSize: number | undefined
	}
	/** Hyperdrive origin connection limits per pool on `declared` prd stages. */
	readonly dbPools: MapleDbPoolBudgets | undefined
}

const scaling = (min: number, max: number): IngestScaling => ({
	min,
	max,
	cpuUtilization: 60,
	scaleInCooldown: "5 minutes",
	scaleOutCooldown: "60 seconds",
})

/** US prd: sized from ~1,300 req/s per vCPU, with AZ redundancy. */
const US_PRD: MapleProfile = {
	database: "declared",
	migratesDatabase: true,
	deploys: {
		sharedApps: true,
		ingest: true,
		collector: true,
		electric: true,
		scraper: true,
		sandbox: true,
		replayBlobs: true,
		awsSecurityBaseline: "account",
	},
	ingest: {
		desiredCount: 2,
		// Two hosts for AZ redundancy; scaling absorbs bursts. On c7gd.large the tasks
		// peaked at 25% CPU and 6% memory (Oct 2026).
		scaling: scaling(2, 6),
		instanceType: "c7gd.medium",
		taskSize: { cpu: 1024, memory: 1536 },
		collectorTaskSize: { cpu: 512, memory: 1024 },
		selfTraceSampleRatio: "0.05",
	},
	electric: { taskSize: { cpu: 512, memory: 1024 }, dbPoolSize: undefined },
	scraper: { taskSize: { cpu: 512, memory: 1024 } },
	sandbox: { instanceType: "standard-2", maxInstances: 40, executorMaxInstances: 10 },
	// Dedicated Hyperdrive pools for api, ai, alerting, and pollers (sum = 44, alongside Electric + ingest).
	dbPools: { api: 16, ai: 8, alerting: 12, pollers: 8 },
}

/**
 * EU prd: sized to its own traffic (a fraction of the US). Its cluster runs at
 * `max_connections=25`, shared with two Hyperdrive configs, hence Electric's pool of 4.
 */
const EU_PRD: MapleProfile = {
	...US_PRD,
	database: "declared",
	deploys: { ...US_PRD.deploys, sharedApps: false, awsSecurityBaseline: "regional" },
	ingest: {
		desiredCount: 1,
		scaling: scaling(1, 3),
		instanceType: "c7gd.medium",
		taskSize: { cpu: 1024, memory: 1536 },
		collectorTaskSize: { cpu: 256, memory: 1024 },
		selfTraceSampleRatio: "0.05",
	},
	electric: { taskSize: { cpu: 512, memory: 1024 }, dbPoolSize: 4 },
	// EU cluster max_connections=25: two 8-conn Hyperdrive pools (api+ai+chat+audit, alerting+pollers).
	dbPools: { api: 8, ai: undefined, alerting: 8, pollers: undefined },
}

/** Non-prd sizing; a preview or dev stage never bursts, so a burstable host with a small WAL. */
const SMALL_INGEST: MapleProfile["ingest"] = {
	desiredCount: 1,
	scaling: undefined,
	instanceType: "t4g.small",
	taskSize: { cpu: 1024, memory: 1536 },
	collectorTaskSize: { cpu: 256, memory: 1024 },
	selfTraceSampleRatio: undefined,
}

/** PR previews: the whole stack on a Neon branch of their own, minus the sandbox. */
const PR: MapleProfile = {
	database: "preview",
	migratesDatabase: true,
	deploys: {
		sharedApps: true,
		ingest: true,
		collector: false,
		electric: true,
		// A preview's scrape targets are tested with a local scraper (`bun dev scraper`).
		scraper: false,
		sandbox: false,
		replayBlobs: false,
		awsSecurityBaseline: "none",
	},
	ingest: SMALL_INGEST,
	electric: { taskSize: { cpu: 256, memory: 512 }, dbPoolSize: undefined },
	scraper: { taskSize: { cpu: 256, memory: 512 } },
	sandbox: { instanceType: "standard-1", maxInstances: 5, executorMaxInstances: 2 },
	dbPools: undefined,
}

/** `preview:web` PRs: the Workers on their own Neon and Tinybird branches; on AWS, only an IAM user. */
const PR_WEB: MapleProfile = {
	...PR,
	deploys: { ...PR.deploys, sharedApps: false, ingest: false, electric: false },
}

/** Dev stages: Workers on alchemy's local runtime; everything else runs in docker-compose. */
const DEV: MapleProfile = {
	...PR,
	database: "managed",
	migratesDatabase: false,
	deploys: { ...PR.deploys, ingest: false, electric: false },
}

export interface MapleProfileOptions {
	/** A PR stage deployed from the `preview:web` label (`MAPLE_PREVIEW_WEB_ONLY=1`). */
	readonly webOnlyPreview?: boolean
	/** The collector for one deploy wherever the gateway runs (`MAPLE_DEPLOY_AWS_COLLECTOR=1`). */
	readonly forceCollector?: boolean
}

const baseProfile = ({ stage, region }: MapleDeployment, webOnlyPreview: boolean): MapleProfile => {
	const shared = region === DEFAULT_MAPLE_REGION
	switch (stage.kind) {
		case "prd":
			return shared ? US_PRD : EU_PRD
		case "pr":
			return webOnlyPreview ? PR_WEB : PR
		case "dev":
			return shared ? DEV : { ...DEV, deploys: { ...DEV.deploys, sharedApps: false } }
	}
}

/** The profile for one deployment. PR previews are `us` only (`parseMapleDeployment`). */
export function resolveMapleProfile(
	deployment: MapleDeployment,
	{ webOnlyPreview = false, forceCollector = false }: MapleProfileOptions = {},
): MapleProfile {
	const profile = baseProfile(deployment, webOnlyPreview)
	return forceCollector && profile.deploys.ingest && !profile.deploys.collector
		? { ...profile, deploys: { ...profile.deploys, collector: true } }
		: profile
}

/** The hostnames of what this profile deploys; one for a service it skips would resolve nowhere. */
export const deployedDomains = (domains: MapleDomains, { deploys }: MapleProfile): MapleDomains => {
	const { ingest, electric, landing, local, ...rest } = domains
	return {
		...rest,
		...(deploys.ingest && ingest !== undefined && { ingest }),
		...(deploys.electric && electric !== undefined && { electric }),
		...(deploys.sharedApps && landing !== undefined && { landing }),
		...(deploys.sharedApps && local !== undefined && { local }),
	}
}
