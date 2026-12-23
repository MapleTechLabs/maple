/**
 * The build and deployment events AWS sends, as OTLP: a CodeBuild build is a trace with a span per
 * phase, a CodePipeline run a trace with a span per action, and an ECS deployment or failed task a
 * log under the ECS service. Every id derives from AWS's own ids, so an event delivered twice, and
 * the events of one run arriving in any order, land on the same spans.
 *
 * Only the named fields are kept: a build event also carries the build's environment variables.
 */
import { AWS_CI_SERVICE_NAMES, CODEBUILD_LOG_GROUP_PREFIX } from "@maple/domain/aws"
import { SOURCE_ID_ATTRIBUTE } from "@maple/domain/http"
import type { AwsAccountId, AwsConnectionId, AwsRegion } from "@maple/primitives"
import { Array as Arr, Number as Num, Option, Result, Schema, String as Str } from "effect"
import {
	attrs,
	clipLogLine,
	hashHex,
	type OtlpLogRecord,
	type OtlpLogsPayload,
	type OtlpSpan,
	type OtlpTracesPayload,
	plainLogLine,
	SEVERITY_ERROR,
	SEVERITY_INFO,
	SEVERITY_WARN,
	SPAN_KIND_INTERNAL,
	SPAN_KIND_SERVER,
	STATUS_ERROR,
	STATUS_OK,
	STATUS_UNSET,
	truncate,
	unixNano,
} from "@maple/backend-core/ingest/otlp"
import { timestampMs } from "@maple/backend-platform/time"
import type { AwsLogTail } from "./api"
import type { AwsEvent } from "./event-handlers"

const SCOPE_NAME = "@maple/aws-deploys"
const PIPELINE_ACTION = "RUN"
const MAX_REASON_CHARS = 1000

/** Where an event came from, and the source its telemetry is stamped with. */
export interface AwsEventOrigin {
	readonly connectionId: AwsConnectionId
	readonly accountId: AwsAccountId
	readonly region: AwsRegion
	readonly timeMs: number
	/** The `src_` id, for a connection linked to a source. */
	readonly sourceId: string | undefined
}

/** A failed build's log, and what its lines are put on. */
export interface BuildLog {
	readonly logGroup: string
	readonly logStream: string
	readonly url: string
	readonly resource: OtlpLogsPayload["resourceLogs"][number]["resource"]
	readonly root: OtlpSpan
	readonly phases: ReadonlyArray<BuildPhase>
}

interface BuildPhase {
	readonly name: string
	readonly startMs: number
	readonly span: OtlpSpan
}

export type DeployTelemetry =
	| {
			readonly signal: "traces"
			readonly payload: OtlpTracesPayload
			readonly buildLog: Option.Option<BuildLog>
	  }
	| { readonly signal: "logs"; readonly payload: OtlpLogsPayload }

/** The telemetry of an event, or why it has none. */
type TelemetryResult = Result.Result<DeployTelemetry, string>

const UNREADABLE = "unreadable_event"

const maybe = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

const present = <A>(value: A | null | undefined) => Option.fromNullishOr(value)

const resourceOf = (
	origin: AwsEventOrigin,
	serviceName: string,
	platform: string | undefined,
	extra: Readonly<Record<string, string | undefined>> = {},
) => ({
	attributes: attrs({
		"service.name": serviceName,
		"cloud.provider": "aws",
		"cloud.platform": platform,
		"cloud.region": origin.region,
		"cloud.account.id": origin.accountId,
		maple_aws_connection_id: origin.connectionId,
		[SOURCE_ID_ATTRIBUTE]: origin.sourceId,
		...extra,
	}),
})

const tracesOf = (
	resource: ReturnType<typeof resourceOf>,
	spans: ReadonlyArray<OtlpSpan>,
): OtlpTracesPayload => ({
	resourceSpans: [{ resource, scopeSpans: [{ scope: { name: SCOPE_NAME }, spans }] }],
})

