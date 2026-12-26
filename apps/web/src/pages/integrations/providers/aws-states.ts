/** AWS's card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { AWS_MODULE_SPECS } from "@maple/domain/aws"
import type * as Policy from "@maple/domain/policy"
import { V2AwsConnection, V2AwsIngest, V2AwsIntegration, V2AwsSetup } from "@maple/domain/http/v2"
import { AWS_METRIC_NAMESPACES, AwsConnectionId, type AwsMetricNamespace } from "@maple/primitives"
import { DateTime, Number as Num, Array as Arr, Record as Rec, Schema } from "effect"
import type {
	AwsMetricsEdit,
	AwsModuleSave,
	AwsRemovedStack,
	AwsSetupMethod,
} from "../../infra-integrations/model/aws/integration/aws"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ABSENT, INTEGRATIONS_NOW } from "../fixture-data"

type ConnectionEncoded = typeof V2AwsConnection.Encoded

const iso = (msAgo: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(INTEGRATIONS_NOW, msAgo)))
const MINUTE = 60_000
const HOUR = Num.multiply(60, MINUTE)
const DAY = Num.multiply(24, HOUR)

const idOf = (n: number) => Schema.decodeSync(AwsConnectionId)(`018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f${n}`)

/** A connection on its own account, as `fields` leave it; verified a day ago unless told. */
const connection = (n: number, account: string, fields: Partial<ConnectionEncoded>): V2AwsConnection =>
	Schema.decodeSync(V2AwsConnection)({
		id: idOf(n),
		object: "aws_connection",
		account_id: account,
		role_arn: `arn:aws:iam::${account}:role/MapleIntegration-018f2b3c`,
		oidc_issuer: "https://api.maple.dev/oidc/aws",
		oidc_subject: `aws-connection:${idOf(n)}`,
		modules: [],
		granted_modules: [],
		template_version: 2,
		setup_outdated: false,
		verified_at: iso(DAY),
		last_checked_at: iso(Num.multiply(10, MINUTE)),
		last_check_error: null,
		metric_stream: null,
		metric_stream_changed_at: null,
		metrics_last_received_at: null,
		metrics_last_error: null,
		created_at: iso(Num.multiply(2, DAY)),
		...fields,
	})

type Stream = NonNullable<ConnectionEncoded["metric_stream"]>

const stream = (regions: ReadonlyArray<string>, namespaces: ReadonlyArray<AwsMetricNamespace>): Stream => ({
	regions,
	namespaces,
})

const STREAM = stream(["us-east-1", "eu-central-1"], ["AWS/ECS", "AWS/RDS", "AWS/Lambda"])

/** Never deployed: nothing checked yet. */
export const PENDING = connection(1, "123456789012", {
	verified_at: null,
	last_checked_at: null,
	granted_modules: null,
	template_version: null,
})

/** Never deployed, a stream asked for, and the last check could not assume the role. */
export const PENDING_REFUSED = connection(1, "123456789012", {
	verified_at: null,
	granted_modules: null,
	template_version: null,
	last_checked_at: iso(Num.multiply(2, MINUTE)),
	last_check_error: "Maple could not assume the role: AccessDenied",
	metric_stream: STREAM,
	metric_stream_changed_at: iso(HOUR),
})

/** Verified, streaming two regions, the last delivery two minutes ago. */
export const RECEIVING = connection(2, "210987654321", {
	metric_stream: STREAM,
	metric_stream_changed_at: iso(DAY),
	metrics_last_received_at: iso(Num.multiply(2, MINUTE)),
})

export const METRICS_OFF = connection(3, "333344445555", {})

export const WAITING = connection(4, "444455556666", {
	verified_at: iso(Num.multiply(5, MINUTE)),
	metric_stream: stream(["us-east-1"], AWS_METRIC_NAMESPACES),
	metric_stream_changed_at: iso(Num.multiply(5, MINUTE)),
})

export const UNDELIVERED = connection(5, "555566667777", {
	metric_stream: stream(["us-east-1"], ["AWS/EC2"]),
	metric_stream_changed_at: iso(Num.multiply(2, HOUR)),
})

