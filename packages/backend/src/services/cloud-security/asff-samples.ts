// A consolidated control finding as Security Hub reports it, trimmed from its documentation's sample.
export const IAM6_CONTROL_FINDING = {
	SchemaVersion: "2018-10-08",
	Id: "arn:aws:securityhub:us-east-1:111111111111:security-control/IAM.6/finding/0e7c4b5a-7c5d-4a9e-8b4e-2a9c1f3d6e71",
	ProductArn: "arn:aws:securityhub:us-east-1::product/aws/securityhub",
	ProductName: "Security Hub",
	CompanyName: "AWS",
	GeneratorId: "security-control/IAM.6",
	AwsAccountId: "111111111111",
	Region: "us-east-1",
	Types: ["Software and Configuration Checks/Industry and Regulatory Standards"],
	FirstObservedAt: "2026-11-01T00:00:00.000Z",
	LastObservedAt: "2026-11-16T10:00:00.000Z",
	CreatedAt: "2026-11-01T00:00:00.000Z",
	UpdatedAt: "2026-11-16T11:00:00.000Z",
	Severity: { Label: "CRITICAL", Normalized: 90, Original: "CRITICAL" },
	Title: "Hardware MFA should be enabled for the root user",
	Description: "This control checks whether your AWS account is enabled to use a hardware MFA device.",
	Remediation: {
		Recommendation: {
			Text: "For information on how to correct this issue, consult the AWS Security Hub controls documentation.",
			Url: "https://docs.aws.amazon.com/console/securityhub/IAM.6/remediation",
		},
	},
	Resources: [
		{ Type: "AwsAccount", Id: "AWS::::Account:111111111111", Partition: "aws", Region: "us-east-1" },
	],
	Compliance: {
		Status: "FAILED",
		SecurityControlId: "IAM.6",
		RelatedRequirements: [
			"CIS AWS Foundations Benchmark v1.2.0/1.14",
			"CIS AWS Foundations Benchmark v1.4.0/1.6",
			"CIS AWS Foundations Benchmark v3.0.0/1.6",
			"NIST.800-53.r5 AC-2(1)",
		],
		AssociatedStandards: [
			{ StandardsId: "standards/cis-aws-foundations-benchmark/v/3.0.0" },
			{ StandardsId: "standards/nist-800-53/v/5.0.0" },
		],
	},
	WorkflowState: "NEW",
	Workflow: { Status: "NEW" },
	RecordState: "ACTIVE",
} as const
