import { afterEach, assert, describe, it } from "@effect/vitest"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { durableStep } from "@maple/backend/platform/durable-step"
import { SandboxTimeoutError } from "@maple/backend/services/sandbox/contract"
import { REPO_SANDBOX_IMPLEMENTATION } from "@maple/backend/services/sandbox/repo-mount"
import {
	RepoSandboxService,
	type RepoSandboxServiceApi,
} from "@maple/backend/services/sandbox/RepoSandboxService"
import {
	ExecutorService,
	type ExecutorServiceApi,
	ExecutorServiceError,
} from "@maple/backend/services/sandbox/ExecutorService"
import { ExecutorInstall } from "@maple/domain/executor"
import {
	SecurityAuditStore,
	type SecurityAuditOrgStore,
} from "@maple/backend/services/security-audit/SecurityAuditStore"
import { aiCreditsUsd } from "@maple/domain/billing"
import { OrgId as OrgIdSchema } from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import type { SecurityAuditTargetId, SecurityAuditWorkflowPayload } from "@maple/domain/security-audit"
import {
	type AgentInvocation,
	AuditAgentError,
	type AuditAgentsApi,
	AuditStoreError,
	coverageId,
	type Finding,
} from "@maple/security-audit"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Cause,
	ConfigProvider,
	Duration,
	Effect,
	Exit,
	Layer,
	Logger,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import {
	AiCredits,
	AiCreditsUnavailable,
	AiCreditsExhausted,
} from "@maple/backend/services/billing/AiCredits"
import { auditWithAgents, toSandboxStepError } from "./workflow.run"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const SHA = Str.repeat(40)("a")

/** `f` of a present value, else undefined: what `?.` gives. */
const maybe = <A, B>(value: A | null | undefined, f: (present: A) => B): B | undefined =>
	value === null || value === undefined ? undefined : f(value)
const refs = {
	surface: "src/routes/keys.ts#POST /keys",
	boundary: "src/auth.ts#requireOrg",
	subsystem: "src",
	attack_class: "ATTACK-CLASSES.md#Access control",
}
const unitId = coverageId(refs)

/** A deep run's agents, answering from the role alone; records who was called and, given one, costs it. */
const scriptedAgents = (calls: Array<string>, costUsd?: number): AuditAgentsApi => ({
	run: (invocation: AgentInvocation) =>
		Effect.sync(() => {
			calls.push(invocation.agentId)
			const text =
				invocation.role === "recon"
					? "facts"
					: invocation.role === "synthesis"
						? JSON.stringify({
								architecture_md: "An API with org-scoped keys.",
								units: [
									{
										canonical_refs: refs,
										surface: "POST /keys",
										boundary: "org scope",
										subsystem: "src",
										attack_class: "Access control",
										starting_paths: ["src/routes/keys.ts"],
										ordinary_attack_class_block: "ATTACK-CLASSES.md#Access control",
										selected_companion_blocks: [],
										excluded_blocks: [],
									},
								],
							})
						: invocation.role === "hunter"
							? JSON.stringify({
									units: [
										{
											coverage_id: unitId,
											disposition: "covered",
											reviewed_paths: ["src/routes/keys.ts"],
											checks: [
												{
													agent_id: invocation.agentId,
													reviewed_paths: ["src/routes/keys.ts"],
													invariant: "org scope",
													method: "source",
													result: "scoped by requireOrg",
													artifact: null,
												},
											],
											candidate_fingerprints: [],
											unresolved: [],
										},
									],
									candidates: [],
									hardening: [],
									uncovered: [],
								})
							: JSON.stringify({
									missing_units: [],
									reassign_ids: [],
									resolved_prior_leads: [],
									stop: true,
								})
			return costUsd === undefined
				? { text }
				: { text, usage: { inputTokens: 100, outputTokens: 10, costUsd } }
		}),
})

/** `<commits> <files> <bytes> <lfs files> <lfs source files>`, as the size probe prints it: a small repository. */
const SMALL_REPO = "120 40 81920 0 0\n"

const sandbox = (
	commands: Array<string>,
	size: string = SMALL_REPO,
	/** The manifests and config files the checkout tracks, by path. */
	tree: Record<string, string> = {},
): RepoSandboxServiceApi => {
	const ok = (stdout: string) =>
		Effect.succeed({ exitCode: 0, stdout, stderr: "", wallTimeMs: 1, truncated: false })
	return {
		prepare: () => Effect.void,
		report: () => ok(""),
		exec: (_org, _target, options) =>
			Effect.suspend(() => {
				if (
					options.command === "bash" &&
					Arr.some(options.args, (arg) => Str.includes("awk -F/")(arg))
				) {
					commands.push("list directories")
					return ok("src\nsrc/routes\n")
				}
				if (options.command === "bash") {
					commands.push("measure size")
					return ok(size)
				}
				if (options.args.includes("ls-files")) {
					commands.push("list manifests")
					return ok(Arr.join(Rec.keys(tree), "\n"))
				}
				const shown = Arr.findFirst(options.args, (arg) => Str.startsWith("HEAD:")(arg))
				if (Option.isSome(shown)) return ok(tree[Str.slice("HEAD:".length)(shown.value)] ?? "")
				commands.push(Arr.join([options.command, ...options.args], " "))
				return ok(options.args[0] === "rev-parse" ? `${SHA}\n` : "src/routes/keys.ts\n")
			}),
		grep: () => ok(""),
		listFiles: () => ok(""),
		readFile: () => ok(""),
	}
}

/** A deployment without an execution sandbox, as every test has unless it provides one. */
const unboundExecutor: ExecutorServiceApi = {
	available: false,
	prepare: () => Effect.die("no executor in this test"),
	run: () => Effect.die("no executor in this test"),
	release: () => Effect.void,
	destroy: () => Effect.void,
}

/** A step service that records names and replays a recorded result, as Cloudflare does after a restart. */
const replayingStep = (recorded: Map<string, unknown>): Cloudflare.WorkflowStep["Service"] => ({
	do: <T>(options: Cloudflare.WorkflowTaskOptions<T, any, any>) =>
		Effect.suspend(() => {
			// SAFETY: a name is only ever recorded with the value its own step produced, as in Cloudflare.
			if (recorded.has(options.name)) return Effect.succeed(recorded.get(options.name) as T)
			// SAFETY: alchemy's own step wrapper makes the same narrowing before it runs the Effect.
			return (options.effect as Effect.Effect<T>).pipe(
				Effect.tap((value) => Effect.sync(() => recorded.set(options.name, value))),
			)
		}),
	sleep: () => Effect.void,
	sleepUntil: () => Effect.void,
	waitForEvent: () => Effect.die("unused"),
})

/** The store over a fresh database, and an HTTP client no test reaches: billing is unconfigured. */
const testLayer = () =>
	Layer.mergeAll(
		Layer.succeed(ExecutorService, unboundExecutor),
		SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
		AiCredits.unmetered,
		BillingCustomerResolver.standalone,
		Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make(() => Effect.die("no network in tests")),
		),
	)

const setup = Effect.gen(function* () {
	const store = (yield* SecurityAuditStore).forOrg(Schema.decodeSync(OrgIdSchema)("org_a"))
	const target = yield* store.createTarget({
		repository: "acme/api",
		branch: "main",
		createdBy: Schema.decodeSync(UserId)("user_a"),
	})
	return { store, target }
})

const payloadFor = (runId: string, priorRunId: string | null = null): SecurityAuditWorkflowPayload => ({
	orgId: "org_a",
	runId,
	repository: "acme/api",
	ref: "main",
	profile: "deep",
	scopePaths: [],
	budget: 400,
	models: {
		discovery: "deepseek/deepseek-v4.1-flash-1017:nitro",
		validation: "anthropic/claude-sonnet-5.5",
	},
	priorRunId,
})

/** An Autumn track body, as the billing test reads it. */
const Charge = Schema.Struct({
	value: Schema.Number,
	properties: Schema.Struct({ kind: Schema.String }),
})
const decodeCharge = Schema.decodeUnknownSync(Schema.fromJsonString(Charge))