export const REFUSED = connection(6, "666677778888", {
	metric_stream: STREAM,
	metrics_last_received_at: iso(Num.multiply(3, HOUR)),
	metrics_last_error: "The stream's access key was rejected",
})

export const REFUSED_FIRST = connection(6, "666677778888", {
	metric_stream: STREAM,
	metrics_last_error: "The stream's access key was rejected",
})

export const SILENT = connection(7, "777788889999", {
	metric_stream: STREAM,
	metrics_last_received_at: iso(Num.multiply(2, HOUR)),
})

export const FAILING = connection(8, "888899990000", {
	last_check_error: "The role's trust policy no longer names Maple",
	metric_stream: STREAM,
	metrics_last_received_at: iso(MINUTE),
})

export const OUTDATED = connection(9, "999900001111", {
	setup_outdated: true,
	metric_stream: STREAM,
	metrics_last_received_at: iso(MINUTE),
})

/** Cost granted, CloudTrail asked for and not granted, security off. */
export const MODULES = connection(2, "210987654321", {
	modules: ["cost", "audit"],
	granted_modules: ["cost"],
	metric_stream: STREAM,
	metrics_last_received_at: iso(Num.multiply(2, MINUTE)),
})

/** Builds and deploys on and granted. */
export const DEPLOYS = connection(2, "210987654321", {
	modules: ["deploys"],
	granted_modules: ["deploys"],
	metric_stream: STREAM,
	metrics_last_received_at: iso(Num.multiply(2, MINUTE)),
})

/** The same switched on, on a role whose stack is from before it. */
export const DEPLOYS_UPDATE = connection(2, "210987654321", {
	modules: ["deploys"],
	granted_modules: [],
	setup_outdated: true,
	metric_stream: STREAM,
	metrics_last_received_at: iso(Num.multiply(2, MINUTE)),
})

/** Not deployed yet, with cost asked for: waiting for the stack. */
export const MODULES_PENDING = connection(1, "123456789012", {
	verified_at: null,
	granted_modules: null,
	template_version: null,
	modules: ["deploys", "cost"],
})

export const MODULES_INFO = [
	{
		module: "deploys",
		title: AWS_MODULE_SPECS.deploys.title,
		summary: AWS_MODULE_SPECS.deploys.summary,
		available: true,
	},
	{
		module: "cost",
		title: "Cost",
		summary: "Daily spend by service, read from Cost Explorer.",
		available: true,
	},
	{ module: "audit", title: "CloudTrail", summary: "Who changed what, from CloudTrail.", available: true },
	{ module: "security", title: "Security scan", summary: "Findings from Security Hub.", available: true },
] as const

export const awsStatus = (
	connections: ReadonlyArray<V2AwsConnection>,
	fields: Partial<typeof V2AwsIntegration.Encoded> = {},
): V2AwsIntegration =>
	Schema.decodeSync(V2AwsIntegration)({
		...Schema.encodeSync(V2AwsIntegration)(ABSENT.aws),
		connections: Arr.map(connections, (entry) => Schema.encodeSync(V2AwsConnection)(entry)),
		...fields,
	})

export const SETUP: V2AwsSetup = Schema.decodeSync(V2AwsSetup)({
	object: "aws_connection.setup",
	stack_name: "maple-integration",
	stack_region: "us-east-1",
	setup_script:
		"#!/bin/bash\nset -euo pipefail\naws cloudformation deploy --stack-name maple-integration\n",
	cleanup_script: "",
	cloudformation_template: '{\n  "Resources": {}\n}\n',
	terraform: 'resource "aws_iam_role" "maple" {\n  name = "MapleIntegration"\n}\n',
	metrics_stack_name: "maple-metrics",
	metrics_cloudformation_template: '{\n  "Resources": { "Stream": {} }\n}\n',
})