const logsOf = (
	resource: BuildLog["resource"],
	logRecords: ReadonlyArray<OtlpLogRecord>,
): OtlpLogsPayload => ({
	resourceLogs: [{ resource, scopeLogs: [{ scope: { name: SCOPE_NAME }, logRecords }] }],
})

/** An AWS status as the semconv `cicd.pipeline.result` value. */
const resultOf = (status: string): string => {
	switch (status) {
		case "SUCCEEDED":
			return "success"
		case "FAILED":
			return "failure"
		case "TIMED_OUT":
			return "timeout"
		case "FAULT":
		case "CLIENT_ERROR":
			return "error"
		case "STOPPED":
		case "SUPERSEDED":
		case "CANCELED":
		case "ABANDONED":
			return "cancellation"
		default:
			return Str.toLowerCase(status)
	}
}

const FAILED_RESULTS = new Set(["failure", "timeout", "error"])
const isFailed = (status: string) => FAILED_RESULTS.has(resultOf(status))

/** Failures are Error, a pass is Ok, and a stopped run carries no verdict. */
const statusOf = (status: string, reason: string | undefined) => {
	if (isFailed(status)) return { code: STATUS_ERROR, message: reason ?? resultOf(status) }
	return { code: resultOf(status) === "success" ? STATUS_OK : STATUS_UNSET, message: "" }
}

const errorTypeOf = (status: string) => (isFailed(status) ? resultOf(status) : undefined)

// ---------------------------------------------------------------------------------------------------
// CodeBuild

const CodeBuildDetail = Schema.Struct({
	"build-status": Schema.String,
	"project-name": Schema.String,
	"build-id": Schema.String,
	"additional-information": Schema.Struct({
		initiator: maybe(Schema.String),
		"build-start-time": maybe(Schema.String),
		"source-version": maybe(Schema.String),
		source: maybe(Schema.Struct({ type: maybe(Schema.String), location: maybe(Schema.String) })),
		logs: maybe(
			Schema.Struct({
				"group-name": maybe(Schema.String),
				"stream-name": maybe(Schema.String),
			}),
		),
		phases: maybe(
			Schema.Array(
				Schema.Struct({
					"phase-type": Schema.String,
					"phase-status": maybe(Schema.String),
					"start-time": maybe(Schema.String),
					"end-time": maybe(Schema.String),
					"phase-context": maybe(Schema.Array(Schema.NullOr(Schema.String))),
				}),
			),
		),
	}),
})
const decodeCodeBuild = Schema.decodeUnknownOption(CodeBuildDetail)

/** CodeBuild's times have no zone and are UTC: `Sep 1, 2017 4:12:29 PM`. */
const buildTime = (value: string | null | undefined): Option.Option<number> =>
	Option.filter(
		Option.map(present(value), (text) => timestampMs(`${Str.replace(/\s+/gu, " ")(text)} UTC`)),
		Number.isFinite,
	)

/** What a phase says went wrong. A phase with nothing to say holds `": "`. */
const phaseReason = (context: ReadonlyArray<string | null> | null | undefined): string | undefined => {
	const said = Arr.filter(
		Arr.map(context ?? [], (entry) => Str.trim(entry ?? "")),
		(entry) => !/^[:\s]*$/u.test(entry),
	)
	return said.length === 0 ? undefined : truncate(Arr.join(said, "; "), MAX_REASON_CHARS)
}

/** The ids of a build's trace, from its CodeBuild id (`project:uuid`), which a pipeline action names too. */
const buildIds = (accountId: string, region: string, buildId: string) => {
	const key = `aws-codebuild:${accountId}:${region}:${buildId}`
	return { key, traceId: hashHex(`trace:${key}`, 32), spanId: hashHex(`run:${key}`, 16) }
}

const GIT_SOURCE = /^(?:GITHUB|GITHUB_ENTERPRISE|BITBUCKET|GITLAB|GITLAB_SELF_MANAGED|CODECOMMIT)$/u
const COMMIT_SHA = /^[0-9a-f]{40}$/u

