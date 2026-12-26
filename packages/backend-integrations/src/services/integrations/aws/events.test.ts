import { Array as Arr, Record, Schema } from "effect"
import { AwsAccountId, AwsConnectionId } from "@maple/primitives"
import { awsSetupPlan } from "@maple/domain/aws"
import { expect, it } from "vitest"
import { AWS_EVENTS, awsEventModuleOf, awsEventModulesOf, awsEventPattern } from "./events"
import { renderAwsCloudFormation, renderAwsEventsForwarderCloudFormation } from "./setup"

const connectionId = Schema.decodeSync(AwsConnectionId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8")
const eventModules = Arr.dedupe(Arr.map(AWS_EVENTS, (spec) => spec.module))
const decodeRules = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			Resources: Schema.Record(
				Schema.String,
				Schema.Struct({
					Type: Schema.String,
					Properties: Schema.Struct({ EventPattern: Schema.optionalKey(Schema.Unknown) }),
				}),
			),
		}),
	),
)
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

it("routes every event a rule forwards to the module that asked for it", () => {
	for (const spec of AWS_EVENTS)
		for (const detailType of spec.detailTypes)
			expect.soft(awsEventModuleOf(spec.source, detailType)).toMatchObject({ value: spec.module })
	expect.soft(awsEventModuleOf("aws.guardduty", "Something Else")).toMatchObject({ _tag: "None" })
	expect.soft(awsEventModulesOf(["cost", "audit"])).toEqual([])
})

it("keeps each rule within EventBridge's 2048 character pattern limit", () => {
	for (const module of eventModules)
		expect.soft(encodeJson(awsEventPattern(module)).length, module).toBeLessThanOrEqual(2048)
})

it("forwards the same events from every region as from the main stack's", () => {
	const plan = awsSetupPlan({
		connectionId,
		accountId: Schema.decodeSync(AwsAccountId)("123456789012"),
		issuer: "https://api.maple.test/oidc/aws",
		modules: eventModules,
	})
	const patterns = (template: string) =>
		Arr.flatMap(Record.toEntries(decodeRules(template).Resources), ([id, resource]) =>
			resource.Type === "AWS::Events::Rule" ? [[id, resource.Properties.EventPattern]] : [],
		)
	const main = patterns(
		renderAwsCloudFormation(connectionId, plan, { endpoint: "https://api.maple.test/e" }),
	)
	expect(main).toHaveLength(eventModules.length)
	// Stacks already deployed have the security rule under this id.
	expect(main).toContainEqual(["FindingsRule", awsEventPattern("security")])
	expect(patterns(renderAwsEventsForwarderCloudFormation(connectionId, eventModules))).toEqual(main)
})