export const INGEST: V2AwsIngest = Schema.decodeSync(V2AwsIngest)({
	object: "aws_connection.ingest",
	window_start: iso(HOUR),
	window_end: iso(0),
	data_points: 18_420,
	last_point_at: iso(Num.multiply(2, MINUTE)),
	groups: [
		{
			namespace: "AWS/ECS",
			region: "us-east-1",
			metrics: 12,
			data_points: 14_400,
			resources: 10,
			sample_resources: ["api", "web", "worker"],
			last_point_at: iso(Num.multiply(2, MINUTE)),
		},
		{
			namespace: "AWS/RDS",
			region: null,
			metrics: 8,
			data_points: 4020,
			resources: 1,
			sample_resources: ["main-db"],
			last_point_at: iso(Num.multiply(4, MINUTE)),
		},
	],
})

export const EMPTY_INGEST: V2AwsIngest = { ...INGEST, data_points: 0, last_point_at: null, groups: [] }

export const REMOVED: AwsRemovedStack = {
	connectionId: "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f0",
	accountId: "100020003000",
	cleanupScript: "aws cloudformation delete-stack --stack-name maple-integration\n",
}

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: typeof FAILURE }>

export type AwsCase = Readonly<{
	/** The status answer; absent: still loading. */
	status?: Answer<V2AwsIntegration>
	grants?: ReadonlyArray<Policy.Permission>
	/** The open setup: its connection, methods, and its read's answer (absent: loading). */
	setup?: Readonly<{
		id: AwsConnectionId
		method?: AwsSetupMethod
		streamMethod?: AwsSetupMethod
		answer?: Answer<V2AwsSetup>
	}>
	/** Each streaming connection's ingest answer by id; one not named is still loading. */
	ingest?: Readonly<Record<string, Answer<V2AwsIngest>>>
	checking?: ReadonlyArray<AwsConnectionId>
	metrics?: AwsMetricsEdit
	moduleSave?: AwsModuleSave
	removed?: ReadonlyArray<AwsRemovedStack>
	/** The account the disconnect dialog names, and whether its delete is out. */
	disconnect?: Readonly<{ id: AwsConnectionId; isPending: boolean }>
}>

const ok = <A>(value: A) => ({ ok: value })
const okIngest = (connections: ReadonlyArray<V2AwsConnection>, ingest = INGEST) =>
	Rec.fromEntries(
		Arr.map(connections, (entry): readonly [string, Answer<V2AwsIngest>] => [entry.id, ok(ingest)]),
	)

const ALL = [RECEIVING, WAITING, UNDELIVERED, REFUSED, SILENT, FAILING, OUTDATED, METRICS_OFF]
const WITH_MODULES = { modules: MODULES_INFO }