describe("auditWithAgents", () => {
	it.effect("warns and still audits when the repository's directories cannot be listed", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const base = sandbox([])
			const unlistable: RepoSandboxServiceApi = {
				...base,
				exec: (org, repo, options) =>
					options.command === "bash" &&
					Arr.some(options.args, (arg) => Str.includes("awk -F/")(arg))
						? Effect.succeed({
								exitCode: 128,
								stdout: "",
								stderr: "fatal: not a git repository",
								wallTimeMs: 1,
								truncated: false,
							})
						: base.exec(org, repo, options),
			}
			const warnings: Array<unknown> = []
			const calls: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
				Effect.provideService(RepoSandboxService, unlistable),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))])),
			)
			assert.isTrue(calls.length > 0)
			assert.isTrue(
				Arr.some(warnings, (message) =>
					Str.includes("Could not list the repository's directories")(String(message)),
				),
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("pins the commit, records it on the run, runs the engine and finishes the run", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			const commands: Array<string> = []
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents(calls)),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox(commands)),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const finished = yield* store.getRun(run.id)
			const units = yield* store.listUnits(run.id)
			assert.deepStrictEqual(
				[
					result.status,
					Option.map(finished, (r) => [r.status, r.sourceRef]),
					Arr.map(units, (u) => u.status),
				],
				// The row records the pinned commit, which the next run diffs against.
				["complete", Option.some(["complete", SHA]), ["covered"]],
			)
			assert.deepStrictEqual(commands, [
				"git rev-parse HEAD",
				"measure size",
				"list manifests",
				"list directories",
			])
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("gives hunters the repository's directories, listed once per run", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const prompts: Array<AgentInvocation> = []
			const agents = scriptedAgents([])
			const recording: AuditAgentsApi = {
				run: (invocation) =>
					Effect.andThen(
						Effect.sync(() => prompts.push(invocation)),
						agents.run(invocation),
					),
			}
			const commands: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(recording)).pipe(
				Effect.provideService(RepoSandboxService, sandbox(commands)),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const hunter =
				Option.getOrUndefined(Arr.findFirst(prompts, (i) => i.role === "hunter"))?.prompt ?? ""
			assert.include(hunter, "src/\n  routes/")
			assert.strictEqual(Arr.filter(commands, (c) => c === "list directories").length, 1)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("bills each agent's sandbox fee and marked-up model cost to AI credits, once", () => {
		const charges: Array<{ readonly key: string | undefined; readonly body: typeof Charge.Type }> = []
		const recording = HttpClient.make((request) =>
			Effect.sync(() => {
				const text =
					request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}"
				charges.push({ key: request.headers["idempotency-key"], body: decodeCharge(text) })
				return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
			}),
		)
		return Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents(calls, 0.25)),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const row = yield* store.getRun(run.id)
			const valuesOf = (kind: string) =>
				Arr.flatMap(charges, ({ body }) => (body.properties.kind === kind ? [body.value] : []))
			assert.isTrue(calls.length >= 8)
			assert.deepStrictEqual(
				{
					sandbox: valuesOf("sandbox"),
					model: valuesOf("model"),
					keys: new Set(Arr.map(charges, (c) => c.key)).size,
					runSandboxUsd: Option.map(row, (r) => r.sandboxUsd),
				},
				{
					sandbox: Arr.map(calls, () => 0.05),
					model: Arr.map(calls, () => aiCreditsUsd(0.25)),
					keys: calls.length * 2,
					runSandboxUsd: Option.some(Arr.reduce(calls, 0, (sum) => sum + 0.05)),
				},
			)
		}).pipe(
			Effect.provide([
				Layer.succeed(ExecutorService, unboundExecutor),
				SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
				AiCredits.unmetered,
				BillingCustomerResolver.standalone,
				Layer.succeed(HttpClient.HttpClient, recording),
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						AUTUMN_SECRET_KEY: "am_sk_test",
						SECURITY_AUDIT_SANDBOX_FEE_USD: "0.05",
					}),
				),
			]),
		)
	})

	it.effect("bills nothing on the org's own OpenRouter key, with no AI credits to spend", () => {
		const charges: Array<string> = []
		const recording = HttpClient.make((request) =>
			Effect.sync(() => {
				charges.push(request.url)
				return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
			}),
		)
		const noCredits = Layer.succeed(AiCredits, {
			ensure: () =>
				Effect.fail(
					new AiCreditsExhausted({ message: "no credits", reason: "no_credits", resetsAt: null }),
				),
		})
		return Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			const result = yield* auditWithAgents(
				payloadFor(run.id),
				() => Effect.succeed(scriptedAgents(calls, 0.25)),
				{ ownKey: true },
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const row = yield* store.getRun(run.id)
			assert.isTrue(calls.length >= 8)
			assert.deepStrictEqual(
				{
					status: result.status,
					charges: charges.length,
					runSandboxUsd: Option.map(row, (r) => r.sandboxUsd),
					modelUsd: Math.round((yield* store.orgSpendUsd(0)) * 100) / 100 > 0,
				},
				{ status: "complete", charges: 0, runSandboxUsd: Option.some(0), modelUsd: true },
			)
		}).pipe(
			Effect.provide([
				Layer.succeed(ExecutorService, unboundExecutor),
				SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
				noCredits,
				BillingCustomerResolver.standalone,
				Layer.succeed(HttpClient.HttpClient, recording),
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						AUTUMN_SECRET_KEY: "am_sk_test",
						SECURITY_AUDIT_SANDBOX_FEE_USD: "0.05",
					}),
				),
			]),
		)
	})

	it.effect(
		"stops launching agents once the org's spend reaches its monthly limit, ending incomplete",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				yield* store.saveSettings({
					monthlySpendLimitUsd: 1,
					discoveryModel: "deepseek/deepseek-v4.1-flash-1017:nitro",
					validationModel: "anthropic/claude-sonnet-5.5",
					updatedBy: Schema.decodeSync(UserId)("user_a"),
				})
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const calls: Array<string> = []
				const result = yield* auditWithAgents(payloadFor(run.id), () =>
					Effect.succeed(scriptedAgents(calls, 0.25)),
				).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const row = yield* store.getRun(run.id)
				assert.deepStrictEqual(
					{
						status: result.status,
						// Each agent bills $0.30 of models and $0.02 of sandbox: four reach the $1
						// limit, and the fifth is refused.
						agents: calls.length,
						spent: Math.round((yield* store.orgSpendUsd(0)) * 100) / 100,
						reason: Option.map(row, (r) =>
							maybe(r.incompleteReason, (reason) =>
								Arr.contains(Str.split("; ")(reason), "org_spend_limit_reached"),
							),
						),
					},
					{ status: "incomplete", agents: 4, spent: 1.28, reason: Option.some(true) },
				)
			}).pipe(Effect.provide(testLayer())),
	)

	it.effect("stops launching agents once the org's AI credits run out, ending incomplete", () => {
		const checks = { left: 3 }
		const runningOut = Layer.succeed(AiCredits, {
			ensure: () =>
				Effect.suspend(() => {
					checks.left -= 1
					return checks.left >= 0
						? Effect.void
						: Effect.fail(
								new AiCreditsExhausted({
									message: "no credits left",
									reason: "used_up",
									resetsAt: null,
								}),
							)
				}),
		})
		return Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents(calls)),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				{
					status: result.status,
					agents: calls.length,
					reason: Option.map(row, (r) =>
						maybe(r.incompleteReason, (reason) =>
							Arr.contains(Str.split("; ")(reason), "org_no_ai_credits"),
						),
					),
				},
				{ status: "incomplete", agents: 3, reason: Option.some(true) },
			)
		}).pipe(
			Effect.provide([
				Layer.succeed(ExecutorService, unboundExecutor),
				SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
				runningOut,
				BillingCustomerResolver.standalone,
				Layer.succeed(
					HttpClient.HttpClient,
					HttpClient.make(() => Effect.die("no network in tests")),
				),
			]),
		)
	})

	it.effect("waits out a billing outage before an agent instead of ending the run", () => {
		// Five failed reads in a row: one agent's spend check retried through them.
		const outage = { left: 5 }
		const flaky = Layer.succeed(AiCredits, {
			ensure: () =>
				Effect.suspend(() => {
					outage.left -= 1
					return outage.left >= 0
						? Effect.fail(new AiCreditsUnavailable({ message: "Transport error" }))
						: Effect.void
				}),
		})
		return Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			const attempts: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts)),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				{
					// One spend check per agent, plus the five that met the outage.
					extraChecks:
						Arr.filter(attempts, (name) => Str.startsWith("org-budget:")(name)).length -
						calls.length,
					unavailable: Option.map(row, (r) =>
						Str.includes("org_budget_unavailable")(r.incompleteReason ?? ""),
					),
					ran: calls.length > 1,
				},
				{ extraChecks: 5, unavailable: Option.some(false), ran: true },
			)
		}).pipe(
			Effect.provide([
				Layer.succeed(ExecutorService, unboundExecutor),
				SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
				flaky,
				BillingCustomerResolver.standalone,
				Layer.succeed(
					HttpClient.HttpClient,
					HttpClient.make(() => Effect.die("no network in tests")),
				),
			]),
		)
	})

	it.effect(
		"refuses a repository over a size limit before any agent, marking the run failed with why",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const calls: Array<string> = []
				// 250,000 tracked files, 3 of them source files in Git LFS.
				const exit = yield* Effect.exit(
					auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
						Effect.provideService(
							RepoSandboxService,
							sandbox([], "5000 250000 524288000 3 3\nsrc/a.ts\nsrc/b.ts\nsrc/c.ts\n"),
						),
						Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					),
				)
				const row = yield* store.getRun(run.id)
				assert.deepStrictEqual(
					{
						exit: exit._tag,
						agents: calls.length,
						orgSpent: yield* store.orgSpendUsd(0),
						row: Option.map(row, (r) => [r.status, r.error, r.invocationsSpent]),
					},
					{
						exit: "Failure",
						agents: 0,
						orgSpent: 0,
						row: Option.some([
							"failed",
							"repository_refused: the repository was not audited because it tracks 250000 files, over the 100000 limit; it stores 3 source files in Git LFS, whose content the checkout does not hold (limit 0; for example src/a.ts, src/b.ts, src/c.ts).",
							0,
						]),
					},
				)
			}).pipe(Effect.provide(testLayer())),
	)

	it.effect("audits a repository whose Git LFS files are media, noting them on the run", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			// 22,389 files in Git LFS, none of them source.
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([], "120 40 81920 22389 0\n")),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const notes = Arr.filter(yield* store.listEvents(run.id), (event) => event.kind === "Note")
			assert.deepStrictEqual(
				{ status: result.status, notes: Arr.map(notes, (event) => event.detail?.message) },
				{
					status: "complete",
					notes: [
						"22389 files stored in Git LFS were not audited: the checkout holds their pointers, not their content.",
					],
				},
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect(
		"labels the run source-only with its ecosystems and private dependencies, in row and report",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const tree = {
					"package.json": "{}",
					".npmrc": "@acme:registry=https://npm.pkg.github.com",
					"tools/go.mod": "module acme.dev/tools\n",
				}
				yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([], SMALL_REPO, tree)),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const row = yield* store.getRun(run.id)
				const line =
					"Source-only review: no execution sandbox for Node.js, Go yet; private dependencies detected, which cannot be installed without credentials (.npmrc: private source npm.pkg.github.com)"
				assert.deepStrictEqual(
					Option.map(row, (r) => ({
						mode: r.executionProfile?.mode ?? "none",
						ecosystems:
							maybe(r.executionProfile, (profile) => Arr.join(profile.ecosystems, ",")) ??
							"none",
						inReport:
							maybe(r.reports, (reports) => Str.includes(`- ${line}.`)(reports.report)) ??
							false,
						inNeedsValidation:
							maybe(r.reports, (reports) => Str.includes(line)(reports.needsValidation)) ??
							false,
					})),
					Option.some({
						mode: "source_only",
						ecosystems: "node,go",
						inReport: true,
						inNeedsValidation: true,
					}),
				)
			}).pipe(Effect.provide(testLayer())),
	)

	describe("with an execution sandbox", () => {
		/** An executor that records what it was asked, preparing with `prepared` (or failing). */
		const recordingExecutor = (prepared: "installed" | "fails" | "unavailable") => {
			const asked: Array<string> = []
			const executor: ExecutorServiceApi = {
				available: true,
				prepare: (_org, runId, target) =>
					Effect.suspend(() => {
						asked.push(`prepare ${runId} ${target.sha}`)
						return prepared === "fails"
							? Effect.fail(
									new ExecutorServiceError({
										message: "npm ci failed",
										reason: "prepare_failed",
									}),
								)
							: prepared === "unavailable"
								? Effect.fail(
										new ExecutorServiceError({
											message: "the executor could not start its container",
											reason: "unavailable",
										}),
									)
								: Effect.succeed([
										new ExecutorInstall({
											dir: ".",
											manager: "npm",
											outcome: "installed",
											detail: "added 3",
										}),
									])
					}),
				run: () => Effect.die("no command runs in this test"),
				release: () => Effect.void,
				destroy: (runId) => Effect.sync(() => void asked.push(`destroy ${runId}`)),
			}
			return { executor, asked }
		}

		/** What the agents were given: execution or not, and every prompt. */
		interface Seen {
			execution: boolean | undefined
			readonly prompts: Array<string>
		}

		/** Agents that record whether they were given execution, and every prompt. */
		const watched = (seen: Seen) => (_source: unknown, execution?: unknown) => {
			seen.execution = execution !== undefined
			const agents = scriptedAgents([])
			return Effect.succeed<AuditAgentsApi>({
				run: (invocation) => {
					seen.prompts.push(invocation.prompt)
					return agents.run(invocation)
				},
			})
		}

		it.effect("prepares a Node repository once, gives agents execution, and destroys it after", () =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const { executor, asked } = recordingExecutor("installed")
				const seen: Seen = { execution: undefined, prompts: [] }
				yield* auditWithAgents(payloadFor(run.id), watched(seen)).pipe(
					Effect.provideService(
						RepoSandboxService,
						sandbox([], SMALL_REPO, { "package.json": "{}", "package-lock.json": "{}" }),
					),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					Effect.provideService(ExecutorService, executor),
				)
				const row = yield* store.getRun(run.id)
				assert.deepStrictEqual(asked, [`prepare ${run.id} ${SHA}`, `destroy ${run.id}`])
				assert.isTrue(seen.execution)
				assert.isTrue(
					Arr.some(seen.prompts, (prompt) =>
						Str.includes("The parent-approved OS-enforced sandbox is available")(prompt),
					),
				)
				assert.isTrue(
					Arr.some(seen.prompts, (prompt) => Str.includes("the root (npm, installed)")(prompt)),
				)
				assert.deepStrictEqual(
					Option.map(row, (r) => r.executionProfile?.mode ?? "none"),
					Option.some("executable"),
				)
			}).pipe(Effect.provide(testLayer())),
		)

		it.effect("runs source-only, saying why, when prepare fails", () =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const { executor, asked } = recordingExecutor("fails")
				const seen: Seen = { execution: undefined, prompts: [] }
				yield* auditWithAgents(payloadFor(run.id), watched(seen)).pipe(
					Effect.provideService(
						RepoSandboxService,
						sandbox([], SMALL_REPO, { "package.json": "{}" }),
					),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					Effect.provideService(ExecutorService, executor),
				)
				const row = yield* store.getRun(run.id)
				assert.deepStrictEqual(asked, [`prepare ${run.id} ${SHA}`])
				assert.isFalse(seen.execution)
				assert.isTrue(
					Arr.some(seen.prompts, (prompt) =>
						Str.includes("could not prepare the repository: npm ci failed")(prompt),
					),
				)
				assert.deepStrictEqual(
					Option.map(row, (r) => [r.executionProfile?.mode, r.executionProfile?.reasons.at(-1)]),
					Option.some([
						"source_only",
						"the execution sandbox could not prepare the repository: npm ci failed",
					]),
				)
			}).pipe(Effect.provide(testLayer())),
		)

		it.effect("degrades to source-only, never a failed run, when the executor stays unavailable", () =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const { executor } = recordingExecutor("unavailable")
				const seen: Seen = { execution: undefined, prompts: [] }
				yield* auditWithAgents(payloadFor(run.id), watched(seen)).pipe(
					Effect.provideService(
						RepoSandboxService,
						sandbox([], SMALL_REPO, { "package.json": "{}" }),
					),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					Effect.provideService(ExecutorService, executor),
				)
				const row = yield* store.getRun(run.id)
				assert.isFalse(seen.execution)
				assert.deepStrictEqual(
					Option.map(row, (r) => [r.status === "failed", r.executionProfile?.mode ?? "none"]),
					Option.some([false, "source_only"]),
				)
			}).pipe(Effect.provide(testLayer())),
		)

		it.effect("prepares nothing for a repository in an ecosystem the sandbox cannot run", () =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const { executor, asked } = recordingExecutor("installed")
				const seen: Seen = { execution: undefined, prompts: [] }
				yield* auditWithAgents(payloadFor(run.id), watched(seen)).pipe(
					Effect.provideService(
						RepoSandboxService,
						sandbox([], SMALL_REPO, { "go.mod": "module acme.dev/api\n" }),
					),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					Effect.provideService(ExecutorService, executor),
				)
				assert.deepStrictEqual(asked, [])
				assert.isFalse(seen.execution)
			}).pipe(Effect.provide(testLayer())),
		)
	})

	it.effect("keeps a recorded size verdict on replay when the limits changed since", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			// A deploy lowered the file limit below this repository's 40 files after the step recorded.
			const lowered = ConfigProvider.layer(
				ConfigProvider.fromUnknown({ SECURITY_AUDIT_MAX_FILES: "10" }),
			)
			const replayed = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>([["repo-size", { violations: [] }]])
			const replay = yield* auditWithAgents(payloadFor(replayed.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
				Effect.provide(lowered),
			)
			// A fresh run under the new limit is refused, so the limit itself is in force.
			const fresh = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const freshExit = yield* Effect.exit(
				auditWithAgents(payloadFor(fresh.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
					Effect.provide(lowered),
				),
			)
			assert.deepStrictEqual([replay.status, freshExit._tag], ["complete", "Failure"])
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("refuses a repository whose size cannot be measured", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const calls: Array<string> = []
			yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([], "")),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[
					calls.length,
					Option.map(row, (r) => [r.status, maybe(r.error, Str.includes("could not be measured"))]),
				],
				[0, Option.some(["failed", true])],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("settles the run incomplete when its org-budget step dies, launching no agent", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const replaying = replayingStep(new Map())
			// The reservation step times out, which the step surfaces as a defect.
			const step: Cloudflare.WorkflowStep["Service"] = {
				...replaying,
				do: (options) =>
					Str.startsWith("org-budget:")(options.name)
						? Effect.die(new Error("step timed out after 30 seconds"))
						: replaying.do(options),
			}
			const calls: Array<string> = []
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents(calls)),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, step),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				{
					status: result.status,
					agents: calls.length,
					row: Option.map(row, (r) => [
						r.status,
						r.finishedAt !== null,
						maybe(r.incompleteReason, (reason) =>
							Arr.contains(Str.split("; ")(reason), "org_budget_unavailable"),
						),
					]),
				},
				{ status: "incomplete", agents: 0, row: Option.some(["incomplete", true, true]) },
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("leaves the run open for the replay when its Durable Object is reset mid-agent", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const replaying = replayingStep(new Map())
			const step: Cloudflare.WorkflowStep["Service"] = {
				...replaying,
				do: (options) =>
					Str.startsWith("agent:")(options.name)
						? Effect.die(
								new Error(
									"Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.",
								),
							)
						: replaying.do(options),
			}
			const exit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, step),
				),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[Exit.hasInterrupts(exit), Option.map(row, (r) => [r.status, r.finishedAt])],
				[true, Option.some(["in_progress", null])],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("marks the run failed when the sandbox cannot pin the commit", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const broken: RepoSandboxServiceApi = {
				...sandbox([]),
				prepare: () => Effect.die("repository sandbox is not available on this stage"),
			}
			const exit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, broken),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[
					exit._tag,
					Option.map(row, (r) => [
						r.status,
						maybe(r.error, Str.includes("not available on this stage")),
					]),
				],
				["Failure", Option.some(["failed", true])],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("replays recorded agent steps instead of running those agents again", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>()
			const first: Array<string> = []
			const second: Array<string> = []
			const replaying = replayingStep(recorded)
			// The first pass is evicted at settle, so the run is still open when it replays.
			const evictions = { settle: 1 }
			const step: Cloudflare.WorkflowStep["Service"] = {
				...replaying,
				do: (options) => {
					if (options.name !== "settle" || evictions.settle === 0) return replaying.do(options)
					evictions.settle -= 1
					return Effect.interrupt
				},
			}
			const once = (calls: Array<string>) =>
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, step),
				)
			const evicted = yield* Effect.exit(once(first))
			const spentBefore = yield* store.orgSpendUsd(0)
			const replay = yield* once(second)
			assert.isTrue(Exit.hasInterrupts(evicted))
			assert.isTrue(first.length >= 8)
			assert.deepStrictEqual(
				[
					second,
					replay.status,
					Arr.filter([...recorded.keys()], (k) => Str.startsWith("agent:")(k)).length,
					yield* store.orgSpendUsd(0),
				],
				// The replay bills no agent's sandbox fee a second time.
				[[], "complete", first.length, spentBefore],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("diffs against the prior run's commit and hands the engine its ledger", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
			yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const next = yield* store.startRun({
				targetId: target.id,
				kind: "revalidation",
				sourceRef: "main",
			})
			const commands: Array<string> = []
			yield* auditWithAgents(payloadFor(next.id, prior.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox(commands)),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const units = yield* store.listUnits(next.id)
			assert.deepStrictEqual(
				[commands, Arr.map(units, (u) => u.unit.prior_status)],
				[
					[
						"git rev-parse HEAD",
						"measure size",
						"list manifests",
						"list directories",
						`git --no-optional-locks -c core.quotePath=false diff --name-only --no-renames ${SHA} HEAD --`,
					],
					["prior_covered_changed_source"],
				],
			)
		}).pipe(Effect.provide(testLayer())),
	)
})

