/** The resource in the AWS console, where the page cannot follow (as the Foldkit resource view). */
import type { AwsInfraKindId } from "@maple/domain/aws-infra"
import { String as Str } from "effect"

// The region becomes the console's hostname and comes from the URL, so only a real region links.
export const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/
export const AWS_ACCOUNT = /^\d{12}$/

export const consoleHref = (
	kind: AwsInfraKindId,
	name: string,
	region: string,
	cluster: string,
	account: string | undefined,
) => {
	const base = `https://${region}.console.aws.amazon.com`
	const q = `region=${encodeURIComponent(region)}`
	const id = encodeURIComponent(name)
	switch (kind) {
		case "ecs":
			return `${base}/ecs/v2/clusters/${encodeURIComponent(cluster)}/services/${id}/health?${q}`
		case "ec2":
			return `${base}/ec2/home?${q}#InstanceDetails:instanceId=${id}`
		// A load balancer opens by its ARN, which its name and account make; without one, a search.
		case "loadBalancers":
			return account === undefined
				? `${base}/ec2/home?${q}#LoadBalancers:search=${encodeURIComponent(Str.split("/")(name)[1] ?? name)}`
				: `${base}/ec2/home?${q}#LoadBalancer:loadBalancerArn=${encodeURIComponent(`arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/${name}`)}`
		case "rds":
			return `${base}/rds/home?${q}#database:id=${id}`
		case "lambda":
			return `${base}/lambda/home?${q}#/functions/${id}`
		// A queue opens by its URL, which needs the account.
		case "sqs":
			return account === undefined
				? `${base}/sqs/v3/home?${q}#/queues`
				: `${base}/sqs/v3/home?${q}#/queues/${encodeURIComponent(`https://sqs.${region}.amazonaws.com/${account}/${name}`)}`
	}
}