/** The page of a git source. A clone URL can carry credentials, so only its host and path are kept. */
const repositoryUrl = (location: string | null | undefined): string | undefined =>
	Option.getOrUndefined(
		Option.map(
			Option.filter(present(location), (text) => URL.canParse(text)),
			(text) => {
				const { protocol, host, pathname } = new URL(text)
				return Str.replace(/\.git$/u, "")(`${protocol}//${host}${pathname}`)
			},
		),
	)

const codeBuildTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	const decoded = decodeCodeBuild(event.detail)
	if (Option.isNone(decoded)) return Result.fail(UNREADABLE)
	const detail = decoded.value
	const info = detail["additional-information"]
	const status = detail["build-status"]
	const project = detail["project-name"]
	// `arn:aws:codebuild:<region>:<account>:build/<project>:<uuid>`
	const buildId = Str.replace(/^arn:.*:build\//u, "")(detail["build-id"])
	const { key, traceId, spanId } = buildIds(origin.accountId, origin.region, buildId)
	const url = `https://${origin.region}.console.aws.amazon.com/codesuite/codebuild/${origin.accountId}/projects/${encodeURIComponent(project)}/build/${encodeURIComponent(buildId)}/?region=${origin.region}`
	const shared = { "cicd.pipeline.name": project, "cicd.pipeline.run.id": buildId }

	const phases = Arr.flatMap(info.phases ?? [], (phase): ReadonlyArray<BuildPhase> => {
		const phaseStatus = phase["phase-status"]
		const times = Option.all([buildTime(phase["start-time"]), buildTime(phase["end-time"])])
		// `COMPLETED` only marks the end: it has no status and no end of its own.
		if (Option.isNone(times) || phaseStatus === null || phaseStatus === undefined) return []
		const [startMs, endMs] = times.value
		const name = phase["phase-type"]
		const reason = isFailed(phaseStatus) ? phaseReason(phase["phase-context"]) : undefined
		return [
			{
				name,
				startMs,
				span: {
					traceId,
					spanId: hashHex(`phase:${key}:${name}`, 16),
					parentSpanId: spanId,
					name,
					kind: SPAN_KIND_INTERNAL,
					startTimeUnixNano: unixNano(startMs),
					endTimeUnixNano: unixNano(endMs),
					attributes: attrs({
						...shared,
						"cicd.pipeline.task.name": name,
						"cicd.pipeline.task.run.id": `${buildId}.${name}`,
						"cicd.pipeline.task.run.url.full": url,
						"cicd.pipeline.task.run.result": resultOf(phaseStatus),
						"error.type": errorTypeOf(phaseStatus),
						"maple.cicd.failure.reason": reason,
					}),
					status: statusOf(phaseStatus, reason),
				},
			},
		]
	})
	const failedPhase = Arr.findFirst(phases, (phase) => phase.span.status.code === STATUS_ERROR)
	const reason = !isFailed(status)
		? undefined
		: Option.getOrUndefined(
				Option.map(failedPhase, (phase) => `${phase.name}: ${phase.span.status.message}`),
			)

	const version = info["source-version"] ?? ""
	const isCommit = COMMIT_SHA.test(version)
	const isGit = GIT_SOURCE.test(info.source?.type ?? "")
	const startMs = Option.getOrElse(
		Option.orElse(buildTime(info["build-start-time"]), () =>
			Option.map(Arr.head(phases), (phase) => phase.startMs),
		),
		() => origin.timeMs,
	)
	const root: OtlpSpan = {
		traceId,
		spanId,
		parentSpanId: "",
		name: `${PIPELINE_ACTION} ${project}`,
		kind: SPAN_KIND_SERVER,
		startTimeUnixNano: unixNano(startMs),
		endTimeUnixNano: unixNano(Num.ReducerMax.combine(startMs, origin.timeMs)),
		attributes: attrs({
			...shared,
			"cicd.pipeline.run.url.full": url,
			"cicd.pipeline.result": resultOf(status),
			"cicd.pipeline.action.name": PIPELINE_ACTION,
			"error.type": errorTypeOf(status),
			"vcs.ref.head.revision": isCommit ? version : undefined,
			"vcs.ref.head.name": isGit && !isCommit ? version : undefined,
			"maple.cicd.actor": info.initiator,
			"maple.cicd.failure.reason": reason,
		}),
		status: statusOf(status, reason),
	}
	const resource = resourceOf(origin, AWS_CI_SERVICE_NAMES.codebuild, undefined, {
		"vcs.repository.url.full": isGit ? repositoryUrl(info.source?.location) : undefined,
	})
	const buildLog = Option.filter(
		Option.map(
			Option.all([present(info.logs?.["group-name"]), present(info.logs?.["stream-name"])]),
			([logGroup, logStream]) => ({ logGroup, logStream, url, resource, root, phases }),
		),
		// The role may read no other group: a project that logs elsewhere keeps the reason only.
		(log) => isFailed(status) && Str.startsWith(CODEBUILD_LOG_GROUP_PREFIX)(log.logGroup),
	)
	return Result.succeed({
		signal: "traces",
		payload: tracesOf(resource, [root, ...Arr.map(phases, (phase) => phase.span)]),
		buildLog,
	})
}

