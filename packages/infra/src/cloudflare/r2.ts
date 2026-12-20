import * as Cloudflare from "@alchemy.run/cloudflare"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { type MapleRegion, REGION_INFRA } from "../region.ts"
import type { MapleDeployment } from "./stage.ts"
import { stageProps } from "./stack.ts"

/**
 * Jurisdiction prop for a regional R2 bucket (`{ jurisdiction: "eu" }` on EU, `{}` on US).
 * Never add or change `jurisdiction` on an existing bucket: Cloudflare replaces the bucket.
 */
export const regionalR2Jurisdiction = (
	region: MapleRegion,
): Pick<Cloudflare.R2.BucketProps, "jurisdiction"> =>
	REGION_INFRA[region].storageJurisdiction === undefined
		? {}
		: { jurisdiction: REGION_INFRA[region].storageJurisdiction }

/**
 * Stage-named, jurisdiction-aware R2 bucket helper. `retain` defaults to `true` so customer data
 * is never physically deleted on replace or teardown unless explicitly opted out.
 */
export const mapleR2Bucket = (
	id: string,
	base: string,
	options?: {
		readonly retain?: boolean
		readonly extra?: (
			name: string,
			deployment: MapleDeployment,
		) => Omit<Cloudflare.R2.BucketProps, "name" | "jurisdiction">
	},
) => {
	const bucket = Cloudflare.R2.Bucket(
		id,
		stageProps<Cloudflare.R2.BucketProps>(base, (name, deployment) => ({
			name,
			...regionalR2Jurisdiction(deployment.region),
			...(options?.extra?.(name, deployment) ?? undefined),
		})),
	)
	return (options?.retain ?? true) ? bucket.pipe(RemovalPolicy.retain()) : bucket
}