describe("auditWithAgents, prior runs", () => {
	it.effect("ignores a prior run that has not finished", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			// One target holds one running run, so the unfinished prior run belongs to a sibling branch target.
			const sibling = yield* store.createTarget({
				repository: "acme/api",
				branch: "release",
				createdBy: Schema.decodeSync(UserId)("user_a"),
			})
			const unfinished = yield* store.startRun({ targetId: sibling.id, kind: "manual", sourceRef: SHA })
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const commands: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id, unfinished.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox(commands)),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const units = yield* store.listUnits(run.id)
			assert.deepStrictEqual(
				[commands, Arr.map(units, (u) => u.unit.prior_status)],
				[["git rev-parse HEAD", "measure size", "list manifests", "list directories"], ["none"]],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("treats a failed diff against the prior commit as everything changed", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
			yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const next = yield* store.startRun({
				targetId: target.id,
				kind: "revalidation",
				sourceRef: "main",
			})
			const unreachable: RepoSandboxServiceApi = {
				...sandbox([]),
				exec: (org, target, options) =>
					options.command === "bash"
						? sandbox([]).exec(org, target, options)
						: Effect.succeed(
								options.args[0] === "rev-parse"
									? {
											exitCode: 0,
											stdout: `${SHA}\n`,
											stderr: "",
											wallTimeMs: 1,
											truncated: false,
										}
									: {
											exitCode: 128,
											stdout: "",
											stderr: "fatal: bad object",
											wallTimeMs: 1,
											truncated: false,
										},
							),
			}
			yield* auditWithAgents(payloadFor(next.id, prior.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, unreachable),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const units = yield* store.listUnits(next.id)
			assert.deepStrictEqual(
				Arr.map(units, (u) => u.unit.prior_status),
				["prior_covered_changed_source"],
			)
		}).pipe(Effect.provide(testLayer())),
	)
})