/** CodeBuild's own lines that say a phase or command failed. */
const FAILURE_LINE =
	/^\[Container\] .* (?:Phase complete: \S+ State: (?:FAILED|TIMED_OUT|FAULT|CLIENT_ERROR)|Phase context status code: \S|Command did not exit successfully)/u

/** The phase a line of CodeBuild's own opens or closes. */
const PHASE_LINE = /^\[Container\] .*?(?:Entering phase|Phase complete:) ([A-Z_]+)/u

/**
 * A failed build's log as records, each on the span of the phase that wrote it. CodeBuild names the
 * phase in its own lines; phase times are whole seconds, too coarse where one ends and others start.
 */
export const buildLogRecords = (log: BuildLog, tail: AwsLogTail): ReadonlyArray<OtlpLogRecord> => {
	const lines = Arr.filter(
		Arr.map(tail.events, (event) => ({
			timestampMs: event.timestampMs,
			text: plainLogLine(event.message),
		})),
		({ text }) => text !== "",
	)
	const namedPhase = (line: { readonly text: string }) =>
		Option.flatMap(present(PHASE_LINE.exec(line.text)?.[1]), (name) =>
			Arr.findFirst(log.phases, (phase) => phase.name === name),
		)
	// Lines before the first named phase go by time, and to none after that phase.
	const early = Option.match(Arr.findFirst(lines, namedPhase), {
		onNone: () => log.phases,
		onSome: (named) => Arr.take(log.phases, Num.increment(log.phases.indexOf(named))),
	})
	const phaseByTime = (timestamp: number) =>
		Arr.findLast(early, (candidate) => candidate.startMs <= timestamp)

	const recordAt = (
		timestamp: number,
		phase: Option.Option<BuildPhase>,
		severity: { readonly severityNumber: number; readonly severityText: string },
		body: string,
	): OtlpLogRecord => {
		const span = Option.match(phase, { onNone: () => log.root, onSome: (found) => found.span })
		return {
			timeUnixNano: unixNano(timestamp),
			...severity,
			body: { stringValue: body },
			attributes: Arr.filter(span.attributes, ({ key }) => LOG_ATTRIBUTES.has(key)),
			traceId: span.traceId,
			spanId: span.spanId,
		}
	}
	const [, records] = Arr.mapAccum(lines, Option.none<BuildPhase>(), (current, line) => {
		const named = Option.orElse(namedPhase(line), () => current)
		const record = recordAt(
			line.timestampMs,
			Option.orElse(named, () => phaseByTime(line.timestampMs)),
			FAILURE_LINE.test(line.text) ? SEVERITY_ERROR : SEVERITY_INFO,
			clipLogLine(line.text),
		)
		return [named, record] as const
	})
	const first = Arr.head(tail.events)
	return tail.truncated && Option.isSome(first)
		? [
				recordAt(
					first.value.timestampMs,
					phaseByTime(first.value.timestampMs),
					SEVERITY_WARN,
					`Log truncated: Maple keeps the end of a failed build's log. The full log is at ${log.url}`,
				),
				...records,
			]
		: records
}

