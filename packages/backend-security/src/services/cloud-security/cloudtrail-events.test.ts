import { expect, it } from "vitest"
import { DateTime, Option, Schema, String as Str } from "effect"
import { cloudTrailAuditEvent } from "./cloudtrail-events"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const at = DateTime.toDateUtc(DateTime.makeUnsafe("2026-11-10T00:00:00Z"))

const mapped = (record: Record<string, unknown>) =>
	Option.getOrUndefined(
		cloudTrailAuditEvent("111111111111", {
			EventId: "e-1",
			EventTime: at,
			CloudTrailEvent: encodeJson(record),
		}),
	)

it("identifies people and workloads behind CloudTrail sessions", () => {
	{
		// reads an Identity Center session as the person behind it
		const event = mapped({
			eventSource: "iam.amazonaws.com",
			eventName: "AttachRolePolicy",
			sourceIPAddress: "203.0.113.7",
			userIdentity: {
				type: "AssumedRole",
				arn: "arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_Admin_abc/alice@example.com",
				sessionContext: { sessionIssuer: { userName: "AWSReservedSSO_Admin_abc" } },
			},
			resources: [{ ARN: "arn:aws:iam::111111111111:role/app", type: "AWS::IAM::Role" }],
		})
		expect.soft(event?.actor).toMatchObject({ type: "user", name: "alice@example.com" })
		expect.soft(event?.category).toBe("permission")
		expect.soft(event?.target).toMatchObject({
			type: "AWS::IAM::Role",
			id: "arn:aws:iam::111111111111:role/app",
		})
		expect.soft(event?.originIp).toBe("203.0.113.7")
		expect.soft(event?.occurredAtMs).toBe(at.getTime())
	}

	{
		// reads a federated session named by an email as the person, and a workload's as a service
		const actor = (session: string) =>
			mapped({
				eventSource: "s3.amazonaws.com",
				eventName: "DeleteBucket",
				userIdentity: {
					type: "AssumedRole",
					arn: `arn:aws:sts::111111111111:assumed-role/OktaAdmin/${session}`,
					sessionContext: { sessionIssuer: { userName: "OktaAdmin" } },
				},
			})?.actor
		expect.soft(actor("dana@example.com")).toMatchObject({ type: "user", name: "dana@example.com" })
		expect.soft(actor("i-0abc123")).toMatchObject({ type: "service", name: "i-0abc123" })
	}

	{
		// tells Identity Center users apart by their identity store user id
		const event = mapped({
			eventSource: "s3.amazonaws.com",
			eventName: "DeleteBucket",
			userIdentity: {
				type: "IdentityCenterUser",
				onBehalfOf: {
					userId: "u-123",
					identityStoreArn: "arn:aws:identitystore::111111111111:identitystore/d-1",
				},
			},
		})
		expect.soft(event?.actor).toEqual({
			type: "user",
			id: "arn:aws:identitystore::111111111111:identitystore/d-1/u-123",
			name: "u-123",
		})
	}
})

it("classifies CloudTrail failures, denials, configuration and permission changes", () => {
	// reads a failed MFA or role-switch step as a failure, though it has no error code
	for (const eventName of ["CheckMfa", "SwitchRole"]) {
		const step = mapped({
			eventSource: "signin.amazonaws.com",
			eventName,
			userIdentity: { type: "IAMUser", userName: "bob" },
			responseElements: { [eventName]: "Failure" },
		})
		expect.soft(step, eventName).toMatchObject({ category: "authentication", outcome: "failure" })
	}
	{
		// files network exposure changes as configuration, and an ACL change as a permission
		const category = (eventSource: string, eventName: string) =>
			mapped({ eventSource, eventName, userIdentity: { type: "IAMUser", userName: "bob" } })?.category
		expect.soft(category("ec2.amazonaws.com", "AuthorizeSecurityGroupIngress")).toBe("configuration")
		expect.soft(category("ec2.amazonaws.com", "CreateNetworkAclEntry")).toBe("configuration")
		expect.soft(category("ec2.amazonaws.com", "DeleteFlowLogs")).toBe("configuration")
		expect.soft(category("s3.amazonaws.com", "PutBucketAcl")).toBe("permission")
		expect.soft(category("ec2.amazonaws.com", "RunInstances")).toBe("resource")
	}

	{
		// reads a failed console sign-in as a failure, and a refused call as denied
		const login = mapped({
			eventSource: "signin.amazonaws.com",
			eventName: "ConsoleLogin",
			userIdentity: { type: "Root", arn: "arn:aws:iam::111111111111:root" },
			responseElements: { ConsoleLogin: "Failure" },
			errorMessage: "Failed authentication",
		})
		expect.soft(login).toMatchObject({
			category: "authentication",
			outcome: "failure",
			actor: { name: "root" },
		})
		const refused = mapped({
			eventSource: "ec2.amazonaws.com",
			eventName: "RunInstances",
			userIdentity: { type: "IAMUser", userName: "bob" },
			errorCode: "Client.UnauthorizedOperation",
		})
		expect.soft(refused).toMatchObject({
			category: "resource",
			outcome: "denied",
			outcomeReason: "Client.UnauthorizedOperation",
		})
	}
})

it("filters AWS service activity and bounds the recorded request and response", () => {
	{
		// keeps an AWS service address out of the origin IP
		const event = mapped({
			eventSource: "kms.amazonaws.com",
			eventName: "ScheduleKeyDeletion",
			sourceIPAddress: "cloudformation.amazonaws.com",
			userIdentity: { type: "IAMUser", userName: "bob" },
		})
		expect.soft(event).toMatchObject({ category: "credential", action: "kms:ScheduleKeyDeletion" })
		expect.soft(event?.originIp).toBeUndefined()
	}

	// leaves out AWS acting on its own and role-session plumbing
	expect
		.soft(
			mapped({
				eventSource: "s3.amazonaws.com",
				eventName: "PutObject",
				userIdentity: { type: "AWSService" },
			}),
		)
		.toBeUndefined()
	expect
		.soft(
			mapped({
				eventSource: "sts.amazonaws.com",
				eventName: "AssumeRole",
				userIdentity: { type: "IAMUser" },
			}),
		)
		.toBeUndefined()

	{
		// keeps a large record's identity but drops its request and response past 32 KB
		const event = mapped({
			eventSource: "lambda.amazonaws.com",
			eventName: "UpdateFunctionCode",
			userIdentity: { type: "IAMUser", userName: "bob" },
			requestParameters: { zipFile: Str.repeat(40 * 1024)("x") },
			responseElements: { ok: true },
		})
		expect.soft(event?.raw).toMatchObject({
			eventName: "UpdateFunctionCode",
			userIdentity: { userName: "bob" },
		})
		expect.soft(event?.raw?.["requestParameters"]).toBeUndefined()
	}
})
