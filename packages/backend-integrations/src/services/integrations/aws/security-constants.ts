/** The finding events the AWS EventBridge setup rule forwards, by `source` and `detail-type`. */
export const FINDING_EVENT_PATTERN = {
	"aws.guardduty": ["GuardDuty Finding"],
	"aws.securityhub": ["Security Hub Findings - Imported"],
	"aws.inspector2": ["Inspector2 Finding"],
	"aws.access-analyzer": ["Access Analyzer Finding", "Unused Access Finding for IAM entities"],
} as const

/** Security Hub also carries GuardDuty, Inspector and Access Analyzer findings, read from them directly. */
export const AGGREGATED_PRODUCTS = ["GuardDuty", "Inspector", "IAM Access Analyzer"]
