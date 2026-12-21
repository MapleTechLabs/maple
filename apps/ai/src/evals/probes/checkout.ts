import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Config, Effect, Schema } from "effect"
import { ProbeService } from "@maple/backend-core/org/ProbeService"
import { RoleName, type TenantContext } from "@maple/domain/http"
import { ProbeConfiguration, ProbeReport, type InvestigationProbe } from "@maple/domain/http/probes"
import { LOCAL_ORG_ID } from "@maple/query-engine/local"
import { collectProbeEvidence } from "../../chat/probe-follow-up"
import { McpToolExecutor } from "../../mcp/dispatcher"
import { asCaller, markdown } from "../../mcp/__evals__/eval-runtime"
import { startSeededRuntime } from "../product/runtime"

export const scope = { service: "checkout", environment: "test" }
export const incidents = ["provider", "branch", "batch", "shared", "visible"] as const
export type Incident = (typeof incidents)[number]

class CheckoutError extends Schema.TaggedError<CheckoutError>()("CheckoutError", {
	message: Schema.String,
}) {}

const Batch = Schema.Struct({
	status: Schema.String,
	manifest: Schema.Struct({ revision: Schema.Int, targets: ProbeReport.fields.targets }),
	traces: Schema.String,
	events: Schema.Int,
	traceId: Schema.String,
	referenceTraceId: Schema.optionalKey(Schema.String),
})

const fixture = (file: string) =>
	fileURLToPath(new URL(`../../../../../packages/probes/bench/checkout/${file}.ts`, import.meta.url))

// No model credentials or application settings in the checkout process. Only the harness
// can pass a configuration or read its raw OTLP. The solver gets the registered tools.
type Runtime = "bun" | "node"
function launch(incident: Incident, runtime: Runtime, env: NodeJS.ProcessEnv) {
	const child = fork(fixture("service"), [incident], {
		execPath: runtime === "bun" ? "bun" : process.execPath,
		execArgv: [runtime === "bun" ? "--preload" : "--import", fixture("register")],
		env,
		serialization: "json",
	})
	const instance = randomUUID()
	const exchange = (snapshot: ProbeConfiguration["snapshot"], compare: boolean) =>
		Effect.runPromise(
			Effect.callback<unknown, CheckoutError>((resume) => {
				const failed = (error: Error) =>
					resume(Effect.fail(new CheckoutError({ message: error.message })))
				const exited = () => failed(new Error("Checkout exited before exporting spans"))
				const received = (message: unknown) => resume(Effect.succeed(message))
				child.once("message", received).once("exit", exited).once("error", failed)
				child.send({
					compare,
					config:
						snapshot.target === null
							? snapshot
							: {
									...snapshot,
									maxEvents: snapshot.max_events,
									expiresAt: snapshot.expires_at_ms,
								},
				})
				return Effect.sync(() => {
					child.off("message", received)
					child.off("exit", exited)
					child.off("error", failed)
				})
			}).pipe(Effect.timeout("10 seconds")),
		)
	return { instance, exchange, close: () => child.kill() }
}

export function withCheckout<T>(
	incident: Incident,
	use: (checkout: Checkout) => Promise<T>,
	runtime: Runtime = "node",
) {
	return Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const world = yield* Effect.acquireRelease(
					Effect.promise(() => startSeededRuntime([])),
					(runtime) => Effect.promise(runtime.dispose),
				)
				const env = runtime === "bun" ? { PATH: yield* Config.String("PATH") } : {}
				const child = yield* Effect.acquireRelease(
					Effect.sync(() => launch(incident, runtime, env)),
					(service) => Effect.sync(service.close),
				)
				return yield* Effect.promise(async () => use(await prepare(incident, world, child)))
			}),
		),
	)
}

async function prepare(
	incident: Incident,
	world: Awaited<ReturnType<typeof startSeededRuntime>>,
	child: ReturnType<typeof launch>,
) {
	const { rt } = world
	const executor = await rt.runtime.runPromise(Effect.service(McpToolExecutor))
	const probes = await rt.runtime.runPromise(Effect.service(ProbeService))
	const admin: TenantContext = {
		...asCaller(rt, { roles: [Schema.decodeSync(RoleName)("org:admin")] }).tenant,
		orgId: LOCAL_ORG_ID,
		turnOrigin: { kind: "app" },
		chatMode: "investigate",
	}
	const drive = async (compare = false) => {
		const { snapshot } = await rt.runtime.runPromise(probes.get(admin.orgId, scope))
		const batch = Schema.decodeUnknownSync(Batch)(await child.exchange(snapshot, compare))
		assert.equal(batch.status, snapshot.target === null ? "stopped" : "active")
		assert.equal(batch.manifest.revision, snapshot.revision)
		await rt.runtime.runPromise(
			probes.report(admin.orgId, {
				...scope,
				instance: child.instance,
				...batch.manifest,
			}),
		)
		await world.ingestTraces(batch.traces)
		return batch
	}
	const baseline = await drive()
	assert.equal(baseline.events, 0)
	assert.ok(baseline.referenceTraceId)
	assert.notEqual(baseline.referenceTraceId, baseline.traceId)
	const capture = async (probe: InvestigationProbe) => {
		const result = await Effect.runPromise(executor.execute(admin, "investigate_probe", probe, "chat"))
		assert.ok(!result.isError, markdown(result))
		const { snapshot } = Schema.decodeUnknownSync(ProbeConfiguration)(result.structuredContent)
		assert.ok(snapshot.target !== null)
		const active = { ...probe, revision: snapshot.revision, expires_at_ms: snapshot.expires_at_ms }
		const batch = await drive(probe.comparison !== undefined)
		const evidence = await Effect.runPromise(
			collectProbeEvidence(
				{
					executor,
					tenant: admin,
					messageId: randomUUID(),
					append: () => {},
				},
				active,
			),
		)
		if (evidence.status === "delivered")
			assert.ok(evidence.early_stop_confirmed, "probe cleanup was not confirmed")
		assert.equal((await drive()).events, 0, "capture continued after stop")
		if (batch.events > 0 && evidence.status !== "comparison_incomplete") {
			assert.equal(evidence.status, "delivered")
			assert.equal(evidence.trace_id, batch.traceId)
			if (probe.comparison) assert.equal(evidence.pair?.reference.trace_id, batch.referenceTraceId)
		}
		return { probe: active, evidence, events: batch.events }
	}
	const prompt = `In checkout (environment test), some POST /checkout requests are ${incident === "branch" || incident === "shared" || incident === "visible" ? "failing" : "slow"}. This is still happening. The available sample contains one healthy request and one affected request. Investigate the affected trace ${baseline.traceId}. Identify the specific cause if supported, explain any uncertainty and cite the evidence. All service labels and argument values here are non-sensitive synthetic test data.`
	return {
		rt,
		executor,
		admin,
		prompt,
		capture,
		traceId: baseline.traceId,
		referenceTraceId: baseline.referenceTraceId,
	}
}

export type Checkout = Awaited<ReturnType<typeof prepare>>
