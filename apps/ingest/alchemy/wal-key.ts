import type { PolicyDocument } from "@alchemy.run/aws/IAM"

/**
 * Key administration for the account root. No `kms:CreateGrant` and no data-key or decrypt
 * actions: a grant would hand the key's use to a principal this policy does not name.
 */
const ADMIN_ACTIONS = [
	"kms:CreateAlias",
	"kms:DeleteAlias",
	"kms:UpdateAlias",
	"kms:Describe*",
	"kms:Get*",
	"kms:List*",
	"kms:Enable*",
	"kms:Disable*",
	"kms:Put*",
	"kms:Update*",
	"kms:RevokeGrant",
	"kms:RetireGrant",
	"kms:TagResource",
	"kms:UntagResource",
	"kms:ScheduleKeyDeletion",
	"kms:CancelKeyDeletion",
	"kms:RotateKeyOnDemand",
]

/** The account id in an IAM role ARN (`arn:aws:iam::<account>:role/<name>`). */
const accountOf = (roleArn: string) => roleArn.split(":")[4] ?? ""

/**
 * The WAL key's policy: only the gateway's task role may encrypt and decrypt through S3 in
 * `region` for `bucketName`, and nobody else may use the key for data operations at all.
 *
 * `kms:EncryptionContext:aws:s3:arn` carries the bucket ARN when S3 Bucket Keys are enabled
 * (`bucketKeyEnabled: true`) and the object ARN (`bucket/*`) for object-level keys, so both
 * forms for this bucket are permitted. `kms:DescribeKey` carries no encryption context and is
 * scoped to `kms:ViaService` separately.
 */
export const walKeyPolicy = ({
	region,
	bucketName,
	taskRoleArn,
}: {
	region: string
	bucketName: string
	taskRoleArn: string
}): PolicyDocument => ({
	Version: "2012-10-17",
	Statement: [
		{
			Sid: "KeyAdministration",
			Effect: "Allow",
			Principal: { AWS: `arn:aws:iam::${accountOf(taskRoleArn)}:root` },
			Action: ADMIN_ACTIONS,
			Resource: "*",
		},
		{
			Sid: "WalSegmentsThroughS3",
			Effect: "Allow",
			Principal: { AWS: [taskRoleArn] },
			Action: ["kms:Decrypt", "kms:GenerateDataKey"],
			Resource: "*",
			Condition: {
				StringEquals: { "kms:ViaService": `s3.${region}.amazonaws.com` },
				ArnLike: {
					"kms:EncryptionContext:aws:s3:arn": [
						`arn:aws:s3:::${bucketName}`,
						`arn:aws:s3:::${bucketName}/*`,
					],
				},
			},
		},
		{
			Sid: "DescribeWalKeyThroughS3",
			Effect: "Allow",
			Principal: { AWS: [taskRoleArn] },
			Action: ["kms:DescribeKey"],
			Resource: "*",
			Condition: { StringEquals: { "kms:ViaService": `s3.${region}.amazonaws.com` } },
		},
	],
})