export const AWS_STATES: ReadonlyArray<readonly [string, AwsCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["empty", { status: ok(ABSENT.aws) }],
	[
		"unavailable",
		{ status: ok(awsStatus([RECEIVING], { available: false })), ingest: okIngest([RECEIVING]) },
	],
	["pending", { status: ok(awsStatus([PENDING])) }],
	["pending-refused", { status: ok(awsStatus([PENDING_REFUSED])) }],
	["receiving", { status: ok(awsStatus([RECEIVING])), ingest: okIngest([RECEIVING]) }],
	["ingest-loading", { status: ok(awsStatus([RECEIVING])) }],
	[
		"ingest-failed",
		{ status: ok(awsStatus([RECEIVING])), ingest: { [RECEIVING.id]: { failed: FAILURE } } },
	],
	["ingest-empty", { status: ok(awsStatus([RECEIVING])), ingest: okIngest([RECEIVING], EMPTY_INGEST) }],
	["every-condition", { status: ok(awsStatus(ALL)), ingest: okIngest(ALL) }],
	["refused-first", { status: ok(awsStatus([REFUSED_FIRST])), ingest: okIngest([REFUSED_FIRST]) }],
	[
		"checking",
		{ status: ok(awsStatus([RECEIVING])), ingest: okIngest([RECEIVING]), checking: [RECEIVING.id] },
	],
	[
		"member",
		{ status: ok(awsStatus([MODULES], WITH_MODULES)), ingest: okIngest([MODULES]), grants: MEMBER },
	],
	["modules", { status: ok(awsStatus([MODULES], WITH_MODULES)), ingest: okIngest([MODULES]) }],
	["deploys", { status: ok(awsStatus([DEPLOYS], WITH_MODULES)), ingest: okIngest([DEPLOYS]) }],
	[
		"deploys-update",
		{ status: ok(awsStatus([DEPLOYS_UPDATE], WITH_MODULES)), ingest: okIngest([DEPLOYS_UPDATE]) },
	],
	["modules-pending", { status: ok(awsStatus([MODULES_PENDING], WITH_MODULES)) }],
	[
		"modules-saving",
		{
			status: ok(awsStatus([MODULES], WITH_MODULES)),
			ingest: okIngest([MODULES]),
			moduleSave: { _tag: "Saving", id: MODULES.id, module: "security" },
		},
	],
	[
		"modules-refused",
		{
			status: ok(awsStatus([MODULES], WITH_MODULES)),
			ingest: okIngest([MODULES]),
			moduleSave: { _tag: "Refused", id: MODULES.id, module: "security", error: "Not allowed." },
		},
	],
	["setup-loading", { status: ok(awsStatus([PENDING])), setup: { id: PENDING.id } }],
	[
		"setup-failed",
		{ status: ok(awsStatus([PENDING])), setup: { id: PENDING.id, answer: { failed: FAILURE } } },
	],
	["setup-cloudshell", { status: ok(awsStatus([PENDING])), setup: { id: PENDING.id, answer: ok(SETUP) } }],
	[
		"setup-console",
		{ status: ok(awsStatus([PENDING])), setup: { id: PENDING.id, method: "console", answer: ok(SETUP) } },
	],
	[
		"setup-terraform",
		{
			status: ok(awsStatus([PENDING])),
			setup: { id: PENDING.id, method: "terraform", answer: ok(SETUP) },
		},
	],
	[
		"setup-again",
		{
			status: ok(awsStatus([RECEIVING])),
			ingest: okIngest([RECEIVING]),
			setup: { id: RECEIVING.id, answer: ok(SETUP) },
		},
	],
	[
		"edit-data",
		{
			status: ok(awsStatus([METRICS_OFF])),
			metrics: { _tag: "Editing", id: METRICS_OFF.id, selection: null, isPanelOpen: true, error: null },
		},
	],
	[
		"edit-data-picked",
		{
			status: ok(awsStatus([RECEIVING])),
			ingest: okIngest([RECEIVING]),
			metrics: {
				_tag: "Editing",
				id: RECEIVING.id,
				selection: { id: RECEIVING.id, regions: ["eu-west-1", "xx-test-9"], namespaces: ["AWS/SQS"] },
				isPanelOpen: true,
				error: null,
			},
		},
	],
	[
		"edit-data-none",
		{
			status: ok(awsStatus([METRICS_OFF])),
			metrics: {
				_tag: "Editing",
				id: METRICS_OFF.id,
				selection: { id: METRICS_OFF.id, regions: [], namespaces: ["AWS/ECS"] },
				isPanelOpen: true,
				error: "Pick at least one region and one service.",
			},
		},
	],
	[
		"edit-data-saving",
		{
			status: ok(awsStatus([METRICS_OFF])),
			metrics: {
				_tag: "Saving",
				id: METRICS_OFF.id,
				selection: { id: METRICS_OFF.id, regions: ["us-east-1"], namespaces: ["AWS/ECS"] },
				isPanelOpen: true,
			},
		},
	],
	["removed", { status: ok(awsStatus([RECEIVING])), ingest: okIngest([RECEIVING]), removed: [REMOVED] }],
	["removed-only", { status: ok(ABSENT.aws), removed: [REMOVED] }],
	[
		"disconnect-open",
		{
			status: ok(awsStatus([RECEIVING])),
			ingest: okIngest([RECEIVING]),
			disconnect: { id: RECEIVING.id, isPending: false },
		},
	],
	[
		"disconnect-pending",
		{
			status: ok(awsStatus([RECEIVING])),
			ingest: okIngest([RECEIVING]),
			disconnect: { id: RECEIVING.id, isPending: true },
		},
	],
]
