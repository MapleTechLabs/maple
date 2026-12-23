#!/usr/bin/env bun
/**
 * Seed GitHub Actions CI traces into a Tinybird `traces` datasource, for the Code Review CI tab.
 *
 *   bun scripts/seed-ci-runs.ts --org <orgId> [--repo acme/web] [--days 7] [--dry-run]
 *   bun scripts/seed-ci-runs.ts --ingest https://ingest-pr-<n>.maple.dev --key <ingest-key>
 *
 * Runs and jobs go through the real encoder (`ci-traces/otlp.ts`), so the spans carry exactly the
 * attributes the GitHub integration writes; only the OTLP to row step is done here, the way the
 * ingest gateway does it. The history has a green baseline, slow and flaky test shards, a retried
 * run, cancelled runs and a red streak on `CI` at the end.
 *
 * With `--org` the rows go straight into a Tinybird `traces` datasource (env TINYBIRD_HOST,
 * TINYBIRD_TOKEN; the `.env.local` pair points at the local container). With `--ingest` the OTLP
 * goes through an ingest gateway, which stamps the key's org: the way to seed a PR preview.
 */
import { parseArgs } from "node:util"
import type { OtlpKeyValue, OtlpTracesPayload } from "../packages/backend-core/src/services/ingest/otlp"
import { workflowJobToOtlp, workflowRunToOtlp } from "../packages/backend-vcs/src/services/vcs/ci-traces/otlp"
import {
	Number as Num,
	DateTime,
	BigInt as Big,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodeJsonPretty = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const { values } = parseArgs({
	options: {
		org: { type: "string" },
		ingest: { type: "string" },
		key: { type: "string" },
		repo: { type: "string", default: "acme/web" },
		days: { type: "string", default: "7" },
		"dry-run": { type: "boolean", default: false },
	},
})
const org = values.org ?? "ingest-stamped"
if (values.org === undefined && (values.ingest === undefined || values.key === undefined)) {
	console.error("Pass --org <orgId>, or --ingest <gateway url> --key <ingest key>")
	process.exit(2)
}
const repo = values.repo ?? "acme/web"
const days = Number(values.days)

const MIN = 60_000
const HOUR = Num.multiply(60, MIN)
const now = DateTime.nowUnsafe().epochMilliseconds
let seed = 42
const random = () => {
	seed = Num.remainder(Num.sum(Num.multiply(seed, 1_103_515_245), 12_345), 2 ** 31)
	return Num.divideUnsafe(seed, 2 ** 31)
}
const between = (low: number, high: number) => Num.sum(low, Num.multiply(random(), Num.subtract(high, low)))
const sha = () =>
	Arr.join(
		Array.from({ length: 40 }, () => Math.floor(Num.multiply(random(), 16)).toString(16)),
		"",
	)

interface JobPlan {
	readonly name: string
	readonly minutes: readonly [number, number]
	/** Chance the job fails on its own. */
	readonly flake?: number
	readonly reason?: { readonly path: string; readonly line: number; readonly message: string }
}

const WORKFLOWS: ReadonlyArray<{ name: string; path: string; jobs: ReadonlyArray<JobPlan>; every: number }> =
	[
		{
			name: "CI",
			path: ".github/workflows/ci.yml",
			every: 1,
			jobs: [
				{ name: "Lint", minutes: [1, 2] },
				{ name: "Typecheck", minutes: [3, 4.5] },
				{
					name: "Tests (shard 1/3)",
					minutes: [4, 6],
					flake: 0.06,
					reason: {
						path: "src/checkout/cart.test.ts",
						line: 88,
						message: "AssertionError: expected 3 to be 2",
					},
				},
				{ name: "Tests (shard 2/3)", minutes: [5, 9] },
				{ name: "Tests (shard 3/3)", minutes: [3, 5] },
				{ name: "Build", minutes: [2, 3] },
			],
		},
		{
			name: "CodeQL",
			path: ".github/workflows/codeql.yml",
			every: 3,
			jobs: [{ name: "Analyze (javascript-typescript)", minutes: [6, 11] }],
		},
		{
			name: "Deploy",
			path: ".github/workflows/deploy.yml",
			every: 6,
			jobs: [
				{ name: "Migrate", minutes: [0.5, 1] },
				{ name: "Deploy workers", minutes: [4, 7], flake: 0.04 },
			],
		},
	]

const payloads: OtlpTracesPayload[] = []
const runCount = Num.round(
	Num.divideUnsafe(Num.multiply(Num.multiply(days, 24), HOUR), Num.multiply(45, MIN)),
	0,
)
let runId = 9_000_000_000
for (let i = 0; i < runCount; i = Num.increment(i)) {
	const startedAt = Num.sum(
		Num.sum(
			Num.subtract(now, Num.multiply(Num.multiply(days, 24), HOUR)),
			Num.multiply(Num.multiply(i, 45), MIN),
		),
		between(0, Num.multiply(20, MIN)),
	)
	const pr = Num.sum(1400, Math.floor(Num.divideUnsafe(i, 4)))
	const branch = Num.remainder(i, 5) === 0 ? "main" : `feat/change-${pr}`
	const headSha = sha()
	// The last few CI runs break the same test: the red streak the tab should name.
	const redTail = i >= Num.subtract(runCount, 4)
	for (const [index, workflow] of WORKFLOWS.entries()) {
		if (Num.remainder(i, workflow.every) !== Num.remainder(index, workflow.every)) continue
		if (workflow.name === "Deploy" && branch !== "main") continue
		const cancelled = random() < 0.03
		const attempts = workflow.name === "CI" && Num.remainder(i, 23) === 7 ? 2 : 1
		for (let attempt = 1; attempt <= attempts; attempt = Num.increment(attempt)) {
			runId = Num.increment(runId)
			const runStart = Num.sum(startedAt, Num.multiply(Num.multiply(Num.decrement(attempt), 20), MIN))
			let cursor = runStart
			let failed = false
			const jobs = Arr.map(workflow.jobs, (plan, jobIndex) => {
				const queuedAt = Num.sum(cursor, between(0, 5_000))
				// Runner waits spike in the afternoon (UTC), when everyone pushes.
				const busy =
					DateTime.toDateUtc(DateTime.makeUnsafe(queuedAt)).getUTCHours() >= 13 &&
					DateTime.toDateUtc(DateTime.makeUnsafe(queuedAt)).getUTCHours() <= 17
				const started = Num.sum(queuedAt, between(5_000, busy ? 150_000 : 40_000))
				const completed = Num.sum(
					started,
					Num.multiply(between(plan.minutes[0], plan.minutes[1]), MIN),
				)
				const breaks =
					!cancelled &&
					plan.reason !== undefined &&
					((redTail && workflow.name === "CI") || (attempt === 1 && random() < (plan.flake ?? 0)))
				const flaked = !cancelled && !breaks && attempt === 1 && attempts === 2 && jobIndex === 2
				const conclusion = cancelled ? "cancelled" : breaks || flaked ? "failure" : "success"
				if (conclusion === "failure") failed = true
				return {
					plan,
					conclusion,
					job: {
						kind: "workflow-job" as const,
						provider: "github" as const,
						externalInstallationId: "1",
						externalRepoId: "1",
						repoFullName: repo,
						runId: String(runId),
						runAttempt: attempt,
						jobId: String(Num.sum(Num.multiply(runId, 10), jobIndex)),
						name: plan.name,
						workflowName: workflow.name,
						conclusion,
						headBranch: branch,
						headSha,
						runnerName: `GitHub Actions ${Num.increment(jobIndex)}`,
						labels: ["ubuntu-latest"],
						url: `https://github.com/${repo}/actions/runs/${runId}/job/${Num.sum(Num.multiply(runId, 10), jobIndex)}`,
						queuedAtMs: Num.round(queuedAt, 0),
						startedAtMs: Num.round(started, 0),
						completedAtMs: Num.round(completed, 0),
						steps: Arr.map(
							[
								{
									number: 1,
									name: "Set up job",
									conclusion: "success",
									start: started,
									end: Num.sum(started, 2_000),
								},
								{
									number: 2,
									name: "Run actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955",
									conclusion: "success",
									start: Num.sum(started, 2_000),
									end: Num.sum(started, 6_000),
								},
								{
									number: 3,
									name: `Run ${plan.name}`,
									conclusion,
									start: Num.sum(started, 6_000),
									end: completed,
								},
							],
							(step) => ({
								number: step.number,
								name: step.name,
								conclusion: step.conclusion,
								startedAtMs: Num.round(step.start, 0),
								completedAtMs: Num.round(step.end, 0),
							}),
						),
					},
				}
			})
			const completedAt = Num.ReducerMax.combineAll(Arr.map(jobs, (entry) => entry.job.completedAtMs))
			cursor = completedAt
			payloads.push(
				workflowRunToOtlp({
					kind: "workflow-run",
					provider: "github",
					externalInstallationId: "1",
					externalRepoId: "1",
					repoFullName: repo,
					runId: String(runId),
					runAttempt: attempt,
					runNumber: Num.subtract(runId, 9_000_000_000),
					workflowName: workflow.name,
					workflowPath: workflow.path,
					triggerEvent: branch === "main" ? "push" : "pull_request",
					conclusion: cancelled ? "cancelled" : failed ? "failure" : "success",
					headBranch: branch,
					headSha,
					actorLogin: ["ada", "grace", "linus"][Num.remainder(i, 3)] ?? "ada",
					pullRequestNumbers: branch === "main" ? [] : [pr],
					url: `https://github.com/${repo}/actions/runs/${runId}`,
					startedAtMs: Num.round(runStart, 0),
					completedAtMs: completedAt,
				}),
				...Arr.map(jobs, ({ job, conclusion, plan }) =>
					workflowJobToOtlp(
						job,
						conclusion === "failure" && plan.reason !== undefined
							? [
									{
										level: "failure",
										message: plan.reason.message,
										title: "Test failed",
										path: plan.reason.path,
										startLine: plan.reason.line,
									},
									{
										level: "failure",
										message: "Process completed with exit code 1.",
										title: null,
										path: null,
										startLine: null,
									},
								]
							: [],
					),
				),
			)
		}
	}
}

// OTLP to `traces` rows, as the ingest gateway writes them.
const valueOf = (kv: OtlpKeyValue) => ("stringValue" in kv.value ? kv.value.stringValue : kv.value.intValue)
const mapOf = (attributes: ReadonlyArray<OtlpKeyValue>) =>
	Rec.fromEntries(Arr.map(attributes, (kv) => [kv.key, valueOf(kv)]))
const timeOf = (nanos: string) => {
	const ms = Number(Str.slice(0, -6)(nanos))
	return `${Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))}.${Str.padStart(9, "0")(Str.slice(-9)(nanos))}`
}
const kindOf = (kind: number) => (kind === 2 ? "Server" : "Internal")
const statusOf = (code: number) => (code === 2 ? "Error" : code === 1 ? "Ok" : "Unset")

const rows = Arr.flatMap(payloads, (payload) =>
	Arr.flatMap(payload.resourceSpans, (resourceSpan) => {
		const attributes = mapOf(resourceSpan.resource.attributes)
		const resource = {
			...attributes,
			maple_org_id: org,
			maple_ingest_source: "seed-ci-runs",
		}
		return Arr.flatMap(resourceSpan.scopeSpans, (scopeSpan) =>
			Arr.map(scopeSpan.spans, (span) => ({
				start_time: timeOf(span.startTimeUnixNano),
				trace_id: span.traceId,
				span_id: span.spanId,
				parent_span_id: span.parentSpanId,
				trace_state: "",
				span_name: span.name,
				span_kind: kindOf(span.kind),
				service_name: attributes["service.name"] ?? "github-actions",
				resource_schema_url: "",
				resource_attributes: resource,
				scope_schema_url: "",
				scope_name: scopeSpan.scope.name,
				scope_version: "",
				scope_attributes: {},
				// A JSON number: a quoted UInt64 lands in quarantine. Nanosecond spans of days stay exact.
				duration: Number(Big.subtract(BigInt(span.endTimeUnixNano), BigInt(span.startTimeUnixNano))),
				status_code: statusOf(span.status.code),
				status_message: span.status.message,
				span_attributes: mapOf(span.attributes),
				events_timestamp: Arr.map(span.events ?? [], (event) => timeOf(event.timeUnixNano)),
				events_name: Arr.map(span.events ?? [], (event) => event.name),
				events_attributes: Arr.map(span.events ?? [], (event) => mapOf(event.attributes)),
				links_trace_id: [],
				links_span_id: [],
				links_trace_state: [],
				links_attributes: [],
			})),
		)
	}),
)

const runs = Arr.filter(rows, (row) => row.parent_span_id === "").length
console.log(`${runs} runs, ${rows.length} spans for ${org} (${repo}, last ${days} days)`)
if (values["dry-run"]) {
	console.log(encodeJsonPretty(rows.slice(0, 2)))
	process.exit(0)
}

if (values.ingest !== undefined && values.key !== undefined) {
	for (const payload of payloads) {
		const response = await fetch(`${Str.replace(/\/+$/, "")(values.ingest)}/v1/traces`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${values.key}` },
			body: encodeJson(payload),
		})
		if (!response.ok) {
			console.error(`The gateway answered ${response.status}: ${await response.text()}`)
			process.exit(1)
		}
	}
	console.log(`Sent ${payloads.length} OTLP payloads.`)
	process.exit(0)
}

const host = process.env.TINYBIRD_HOST
const token = process.env.TINYBIRD_TOKEN
if (!host || !token) {
	console.error("TINYBIRD_HOST and TINYBIRD_TOKEN are required")
	process.exit(2)
}
const BATCH = 2_000
for (let start = 0; start < rows.length; start = Num.sum(start, BATCH)) {
	const body = Arr.join(
		Arr.map(rows.slice(start, Num.sum(start, BATCH)), (row) => encodeJson(row)),
		"\n",
	)
	const response = await fetch(`${Str.replace(/\/+$/, "")(host)}/v0/events?name=traces&wait=true`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body,
	})
	if (!response.ok) {
		console.error(`Tinybird answered ${response.status}: ${await response.text()}`)
		process.exit(1)
	}
}
console.log("Seeded.")
