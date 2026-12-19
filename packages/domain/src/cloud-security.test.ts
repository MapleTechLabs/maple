import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { cloudResourceCandidates } from "./cloud-security"

const valuesOn = (resourceId: string, resourceType: string, key: string) =>
	Arr.map(
		Arr.filter(
			cloudResourceCandidates({
				resourceId,
				resourceType,
				accountId: "111111111111",
				region: "us-east-1",
			}),
			(candidate) => candidate.key === key,
		),
		(candidate) => candidate.value,
	)

it("cloudResourceCandidates", () => {
	// matches a Lambda by its function name, never by a version or alias
	const arn = "arn:aws:lambda:us-east-1:111111111111:function:checkout:prod"
	expect.soft(valuesOn(arn, "AwsLambdaFunction", "faas.name")).toEqual(["checkout"])
	expect.soft(valuesOn(arn, "AwsLambdaFunction", "k8s.cluster.name")).toEqual([])
	expect
		.soft(
			Arr.map(
				cloudResourceCandidates({
					resourceId: arn,
					resourceType: "",
					accountId: "111111111111",
					region: "us-east-1",
				}),
				(c) => c.value,
			),
		)
		.not.toContain("prod")

	// matches an EC2 instance ARN on host.id and an EKS cluster ARN on its cluster name
	expect
		.soft(
			valuesOn(
				"arn:aws:ec2:us-east-1:111111111111:instance/i-0abc12345678",
				"AwsEc2Instance",
				"host.id",
			),
		)
		.toEqual(["i-0abc12345678"])
	expect
		.soft(
			valuesOn(
				"arn:aws:eks:us-east-1:111111111111:cluster/payments",
				"AwsEksCluster",
				"k8s.cluster.name",
			),
		)
		.toEqual(["payments"])

	// keeps an IAM role's name out of every name attribute
	const candidates = cloudResourceCandidates({
		resourceId: "arn:aws:iam::111111111111:role/admin",
		resourceType: "AwsIamRole",
		accountId: "111111111111",
		region: "us-east-1",
	})
	expect.soft(Arr.map(candidates, (candidate) => candidate.value)).not.toContain("admin")

	// reads a bare id only where its type says what it is
	expect.soft(valuesOn("i-0abc12345678", "Instance", "host.id")).toEqual(["i-0abc12345678"])
	expect.soft(valuesOn("cart-fn", "Lambda", "faas.name")).toEqual(["cart-fn"])
	// An instance-shaped Lambda name is still a function name.
	expect.soft(valuesOn("i-0abc12345678", "Lambda", "faas.name")).toEqual(["i-0abc12345678"])
	expect.soft(valuesOn("i-0abc12345678", "Lambda", "host.id")).toEqual([])
	expect
		.soft(
			cloudResourceCandidates({
				resourceId: "my-bucket",
				resourceType: "S3Bucket",
				accountId: "1",
				region: "us-east-1",
			}),
		)
		.toEqual([])
})