const keysFinding: Finding = {
	verdict: "confirmed",
	fingerprint: "keys/roll-missing-org-scope",
	title: "Any org member can roll another org's API key",
	description: "rollKey looks the key up by id alone.",
	root_cause: "rollKey omits the org_id predicate.",
	intended_behavior: "A key is only rolled within the caller's org.",
	trace: [
		{
			kind: "entrypoint",
			file: "src/routes/keys.ts",
			line: 12,
			scope: "POST /keys",
			description: "takes a key id",
		},
		{ kind: "sink", file: "src/routes/keys.ts", line: 40, scope: "rollKey", description: "no org check" },
	],
	evidence: [{ file: "src/routes/keys.ts", line: 40, description: "lookup by id only" }],
	conditions: [{ kind: "authentication_level", description: "any org member" }],
	execution: {
		attacker_perspective: "member of org A",
		payloads: ["POST /keys/<org B key>/roll"],
		instructions: ["call the route"],
		observed_result: "source trace reaches rollKey",
	},
	remediation: { strategy: "filter by org" },
	severity: {
		likelihood: { score: "medium", reason: "needs an id" },
		impact: { score: "high", reason: "cross-tenant write" },
		overall_severity: "high",
	},
	confidence: { score: "medium", reason: "source trace complete" },
}

/** An open finding on the target, opened by an earlier settled run (a finished run takes no writes). */
const seedOpenFinding = (store: SecurityAuditOrgStore, targetId: SecurityAuditTargetId) =>
	Effect.gen(function* () {
		const seed = yield* store.startRun({ targetId, kind: "manual", sourceRef: SHA })
		yield* store.saveFindings(seed.id, [keysFinding], new Map())
		yield* store.finishRun(seed.id, { status: "complete" })
	})

describe("auditWithAgents, settling", () => {
	it.effect("never marks a finding fixed when the diff against the prior run could not be read", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			yield* seedOpenFinding(store, target.id)
			const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
			yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const next = yield* store.startRun({
				targetId: target.id,
				kind: "revalidation",
				sourceRef: "main",
			})
			const unreadable: RepoSandboxServiceApi = {
				...sandbox([]),
				exec: (org, target, options) =>
					options.command === "bash"
						? sandbox([]).exec(org, target, options)
						: Effect.succeed(
								options.args[0] === "rev-parse"
									? {
											exitCode: 0,
											stdout: `${SHA}\n`,
											stderr: "",
											wallTimeMs: 1,
											truncated: false,
										}
									: {
											exitCode: 0,
											stdout: "src/a.ts\n",
											stderr: "",
											wallTimeMs: 1,
											truncated: true,
										},
							),
			}
			yield* auditWithAgents(payloadFor(next.id, prior.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, unreadable),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const findings = yield* store.listFindings(target.id)
			assert.deepStrictEqual(
				Arr.map(findings, (f) => f.status),
				["open"],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("leaves a finding open when the run that missed it was only a quick pass", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			yield* seedOpenFinding(store, target.id)
			const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
			yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const next = yield* store.startRun({
				targetId: target.id,
				kind: "revalidation",
				sourceRef: "main",
			})
			yield* auditWithAgents({ ...payloadFor(next.id, prior.id), profile: "quick" }, () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const findings = yield* store.listFindings(target.id)
			assert.deepStrictEqual(
				Arr.map(findings, (f) => f.status),
				["open"],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("does nothing for a run its starter already marked failed", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			yield* store.finishRun(run.id, { status: "failed", error: "workflow create failed" })
			const calls: Array<string> = []
			const commands: Array<string> = []
			yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents(calls))).pipe(
				Effect.provideService(RepoSandboxService, sandbox(commands)),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[calls, commands, Option.map(row, (r) => r.status)],
				[[], [], Option.some("failed")],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect(
		"keeps a run cancelled mid-flight cancelled, admits no agent after it, and marks nothing fixed",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				yield* seedOpenFinding(store, target.id)
				const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
				yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const next = yield* store.startRun({
					targetId: target.id,
					kind: "revalidation",
					sourceRef: "main",
				})
				const calls: Array<string> = []
				const scripted = scriptedAgents(calls)
				// An admin cancels while the first agent is in flight; the run still settles after.
				const cancelling: AuditAgentsApi = {
					run: (invocation) =>
						store
							.cancelRun(next.id, Schema.decodeSync(UserId)("user_admin"))
							.pipe(Effect.orDie, Effect.andThen(scripted.run(invocation))),
				}
				const result = yield* auditWithAgents(payloadFor(next.id, prior.id), () =>
					Effect.succeed(cancelling),
				).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const row = yield* store.getRun(next.id)
				const findings = yield* store.listFindings(target.id)
				assert.deepStrictEqual(
					[
						result.status,
						Arr.every(calls, (id) => Str.startsWith("recon-")(id)),
						Option.map(row, (r) => [r.status, r.incompleteReason]),
						Arr.map(findings, (f) => f.status),
					],
					// Only the reconnaissance already admitted alongside the first agent ran; nothing after.
					["incomplete", true, Option.some(["incomplete", "cancelled"]), ["open"]],
				)
			}).pipe(Effect.provide(testLayer())),
	)

	it.effect(
		"marks an open finding fixed when a complete run no longer reports it and its files changed",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				yield* seedOpenFinding(store, target.id)
				const prior = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: SHA })
				yield* auditWithAgents(payloadFor(prior.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const next = yield* store.startRun({
					targetId: target.id,
					kind: "revalidation",
					sourceRef: "main",
				})
				yield* auditWithAgents(payloadFor(next.id, prior.id), () =>
					Effect.succeed(scriptedAgents([])),
				).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(new Map())),
				)
				const findings = yield* store.listFindings(target.id)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.status]),
					[["keys/roll-missing-org-scope", "fixed"]],
				)
			}).pipe(Effect.provide(testLayer())),
	)
})

