import { AWS_INFRA_KIND_IDS } from "@maple/domain/aws-infra"
import { Schema } from "effect"

export const KindId = Schema.Literals(AWS_INFRA_KIND_IDS)

/** One kind's metric rows, or that its read failed. */
export const FleetRead = Schema.Struct({
	kind: KindId,
	points: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
			peak: Schema.Number,
			lastSeen: Schema.String,
		}),
	),
	failed: Schema.Boolean,
})

export type FleetRead = typeof FleetRead.Type

export const SparkRead = Schema.Struct({
	kind: KindId,
	points: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			bucket: Schema.String,
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
})

export type SparkRead = typeof SparkRead.Type

export const BucketPoint = Schema.Struct({
	bucket: Schema.String,
	metric: Schema.String,
	total: Schema.Number,
	samples: Schema.Number,
})

export type BucketPoint = typeof BucketPoint.Type
