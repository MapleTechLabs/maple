import { type AwsMetricNamespace } from "@maple/primitives"

export const NAMESPACE_LABEL = {
	"AWS/ECS": "ECS",
	"ECS/ContainerInsights": "ECS Container Insights",
	"AWS/ApplicationELB": "Application Load Balancer",
	"AWS/NetworkELB": "Network Load Balancer",
	"AWS/RDS": "RDS",
	"AWS/Lambda": "Lambda",
	"AWS/SQS": "SQS",
	"AWS/EC2": "EC2",
	"AWS/DynamoDB": "DynamoDB",
	"AWS/ApiGateway": "API Gateway",
} satisfies Record<AwsMetricNamespace, string>