interface StepRetries {
	readonly retries?: { readonly limit: number }
}

interface StepAttempt {
	readonly step: { readonly name: string; readonly count: number }
	readonly attempt: number
	readonly config: StepRetries
}

interface NativeStep {
	readonly do: <T>(
		name: string,
		config: StepRetries,
		callback: (context: StepAttempt) => Promise<T>,
	) => Promise<T>
}

/**
 * alchemy exports only the whole bridge; its step wrapper holds the failure encoder under test. A
 * computed specifier keeps the typecheck out of alchemy's sources.
 */
const BRIDGE = new URL(
	"../../../../node_modules/@alchemy.run/cloudflare/src/Workflows/WorkflowBridge.ts",
	import.meta.url,
).href
const loadBridge = Effect.promise(
	(): Promise<{
		readonly wrapWorkflowStep: (
			step: NativeStep,
			identity: { readonly workflow: string; readonly instanceId: string },
		) => Cloudflare.WorkflowStep["Service"]
	}> => import(BRIDGE),
)

/**
 * Cloudflare's native step under alchemy's real wrapper: retried per its config while the callback
 * rejects with an encoded application failure, and terminal on anything else.
 */
const nativeStep = (attempts: Array<string>) =>
	Effect.map(loadBridge, ({ wrapWorkflowStep }) => {
		const attempt = <T>(
			name: string,
			config: StepRetries,
			callback: (context: StepAttempt) => Promise<T>,
			n: number,
		): Promise<T> => {
			attempts.push(name)
			return callback({ step: { name, count: 1 }, attempt: n, config }).catch((error: unknown) =>
				error instanceof Error &&
				Str.startsWith("[alchemy-workflow-failure:v1]")(error.message) &&
				n <= (config.retries?.limit ?? 0)
					? attempt(name, config, callback, n + 1)
					: Promise.reject(error),
			)
		}
		return wrapWorkflowStep(
			{ do: (name, config, callback) => attempt(name, config, callback, 1) },
			{ workflow: "security-audit", instanceId: "run" },
		)
	})

const timeout = new SandboxTimeoutError({
	implementation: REPO_SANDBOX_IMPLEMENTATION,
	maxWallTime: Duration.seconds(30),
})
const retries = { retries: { limit: 2, delay: "1 second", backoff: "constant" } } as const