/** What a log line repeats of its span, so logs and spans join on it. */
const LOG_ATTRIBUTES = new Set([
	"cicd.pipeline.name",
	"cicd.pipeline.run.id",
	"cicd.pipeline.task.name",
	"cicd.pipeline.task.run.id",
])

export const buildLogPayload = (log: BuildLog, records: ReadonlyArray<OtlpLogRecord>): OtlpLogsPayload =>
	logsOf(log.resource, records)

// ---------------------------------------------------------------------------------------------------
// CodePipeline

const pipelineRunFields = {
	pipeline: Schema.String,
	"execution-id": Schema.String,
	state: Schema.String,
	"start-time": maybe(Schema.String),
	"pipeline-execution-attempt": maybe(Schema.Number),
}
const PipelineDetail = Schema.Struct({
	...pipelineRunFields,
	"execution-trigger": maybe(
		Schema.Struct({
			"trigger-type": maybe(Schema.String),
			"full-repository-name": maybe(Schema.String),
			"branch-name": maybe(Schema.String),
			"tag-name": maybe(Schema.String),
			"commit-id": maybe(Schema.String),
		}),
	),
})
const decodePipeline = Schema.decodeUnknownOption(PipelineDetail)

const ActionDetail = Schema.Struct({
	...pipelineRunFields,
	stage: Schema.String,
	action: Schema.String,
	"action-execution-id": Schema.String,
	region: maybe(Schema.String),
	type: maybe(Schema.Struct({ category: maybe(Schema.String), provider: maybe(Schema.String) })),
	"execution-result": maybe(
		Schema.Struct({
			"external-execution-url": maybe(Schema.String),
			"external-execution-summary": maybe(Schema.String),
			"external-execution-id": maybe(Schema.String),
			"error-code": maybe(Schema.String),
		}),
	),
})
const decodeAction = Schema.decodeUnknownOption(ActionDetail)

const pipelineRun = (
	origin: AwsEventOrigin,
	detail: Pick<
		typeof PipelineDetail.Type,
		"pipeline" | "execution-id" | "pipeline-execution-attempt" | "start-time"
	>,
) => {
	const executionId = detail["execution-id"]
	const attempt = Num.ReducerMax.combine(1, Math.trunc(detail["pipeline-execution-attempt"] ?? 1))
	const key = `aws-codepipeline:${origin.accountId}:${origin.region}:${detail.pipeline}:${executionId}:${attempt}`
	const startMs = Option.getOrElse(
		Option.filter(Option.map(present(detail["start-time"]), timestampMs), Number.isFinite),
		() => origin.timeMs,
	)
	return {
		key,
		traceId: hashHex(`trace:${key}`, 32),
		spanId: hashHex(`run:${key}`, 16),
		times: {
			startTimeUnixNano: unixNano(startMs),
			endTimeUnixNano: unixNano(Num.ReducerMax.combine(startMs, origin.timeMs)),
		},
		shared: {
			"cicd.pipeline.name": detail.pipeline,
			"cicd.pipeline.run.id": executionId,
			"maple.cicd.run_attempt": attempt,
		},
	}
}

const pipelineTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	const decoded = decodePipeline(event.detail)
	if (Option.isNone(decoded)) return Result.fail(UNREADABLE)
	const detail = decoded.value
	const run = pipelineRun(origin, detail)
	const trigger = detail["execution-trigger"]
	const span: OtlpSpan = {
		traceId: run.traceId,
		spanId: run.spanId,
		parentSpanId: "",
		name: `${PIPELINE_ACTION} ${detail.pipeline}`,
		kind: SPAN_KIND_SERVER,
		...run.times,
		attributes: attrs({
			...run.shared,
			"cicd.pipeline.run.url.full": `https://${origin.region}.console.aws.amazon.com/codesuite/codepipeline/pipelines/${encodeURIComponent(detail.pipeline)}/executions/${encodeURIComponent(detail["execution-id"])}/timeline?region=${origin.region}`,
			"cicd.pipeline.result": resultOf(detail.state),
			"cicd.pipeline.action.name": PIPELINE_ACTION,
			"error.type": errorTypeOf(detail.state),
			"vcs.ref.head.name": trigger?.["branch-name"] ?? trigger?.["tag-name"],
			"vcs.ref.head.revision": trigger?.["commit-id"],
			"vcs.repository.name": trigger?.["full-repository-name"],
			"maple.cicd.trigger_event": trigger?.["trigger-type"],
		}),
		status: statusOf(detail.state, undefined),
	}
	return Result.succeed({
		signal: "traces",
		payload: tracesOf(resourceOf(origin, AWS_CI_SERVICE_NAMES.codepipeline, undefined), [span]),
		buildLog: Option.none(),
	})
}

const actionTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	const decoded = decodeAction(event.detail)
	if (Option.isNone(decoded)) return Result.fail(UNREADABLE)
	const detail = decoded.value
	const run = pipelineRun(origin, detail)
	const result = detail["execution-result"]
	const externalId = result?.["external-execution-id"]
	const reason = !isFailed(detail.state)
		? undefined
		: Option.getOrUndefined(
				Option.map(
					Option.orElse(
						Option.filter(present(result?.["external-execution-summary"]), Str.isNonEmpty),
						() => present(result?.["error-code"]),
					),
					(text) => truncate(text, MAX_REASON_CHARS),
				),
			)
	const build =
		detail.type?.provider === "CodeBuild" && externalId !== null && externalId !== undefined
			? buildIds(origin.accountId, detail.region ?? origin.region, externalId)
			: undefined
	const span: OtlpSpan = {
		traceId: run.traceId,
		spanId: hashHex(`action:${run.key}:${detail["action-execution-id"]}`, 16),
		parentSpanId: run.spanId,
		name: `${detail.stage} / ${detail.action}`,
		kind: SPAN_KIND_INTERNAL,
		...run.times,
		attributes: attrs({
			...run.shared,
			"cicd.pipeline.task.name": detail.action,
			"cicd.pipeline.task.type": Option.getOrUndefined(
				Option.map(present(detail.type?.category), Str.toLowerCase),
			),
			"cicd.pipeline.task.run.id": detail["action-execution-id"],
			"cicd.pipeline.task.run.url.full": result?.["external-execution-url"],
			"cicd.pipeline.task.run.result": resultOf(detail.state),
			"error.type": errorTypeOf(detail.state),
			"maple.cicd.stage": detail.stage,
			"maple.cicd.provider": detail.type?.provider,
			"maple.cicd.external_run_id": externalId,
			"maple.cicd.failure.reason": reason,
		}),
		status: statusOf(detail.state, reason),
		// The build this action ran has a trace of its own.
		links: build === undefined ? [] : [{ traceId: build.traceId, spanId: build.spanId }],
	}
	return Result.succeed({
		signal: "traces",
		payload: tracesOf(resourceOf(origin, AWS_CI_SERVICE_NAMES.codepipeline, undefined), [span]),
		buildLog: Option.none(),
	})
}

// ---------------------------------------------------------------------------------------------------
// ECS

const DeploymentDetail = Schema.Struct({
	eventName: Schema.String,
	deploymentId: maybe(Schema.String),
	reason: maybe(Schema.String),
})
const decodeDeployment = Schema.decodeUnknownOption(DeploymentDetail)

