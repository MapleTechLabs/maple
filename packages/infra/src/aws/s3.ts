import type * as AWS from "@alchemy.run/aws"

/** Standard private-bucket block applied to every Maple S3 bucket. */
export const S3_PUBLIC_ACCESS_BLOCK = {
	blockPublicAcls: true,
	blockPublicPolicy: true,
	ignorePublicAcls: true,
	restrictPublicBuckets: true,
} as const

/** Refuses plain-HTTP access to an S3 bucket and its objects. */
export const denyInsecureTransportStatement = (bucketArn: string): AWS.IAM.PolicyStatement => ({
	Sid: "DenyInsecureTransport",
	Effect: "Deny",
	Principal: "*",
	Action: ["s3:*"],
	Resource: [bucketArn, `${bucketArn}/*`],
	Condition: { Bool: { "aws:SecureTransport": "false" } },
})