describe("sandbox failures across a step", () => {
	it.effect("a raw sandbox timeout cannot be encoded, so the step is terminal", () =>
		Effect.gen(function* () {
			const attempts: Array<string> = []
			const exit = yield* Effect.exit(
				durableStep("s", Effect.fail(timeout), retries).pipe(
					Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts)),
				),
			)
			assert.deepStrictEqual(
				[attempts.length, Exit.isFailure(exit) && Cause.hasDies(exit.cause)],
				[1, true],
			)
		}),
	)

	it.effect("a mapped sandbox timeout is retried and reaches the run as a typed failure", () =>
		Effect.gen(function* () {
			const attempts: Array<string> = []
			const exit = yield* Effect.exit(
				durableStep(
					"s",
					Effect.fail(timeout).pipe(Effect.mapError(toSandboxStepError("s"))),
					retries,
				).pipe(Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts))),
			)
			const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
			assert.deepStrictEqual(
				[attempts.length, Option.map(failure, (e) => [e._tag, e.message])],
				[
					3,
					Option.some(["@maple/ai/security-audit/SandboxStepError", "s: timed out after 30000 ms"]),
				],
			)
		}),
	)

	it.effect("retries a run whose commit lookup times out, then marks it failed", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const attempts: Array<string> = []
			const slow: RepoSandboxServiceApi = { ...sandbox([]), prepare: () => Effect.fail(timeout) }
			const exit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, slow),
					Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts)),
				),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[
					attempts,
					Exit.isFailure(exit) && !Cause.hasDies(exit.cause),
					Option.map(row, (r) => r.status),
				],
				[
					["resolve-commit", "resolve-commit", "resolve-commit", "resolve-commit"],
					true,
					Option.some("failed"),
				],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("retries a refusal's writes through a transient store error and keeps its reason", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const attempts: Array<string> = []
			const exit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
					Effect.provideService(RepoSandboxService, sandbox([], "5000 250000 524288000 0\n")),
					Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts)),
					Effect.provideServiceEffect(SecurityAuditStore, flakyStore("finishRun")),
				),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[
					exit._tag,
					Arr.filter(attempts, (name) => name === "refuse").length,
					Option.map(row, (r) => [r.status, maybe(r.error, Str.startsWith("repository_refused:"))]),
				],
				["Failure", 2, Option.some(["failed", true])],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("retries the execution-profile write instead of failing a run whose repository is fine", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const attempts: Array<string> = []
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideServiceEffect(Cloudflare.WorkflowStep, nativeStep(attempts)),
				Effect.provideServiceEffect(SecurityAuditStore, flakyStore("setExecutionProfile")),
			)
			const row = yield* store.getRun(run.id)
			assert.deepStrictEqual(
				[
					result.status,
					Arr.filter(attempts, (name) => name === "save-execution-profile").length,
					Option.map(row, (r) => [r.status, r.executionProfile?.mode]),
				],
				["complete", 2, Option.some(["complete", "source_only"])],
			)
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("records accrued spend on the org reservation ledger when an agent fails", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>()
			const baseAgents = scriptedAgents([], 0.2)
			yield* auditWithAgents(payloadFor(run.id), (_source, _execution, onFailureSpend) =>
				Effect.succeed({
					run: (invocation) =>
						invocation.role === "hunter"
							? Effect.andThen(
									onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
									Effect.fail(
										new AuditAgentError({
											message: "timed out mid-hunt",
											role: invocation.role,
											agentId: invocation.agentId,
										}),
									),
								)
							: baseAgents.run(invocation),
				}),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
			)
			const spent = yield* store.orgSpendUsd(0)
			// Even though the hunter failed, its $1.25 accrued spend was recorded (plus recon + synthesis).
			assert.isAtLeast(spent, 1.25)
			const row = yield* store.getRun(run.id)
			assert.isTrue(Option.isSome(row))
			if (Option.isSome(row)) {
				// Settled run total includes both successful answers and the failed attempt's $1.25.
				assert.isAtLeast(row.value.costUsd ?? 0, 1.25)
			}
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect(
		"retains failed-attempt spend in orgSpendUsd and settled run totals across a replay when a retry succeeds",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				let evictedBeforeCharge = false
				// Step wrapper that retries a failing agent step once (like Cloudflare Workflows) and
				// simulates an eviction before the hunter's `agent-cost:*` and `settle` steps complete so
				// they run on a replay with empty in-memory state.
				const replayStep = (evictOnFirstPass: boolean): Cloudflare.WorkflowStep["Service"] => ({
					do: <T, E>(
						options: Cloudflare.WorkflowTaskOptions<T, any, any, E>,
					): Effect.Effect<T, E> =>
						Effect.suspend(() => {
							// SAFETY: a name is only ever recorded with the value its own step produced, as in Cloudflare.
							if (recorded.has(options.name))
								return Effect.succeed(recorded.get(options.name) as T)
							if (evictOnFirstPass && Str.startsWith("agent-cost:hunter")(options.name)) {
								evictedBeforeCharge = true
								return Effect.die("evicted before charge")
							}
							if (evictOnFirstPass && options.name === "settle") {
								return Effect.interrupt
							}
							// SAFETY: alchemy's own step wrapper makes the same narrowing before it runs the Effect.
							const effect = options.effect as Effect.Effect<T, E>
							const runOnce = effect.pipe(
								Effect.tap((value) => Effect.sync(() => recorded.set(options.name, value))),
							)
							return Str.startsWith("agent:")(options.name)
								? runOnce.pipe(Effect.catch(() => runOnce))
								: runOnce
						}),
					sleep: () => Effect.void,
					sleepUntil: () => Effect.void,
					waitForEvent: () => Effect.die("unused"),
				})
				const makeAgents = (
					_source: unknown,
					_execution: unknown,
					onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
				): Effect.Effect<AuditAgentsApi> =>
					Effect.succeed({
						run: (invocation: AgentInvocation) =>
							Effect.suspend(() => {
								if (invocation.role === "hunter" && !hunterFailedOnce) {
									hunterFailedOnce = true
									return Effect.andThen(
										onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
										Effect.fail(
											new AuditAgentError({
												message: "transient failure",
												role: invocation.role,
												agentId: invocation.agentId,
											}),
										),
									)
								}
								return baseAgents.run(invocation)
							}),
					})
				// Pass 1: hunter fails once ($1.25), retries and succeeds ($0.20), then workflow is evicted
				// before `agent-cost:hunter*` runs.
				const firstExit = yield* Effect.exit(
					auditWithAgents(payloadFor(run.id), makeAgents).pipe(
						Effect.provideService(RepoSandboxService, sandbox([])),
						Effect.provideService(Cloudflare.WorkflowStep, replayStep(true)),
					),
				)
				assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterruptsOnly(firstExit.cause))
				assert.isTrue(evictedBeforeCharge)
				// Pass 2: fresh workflow replay with cached agent answers runs `agent-cost` and `settle`.
				const result = yield* auditWithAgents(payloadFor(run.id), makeAgents).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayStep(false)),
				)
				const row = yield* store.getRun(run.id)
				const spent = yield* store.orgSpendUsd(0)
				const expectedModelUsd = result.invocations * 0.2 + 1.25
				assert.isTrue(Option.isSome(row))
				if (Option.isSome(row)) {
					assert.closeTo(row.value.costUsd ?? 0, expectedModelUsd, 1e-6)
				}
				assert.isAtLeast(spent, aiCreditsUsd(expectedModelUsd) - 1e-6)
			}).pipe(Effect.provide(testLayer())),
	)

	it.live(
		"retries failed-attempt cost persistence with the same attempt key and recovers in charge if exhausted",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				const seenAttemptKeys: Array<string> = []
				let remainingFailures = 4 // Exhausts initial call + 3 retries in onFailureSpend, then succeeds on charge flush.
				const failingStoreLayer = Effect.map(
					SecurityAuditStore,
					(real): SecurityAuditStore["Service"] => ({
						...real,
						forOrg: (orgId) => {
							const org = real.forOrg(orgId)
							return {
								...org,
								recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
									Effect.suspend(() => {
										seenAttemptKeys.push(attemptKey)
										if (remainingFailures > 0) {
											remainingFailures -= 1
											return Effect.fail(
												new AuditStoreError({ message: "db temporarily down" }),
											)
										}
										return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
									}),
							}
						},
					}),
				)
				const retryAgentStep: Cloudflare.WorkflowStep["Service"] = {
					do: <T, E>(
						options: Cloudflare.WorkflowTaskOptions<T, any, any, E>,
					): Effect.Effect<T, E> =>
						Effect.suspend(() => {
							// SAFETY: a name is only ever recorded with the value its own step produced, as in Cloudflare.
							if (recorded.has(options.name))
								return Effect.succeed(recorded.get(options.name) as T)
							// SAFETY: alchemy's own step wrapper makes the same narrowing before it runs the Effect.
							const effect = options.effect as Effect.Effect<T, E>
							const runOnce = effect.pipe(
								Effect.tap((value) => Effect.sync(() => recorded.set(options.name, value))),
							)
							return Str.startsWith("agent:")(options.name)
								? runOnce.pipe(Effect.catch(() => runOnce))
								: runOnce
						}),
					sleep: () => Effect.void,
					sleepUntil: () => Effect.void,
					waitForEvent: () => Effect.die("unused"),
				}
				const result = yield* auditWithAgents(payloadFor(run.id), (_s, _e, onFailureSpend) =>
					Effect.succeed({
						run: (invocation: AgentInvocation) =>
							Effect.suspend(() => {
								if (invocation.role === "hunter" && !hunterFailedOnce) {
									hunterFailedOnce = true
									return Effect.andThen(
										onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
										Effect.fail(
											new AuditAgentError({
												message: "transient failure",
												role: invocation.role,
												agentId: invocation.agentId,
											}),
										),
									)
								}
								return baseAgents.run(invocation)
							}),
					}),
				).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, retryAgentStep),
					Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
				)
				// 4 failed attempts in onFailureSpend + 1 recovery flush in agent-failed-cost, all using the exact same attemptKey.
				assert.strictEqual(seenAttemptKeys.length, 5)
				assert.strictEqual(new Set(seenAttemptKeys).size, 1)
				const row = yield* store.getRun(run.id)
				const spent = yield* store.orgSpendUsd(0)
				const expectedModelUsd = result.invocations * 0.2 + 1.25
				assert.isTrue(Option.isSome(row))
				if (Option.isSome(row)) {
					assert.closeTo(row.value.costUsd ?? 0, expectedModelUsd, 1e-6)
				}
				assert.isAtLeast(spent, aiCreditsUsd(expectedModelUsd) - 1e-6)
			}).pipe(Effect.provide(testLayer())),
	)

	it.live("persists unpersisted failed-attempt spend across workflow eviction and replay", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>()
			const baseAgents = scriptedAgents([], 0.2)
			let hunterFailedOnce = false
			const seenAttemptKeys: Array<string> = []
			let remainingFailures = 4 // Exhausts all 4 writes inside onFailureSpend; recovers only on replay.
			const failingStoreLayer = Effect.map(
				SecurityAuditStore,
				(real): SecurityAuditStore["Service"] => ({
					...real,
					forOrg: (orgId) => {
						const org = real.forOrg(orgId)
						return {
							...org,
							recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
								Effect.suspend(() => {
									seenAttemptKeys.push(attemptKey)
									if (remainingFailures > 0) {
										remainingFailures -= 1
										return Effect.fail(
											new AuditStoreError({ message: "db temporarily down" }),
										)
									}
									return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
								}),
						}
					},
				}),
			)
			let evicted = false
			const stepFor = (evictOnRecovery: boolean): Cloudflare.WorkflowStep["Service"] => {
				const base = replayingStep(recorded)
				return {
					...base,
					do: (options) => {
						if (evictOnRecovery && Str.startsWith("agent-failed-cost:hunter")(options.name)) {
							evicted = true
							return Effect.interrupt
						}
						return base.do(options)
					},
				}
			}
			const makeAgents = (
				_source: unknown,
				_execution: unknown,
				onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
			): Effect.Effect<AuditAgentsApi> =>
				Effect.succeed({
					run: (invocation: AgentInvocation) =>
						Effect.suspend(() => {
							if (invocation.role === "hunter" && !hunterFailedOnce) {
								hunterFailedOnce = true
								return Effect.andThen(
									onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
									Effect.fail(
										new AuditAgentError({
											message: "transient failure",
											role: invocation.role,
											agentId: invocation.agentId,
										}),
									),
								)
							}
							return baseAgents.run(invocation)
						}),
				})
			// Pass 1: all 4 inserts in onFailureSpend fail, agent step durably persists the pending
			// attempt key + $1.25, and the isolate is evicted before `agent-failed-cost` completes.
			const firstExit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), makeAgents).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, stepFor(true)),
					Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
				),
			)
			assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterruptsOnly(firstExit.cause))
			assert.isTrue(evicted)
			// Pass 2: fresh workflow replay with empty in-memory state replays the exact same key.
			const result = yield* auditWithAgents(payloadFor(run.id), makeAgents).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, stepFor(false)),
				Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
			)
			assert.strictEqual(seenAttemptKeys.length, 5)
			assert.strictEqual(new Set(seenAttemptKeys).size, 1)
			const row = yield* store.getRun(run.id)
			const spent = yield* store.orgSpendUsd(0)
			const expectedModelUsd = result.invocations * 0.2 + 1.25
			assert.isTrue(Option.isSome(row))
			if (Option.isSome(row)) {
				assert.strictEqual(row.value.status, "complete")
				assert.closeTo(row.value.costUsd ?? 0, expectedModelUsd, 1e-6)
			}
			assert.isAtLeast(spent, aiCreditsUsd(expectedModelUsd) - 1e-6)
		}).pipe(Effect.provide(testLayer())),
	)

	it.live(
		"does not block successful-agent billing or mark a valid run failed when failed-attempt writes keep failing",
		() => {
			const charges: Array<{ readonly key: string | undefined; readonly body: typeof Charge.Type }> = []
			const recording = HttpClient.make((request) =>
				Effect.sync(() => {
					const text =
						request.body._tag === "Uint8Array"
							? new TextDecoder().decode(request.body.body)
							: "{}"
					charges.push({ key: request.headers["idempotency-key"], body: decodeCharge(text) })
					return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
				}),
			)
			return Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				let hunterAgentId = ""
				// Fails during onFailureSpend (4x), agent-failed-cost (1x), and settle best-effort (1x),
				// then succeeds during post-settle `reconcile-failed-costs` after the run is already complete.
				let remainingFailures = 6
				const failingStoreLayer = Effect.map(
					SecurityAuditStore,
					(real): SecurityAuditStore["Service"] => ({
						...real,
						forOrg: (orgId) => {
							const org = real.forOrg(orgId)
							return {
								...org,
								recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
									Effect.suspend(() => {
										if (remainingFailures > 0) {
											remainingFailures -= 1
											return Effect.fail(
												new AuditStoreError({ message: "failed-attempt write down" }),
											)
										}
										return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
									}),
							}
						},
					}),
				)
				const result = yield* auditWithAgents(payloadFor(run.id), (_s, _e, onFailureSpend) =>
					Effect.succeed({
						run: (invocation: AgentInvocation) =>
							Effect.suspend(() => {
								if (invocation.role === "hunter" && !hunterFailedOnce) {
									hunterFailedOnce = true
									hunterAgentId = invocation.agentId
									return Effect.andThen(
										onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
										Effect.fail(
											new AuditAgentError({
												message: "transient failure",
												role: invocation.role,
												agentId: invocation.agentId,
											}),
										),
									)
								}
								return baseAgents.run(invocation)
							}),
					}),
				).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
					Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
				)
				assert.strictEqual(result.status, "complete")
				assert.isTrue(hunterAgentId.length > 0)
				// Successful retry's $0.20 billing charge was submitted under the agent's own billing key
				// even though failed-attempt persistence was failing at the time.
				const hunterSuccessModelCharge = Arr.findFirst(
					charges,
					(c) => c.key === `${run.id}:${hunterAgentId}:security_audit:model`,
				)
				assert.isTrue(Option.isSome(hunterSuccessModelCharge))
				if (Option.isSome(hunterSuccessModelCharge)) {
					assert.closeTo(hunterSuccessModelCharge.value.body.value, aiCreditsUsd(0.2), 1e-6)
				}
				const row = yield* store.getRun(run.id)
				assert.isTrue(Option.isSome(row))
				const expectedModelUsd = result.invocations * 0.2 + 1.25
				if (Option.isSome(row)) {
					// Valid audit result settled as complete (never failed), and post-settle reconciliation
					// folded the recovered $1.25 into the finished run.
					assert.strictEqual(row.value.status, "complete")
					assert.closeTo(row.value.costUsd ?? 0, expectedModelUsd, 1e-6)
				}
				const spent = yield* store.orgSpendUsd(0)
				assert.isAtLeast(spent, aiCreditsUsd(expectedModelUsd) - 1e-6)
			}).pipe(
				Effect.provide([
					Layer.succeed(ExecutorService, unboundExecutor),
					SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
					AiCredits.unmetered,
					BillingCustomerResolver.standalone,
					Layer.succeed(HttpClient.HttpClient, recording),
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({
							AUTUMN_SECRET_KEY: "am_sk_test",
							SECURITY_AUDIT_SANDBOX_FEE_USD: "0.05",
						}),
					),
				]),
			)
		},
	)

	it.effect("replays a legacy void settle step across deploy without throwing", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>([["settle", undefined]])
			const result = yield* auditWithAgents(payloadFor(run.id), () =>
				Effect.succeed(scriptedAgents([])),
			).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
			)
			assert.strictEqual(result.status, "complete")
		}).pipe(Effect.provide(testLayer())),
	)

	it.effect("caps native retries to zero on named agent attempt steps", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>()
			const base = replayingStep(recorded)
			const agentStepRetryLimits: Array<number | undefined> = []
			const inspectingStep: Cloudflare.WorkflowStep["Service"] = {
				...base,
				do: (options) => {
					if (
						Str.startsWith("agent:")(options.name) ||
						Str.startsWith("agent-retry:")(options.name)
					) {
						agentStepRetryLimits.push(options.retries?.limit)
					}
					return base.do(options)
				},
			}
			yield* auditWithAgents(payloadFor(run.id), () => Effect.succeed(scriptedAgents([]))).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, inspectingStep),
			)
			assert.isAbove(agentStepRetryLimits.length, 0)
			assert.isTrue(Arr.every(agentStepRetryLimits, (limit) => limit === 0))
		}).pipe(Effect.provide(testLayer())),
	)

	it.live("preserves buffered failed-attempt spend when an agent step is interrupted by timeout", () =>
		Effect.gen(function* () {
			const { store, target } = yield* setup
			const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
			const recorded = new Map<string, unknown>()
			const baseAgents = scriptedAgents([], 0.2)
			let remainingFailures = 4 // Exhausts all 4 writes inside onFailureSpend so spend stays buffered.
			const seenAttemptKeys: Array<string> = []
			const failingStoreLayer = Effect.map(
				SecurityAuditStore,
				(real): SecurityAuditStore["Service"] => ({
					...real,
					forOrg: (orgId) => {
						const org = real.forOrg(orgId)
						return {
							...org,
							recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
								Effect.suspend(() => {
									seenAttemptKeys.push(attemptKey)
									if (remainingFailures > 0) {
										remainingFailures -= 1
										return Effect.fail(new AuditStoreError({ message: "db down" }))
									}
									return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
								}),
						}
					},
				}),
			)
			let timedOutHunterOnce = false
			let evictedBeforeCostRecovery = false
			const makeStep = (evictOnCostRecovery: boolean): Cloudflare.WorkflowStep["Service"] => {
				const base = replayingStep(recorded)
				return {
					...base,
					do: (options) => {
						if (evictOnCostRecovery && Str.startsWith("agent-failed-cost:hunter")(options.name)) {
							evictedBeforeCostRecovery = true
							return Effect.interrupt
						}
						if (Str.startsWith("agent:hunter")(options.name)) {
							if (!timedOutHunterOnce) {
								timedOutHunterOnce = true
								// Interrupt the callback (mirroring step timeout interrupting agents.ts onExit)
								// and reject the step with an outer timeout defect before it records an outcome.
								return (options.effect as Effect.Effect<unknown, unknown>).pipe(
									Effect.exit,
									Effect.andThen(Effect.die(new Error("Workflow step timed out"))),
								)
							}
							return Effect.die(new Error("Workflow step timed out"))
						}
						return base.do(options)
					},
				}
			}
			const makeAgents = (
				_s: unknown,
				_e: unknown,
				onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
			): Effect.Effect<AuditAgentsApi> =>
				Effect.succeed({
					run: (invocation: AgentInvocation) =>
						invocation.role === "hunter" &&
						timedOutHunterOnce &&
						!recorded.has(`agent-failed-pending:${invocation.agentId}:0`)
							? // Interrupt inside the attempt triggers onExit without entering inner catch/catchDefect.
								Effect.interrupt.pipe(
									Effect.onExit(
										() => onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
									),
								)
							: baseAgents.run(invocation),
				})
			// Pass 1: hunter attempt is interrupted by step timeout after accruing $1.25 (onFailureSpend
			// exhausts retries and buffers it); outer catchDefect drains & checkpoints it in
			// `agent-failed-pending` before eviction interrupts `agent-failed-cost`.
			const firstExit = yield* Effect.exit(
				auditWithAgents(payloadFor(run.id), makeAgents).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, makeStep(true)),
					Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
				),
			)
			assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterruptsOnly(firstExit.cause))
			assert.isTrue(evictedBeforeCostRecovery)
			// Pass 2: replay recovers the checkpointed $1.25 and completes the run via retry.
			const result = yield* auditWithAgents(payloadFor(run.id), makeAgents).pipe(
				Effect.provideService(RepoSandboxService, sandbox([])),
				Effect.provideService(Cloudflare.WorkflowStep, makeStep(false)),
				Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
			)
			assert.strictEqual(result.status, "complete")
			assert.strictEqual(seenAttemptKeys.length, 5)
			assert.strictEqual(new Set(seenAttemptKeys).size, 1)
			const row = yield* store.getRun(run.id)
			assert.isTrue(Option.isSome(row))
			if (Option.isSome(row)) {
				assert.closeTo(row.value.costUsd ?? 0, result.invocations * 0.2 + 1.25, 1e-6)
			}
		}).pipe(Effect.provide(testLayer())),
	)

	it.live(
		"flushes unresolved failed-attempt spend on terminal error finalization when runAudit fails",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				const seenAttemptKeys: Array<string> = []
				// Fails during onFailureSpend (4x) and agent-failed-cost (1x), then succeeds during terminal tapCause.
				let remainingFailedCostFailures = 5
				const failingStoreLayer = Effect.map(
					SecurityAuditStore,
					(real): SecurityAuditStore["Service"] => ({
						...real,
						forOrg: (orgId) => {
							const org = real.forOrg(orgId)
							return {
								...org,
								recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
									Effect.suspend(() => {
										seenAttemptKeys.push(attemptKey)
										if (remainingFailedCostFailures > 0) {
											remainingFailedCostFailures -= 1
											return Effect.fail(new AuditStoreError({ message: "db down" }))
										}
										return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
									}),
								saveReports: () =>
									Effect.fail(new AuditStoreError({ message: "saveReports blew up" })),
							}
						},
					}),
				)
				const exit = yield* Effect.exit(
					auditWithAgents(payloadFor(run.id), (_s, _e, onFailureSpend) =>
						Effect.succeed({
							run: (invocation: AgentInvocation) =>
								Effect.suspend(() => {
									if (invocation.role === "hunter" && !hunterFailedOnce) {
										hunterFailedOnce = true
										return Effect.andThen(
											onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
											Effect.fail(
												new AuditAgentError({
													message: "transient failure",
													role: invocation.role,
													agentId: invocation.agentId,
												}),
											),
										)
									}
									return baseAgents.run(invocation)
								}),
						}),
					).pipe(
						Effect.provideService(RepoSandboxService, sandbox([])),
						Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
						Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
					),
				)
				// Original saveReports failure is preserved.
				assert.isTrue(Exit.isFailure(exit))
				if (Exit.isFailure(exit)) {
					assert.include(Cause.pretty(exit.cause), "saveReports blew up")
				}
				// 4x onFailureSpend + 1x agent-failed-cost + 1x terminal tapCause flush, all using the same key.
				assert.strictEqual(seenAttemptKeys.length, 6)
				assert.strictEqual(new Set(seenAttemptKeys).size, 1)
				const row = yield* store.getRun(run.id)
				assert.isTrue(Option.isSome(row))
				if (Option.isSome(row)) {
					assert.strictEqual(row.value.status, "failed")
					assert.isAtLeast(row.value.costUsd ?? 0, 1.25)
				}
				assert.strictEqual(yield* store.failedAttemptSpendUsd(run.id), 1.25)
			}).pipe(Effect.provide(testLayer())),
	)

	it.live(
		"reaches reconcile-failed-costs across post-settle eviction and keeps settled outcome intact on exhaustion",
		() =>
			Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				const seenAttemptKeys: Array<string> = []
				// Fails through Pass 1 (4x onFailureSpend + 1x agent-failed-cost + 1x settle) and Pass 2's
				// retried agent-failed-cost (1x), so post-settle `reconcile-failed-costs` is the call that succeeds.
				let remainingFailures = 7
				const failingStoreLayer = Effect.map(
					SecurityAuditStore,
					(real): SecurityAuditStore["Service"] => ({
						...real,
						forOrg: (orgId) => {
							const org = real.forOrg(orgId)
							return {
								...org,
								recordFailedAttemptCost: (runId, attemptKey, costUsd) =>
									Effect.suspend(() => {
										seenAttemptKeys.push(attemptKey)
										if (remainingFailures > 0) {
											remainingFailures -= 1
											return Effect.fail(new AuditStoreError({ message: "db down" }))
										}
										return org.recordFailedAttemptCost(runId, attemptKey, costUsd)
									}),
							}
						},
					}),
				)
				let evictedAfterSettle = false
				const makeStep = (evictOnReconcile: boolean): Cloudflare.WorkflowStep["Service"] => {
					const base = replayingStep(recorded)
					return {
						...base,
						do: (options) => {
							if (evictOnReconcile && options.name === "reconcile-failed-costs") {
								evictedAfterSettle = true
								return Effect.interrupt
							}
							return base.do(options)
						},
					}
				}
				const makeAgents = (
					_s: unknown,
					_e: unknown,
					onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
				): Effect.Effect<AuditAgentsApi> =>
					Effect.succeed({
						run: (invocation: AgentInvocation) =>
							Effect.suspend(() => {
								if (invocation.role === "hunter" && !hunterFailedOnce) {
									hunterFailedOnce = true
									return Effect.andThen(
										onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
										Effect.fail(
											new AuditAgentError({
												message: "transient failure",
												role: invocation.role,
												agentId: invocation.agentId,
											}),
										),
									)
								}
								return baseAgents.run(invocation)
							}),
					})
				// Pass 1: settle marks run complete (finishedAt !== null), then workflow hibernates/evicts
				// before `reconcile-failed-costs`.
				const firstExit = yield* Effect.exit(
					auditWithAgents(payloadFor(run.id), makeAgents).pipe(
						Effect.provideService(RepoSandboxService, sandbox([])),
						Effect.provideService(Cloudflare.WorkflowStep, makeStep(true)),
						Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
					),
				)
				assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterruptsOnly(firstExit.cause))
				assert.isTrue(evictedAfterSettle)
				// Pass 2: replay must NOT short-circuit before `reconcile-failed-costs` even though finishedAt !== null.
				const result = yield* auditWithAgents(payloadFor(run.id), makeAgents).pipe(
					Effect.provideService(RepoSandboxService, sandbox([])),
					Effect.provideService(Cloudflare.WorkflowStep, makeStep(false)),
					Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
				)
				assert.strictEqual(result.status, "complete")
				assert.strictEqual(seenAttemptKeys.length, 8)
				assert.strictEqual(new Set(seenAttemptKeys).size, 1)
				const row = yield* store.getRun(run.id)
				assert.isTrue(Option.isSome(row))
				if (Option.isSome(row)) {
					assert.strictEqual(row.value.status, "complete")
					assert.closeTo(row.value.costUsd ?? 0, result.invocations * 0.2 + 1.25, 1e-6)
				}
			}).pipe(Effect.provide(testLayer())),
	)

	it.live(
		"does not bill provider for unpersisted failed-attempt spend and keeps complete audit outcome when reconcile-failed-costs exhausts retries",
		() => {
			const charges: Array<{ readonly key: string | undefined; readonly body: typeof Charge.Type }> = []
			const recording = HttpClient.make((request) =>
				Effect.sync(() => {
					const text =
						request.body._tag === "Uint8Array"
							? new TextDecoder().decode(request.body.body)
							: "{}"
					charges.push({ key: request.headers["idempotency-key"], body: decodeCharge(text) })
					return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
				}),
			)
			return Effect.gen(function* () {
				const { store, target } = yield* setup
				const run = yield* store.startRun({ targetId: target.id, kind: "manual", sourceRef: "main" })
				const recorded = new Map<string, unknown>()
				const baseAgents = scriptedAgents([], 0.2)
				let hunterFailedOnce = false
				const failingStoreLayer = Effect.map(
					SecurityAuditStore,
					(real): SecurityAuditStore["Service"] => ({
						...real,
						forOrg: (orgId) => {
							const org = real.forOrg(orgId)
							return {
								...org,
								recordFailedAttemptCost: () =>
									Effect.fail(new AuditStoreError({ message: "db permanently down" })),
							}
						},
					}),
				)
				const exit = yield* Effect.exit(
					auditWithAgents(payloadFor(run.id), (_s, _e, onFailureSpend) =>
						Effect.succeed({
							run: (invocation: AgentInvocation) =>
								Effect.suspend(() => {
									if (invocation.role === "hunter" && !hunterFailedOnce) {
										hunterFailedOnce = true
										return Effect.andThen(
											onFailureSpend?.(invocation.agentId, 1.25) ?? Effect.void,
											Effect.fail(
												new AuditAgentError({
													message: "transient failure",
													role: invocation.role,
													agentId: invocation.agentId,
												}),
											),
										)
									}
									return baseAgents.run(invocation)
								}),
						}),
					).pipe(
						Effect.provideService(RepoSandboxService, sandbox([])),
						Effect.provideService(Cloudflare.WorkflowStep, replayingStep(recorded)),
						Effect.provideServiceEffect(SecurityAuditStore, failingStoreLayer),
					),
				)
				// Exhausting reconcile-failed-costs surfaces as a workflow failure rather than silently dropping spend.
				assert.isTrue(Exit.isFailure(exit))
				// No failed-attempt charge was accepted by Autumn before Postgres committed its ledger row.
				assert.strictEqual(
					Arr.filter(charges, (c) => c.key !== undefined && Str.includes(":fail:")(c.key)).length,
					0,
				)
				// The settled audit outcome in Postgres remains complete.
				const row = yield* store.getRun(run.id)
				assert.isTrue(Option.isSome(row))
				if (Option.isSome(row)) {
					assert.strictEqual(row.value.status, "complete")
				}
			}).pipe(
				Effect.provide([
					Layer.succeed(ExecutorService, unboundExecutor),
					SecurityAuditStore.layer.pipe(Layer.provide(createTestDb(trackedDbs).layer)),
					AiCredits.unmetered,
					BillingCustomerResolver.standalone,
					Layer.succeed(HttpClient.HttpClient, recording),
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({
							AUTUMN_SECRET_KEY: "am_sk_test",
							SECURITY_AUDIT_SANDBOX_FEE_USD: "0.05",
						}),
					),
				]),
			)
		},
	)
})

/** The real store, whose `method` fails once with a transient error before it works. */
const flakyStore = (method: "finishRun" | "setExecutionProfile") =>
	Effect.map(SecurityAuditStore, (real): SecurityAuditStore["Service"] => {
		const failures = { left: 1 }
		const transient = Effect.suspend(() =>
			failures.left > 0
				? Effect.sync(() => {
						failures.left -= 1
					}).pipe(Effect.andThen(Effect.fail(new AuditStoreError({ message: "connection reset" }))))
				: Effect.void,
		)
		return {
			...real,
			forOrg: (orgId) => {
				const org = real.forOrg(orgId)
				return method === "finishRun"
					? {
							...org,
							finishRun: (id, outcome) => Effect.andThen(transient, org.finishRun(id, outcome)),
						}
					: {
							...org,
							setExecutionProfile: (id, profile) =>
								Effect.andThen(transient, org.setExecutionProfile(id, profile)),
						}
			},
		}
	})