const TaskDetail = Schema.Struct({
	taskArn: Schema.String,
	taskDefinitionArn: Schema.String,
	clusterArn: Schema.String,
	stopCode: maybe(Schema.String),
	stoppedReason: maybe(Schema.String),
	stoppedAt: maybe(Schema.String),
	group: maybe(Schema.String),
	startedBy: maybe(Schema.String),
	launchType: maybe(Schema.String),
	containers: maybe(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				image: maybe(Schema.String),
				exitCode: maybe(Schema.Number),
				reason: maybe(Schema.String),
			}),
		),
	),
})
const decodeTask = Schema.decodeUnknownOption(TaskDetail)

const lastSegment = (arn: string) => Option.getOrElse(Arr.last(Str.split("/")(arn)), () => arn)

/** A log under the ECS service, named as the service's CloudWatch metrics are. */
const ecsLog = (
	origin: AwsEventOrigin,
	event: AwsEvent,
	serviceName: string,
	cluster: string | undefined,
	record: Pick<OtlpLogRecord, "severityNumber" | "severityText"> & {
		readonly timeMs: number
		readonly body: string
		readonly attributes: Parameters<typeof attrs>[0]
	},
): TelemetryResult =>
	Result.succeed({
		signal: "logs",
		payload: logsOf(resourceOf(origin, serviceName, "aws_ecs", { "aws.ecs.cluster.name": cluster }), [
			{
				timeUnixNano: unixNano(record.timeMs),
				severityNumber: record.severityNumber,
				severityText: record.severityText,
				body: { stringValue: record.body },
				// A log has no id of its own to tell a second delivery by.
				attributes: attrs({ ...record.attributes, "maple.aws.event_id": event.id }),
			},
		]),
	})

const deploymentTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	const decoded = decodeDeployment(event.detail)
	// `arn:aws:ecs:<region>:<account>:service/<cluster>/<service>`; the oldest ARNs name no cluster.
	const path = Option.map(
		Arr.findFirst(event.resources ?? [], (arn) => Str.includes(":service/")(arn)),
		(arn) => Arr.drop(Str.split("/")(arn), 1),
	)
	const service = Option.flatMap(path, Arr.last)
	if (Option.isNone(decoded) || Option.isNone(path) || Option.isNone(service)) {
		return Result.fail(UNREADABLE)
	}
	const { eventName, deploymentId, reason } = decoded.value
	const failed = eventName === "SERVICE_DEPLOYMENT_FAILED"
	const said = reason === null || reason === undefined || reason === "" ? "" : `: ${reason}`
	return ecsLog(origin, event, service.value, path.value.length > 1 ? path.value[0] : undefined, {
		...(failed ? SEVERITY_ERROR : SEVERITY_INFO),
		timeMs: origin.timeMs,
		body: failed ? `ECS deployment failed${said}` : "ECS deployment completed",
		attributes: {
			"event.name": failed ? "aws.ecs.deployment.failed" : "aws.ecs.deployment.completed",
			"error.type": failed ? "deployment_failed" : undefined,
			"maple.aws.ecs.deployment_id": deploymentId,
			"maple.aws.ecs.reason": reason,
		},
	})
}

type TaskContainer = NonNullable<(typeof TaskDetail.Type)["containers"]>[number]

/** SIGKILL and SIGTERM: what ECS ends the other containers with once an essential one exits. */
const STOPPED_BY_ECS = new Set([137, 143])

/**
 * The container that brought a task down. ECS does not name it: it is one that failed on its own
 * before one ECS may have ended with the task.
 */
const failingContainer = (
	containers: ReadonlyArray<TaskContainer>,
	isService: boolean,
): Option.Option<TaskContainer> => {
	const failed = Arr.filter(containers, (container) => {
		const said = container.reason !== null && container.reason !== undefined && container.reason !== ""
		return said || (container.exitCode ?? 0) !== 0
	})
	const onItsOwn = Arr.findFirst(
		failed,
		(container) => !STOPPED_BY_ECS.has(container.exitCode ?? 0) || Str.isNonEmpty(container.reason ?? ""),
	)
	if (Option.isSome(onItsOwn)) return onItsOwn
	// In a job, one that finished cleanly ended the task and the rest were stopped with it. A
	// service's task is not meant to finish: there it is a helper that ran before the one killed.
	return !isService && Arr.some(containers, (container) => container.exitCode === 0)
		? Option.none()
		: Arr.head(failed)
}

const TASK_EVENTS = {
	TaskFailedToStart: { name: "aws.ecs.task.failed_to_start", title: "ECS task failed to start" },
	EssentialContainerExited: { name: "aws.ecs.task.crashed", title: "ECS task crashed" },
	ServiceSchedulerInitiated: { name: "aws.ecs.task.unhealthy", title: "ECS task replaced" },
} as const
const isTaskEvent = Schema.is(
	Schema.Literals(["TaskFailedToStart", "EssentialContainerExited", "ServiceSchedulerInitiated"]),
)

const taskTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	const decoded = decodeTask(event.detail)
	if (Option.isNone(decoded)) return Result.fail(UNREADABLE)
	const task = decoded.value
	if (!isTaskEvent(task.stopCode)) return Result.fail("task_not_failed")
	const group = task.group ?? ""
	const isService = Str.startsWith("service:")(group)
	const container = failingContainer(task.containers ?? [], isService)
	// A job that ran to its end stops the same way a crash does.
	if (task.stopCode === "EssentialContainerExited" && Option.isNone(container)) {
		return Result.fail("clean_exit")
	}
	const { name, title } = TASK_EVENTS[task.stopCode]
	const [family, revision] = Str.split(":")(lastSegment(task.taskDefinitionArn))
	const failing = Option.getOrUndefined(container)
	const exit =
		failing?.exitCode === null || failing?.exitCode === undefined
			? undefined
			: `container ${failing.name} exited with code ${failing.exitCode}`
	const reasons = Arr.dedupe(
		Arr.filter(
			task.stopCode === "EssentialContainerExited"
				? [exit ?? "", failing?.reason ?? ""]
				: [task.stoppedReason ?? "", failing?.reason ?? ""],
			Str.isNonEmpty,
		),
	)
	const stoppedMs = timestampMs(task.stoppedAt ?? "")
	return ecsLog(
		origin,
		event,
		isService ? Str.slice("service:".length)(group) : family,
		lastSegment(task.clusterArn),
		{
			...SEVERITY_ERROR,
			timeMs: Number.isFinite(stoppedMs) ? stoppedMs : origin.timeMs,
			body: Arr.join([title, ...reasons], ": "),
			attributes: {
				"event.name": name,
				"error.type": task.stopCode,
				"aws.ecs.task.arn": task.taskArn,
				"aws.ecs.task.id": lastSegment(task.taskArn),
				"aws.ecs.task.family": family,
				"aws.ecs.task.revision": revision,
				"aws.ecs.launchtype": Option.getOrUndefined(
					Option.map(present(task.launchType), Str.toLowerCase),
				),
				"container.name": failing?.name,
				"container.image.name": failing?.image,
				"process.exit.code": failing?.exitCode,
				"maple.aws.ecs.stop_code": task.stopCode,
				"maple.aws.ecs.reason": task.stoppedReason,
				"maple.aws.ecs.container_reason": failing?.reason,
				"maple.aws.ecs.deployment_id": Str.startsWith("ecs-svc/")(task.startedBy ?? "")
					? task.startedBy
					: undefined,
			},
		},
	)
}

/** An event of the `deploys` module as telemetry; a failure is why it has none. */
export const deployTelemetry = (origin: AwsEventOrigin, event: AwsEvent): TelemetryResult => {
	switch (event["detail-type"]) {
		case "CodeBuild Build State Change":
			return codeBuildTelemetry(origin, event)
		case "CodePipeline Pipeline Execution State Change":
			return pipelineTelemetry(origin, event)
		case "CodePipeline Action Execution State Change":
			return actionTelemetry(origin, event)
		case "ECS Deployment State Change":
			return deploymentTelemetry(origin, event)
		case "ECS Task State Change":
			return taskTelemetry(origin, event)
		default:
			return Result.fail("unread_event")
	}
}
