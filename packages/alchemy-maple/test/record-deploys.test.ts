import { describe, expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy"
import * as State from "alchemy/State"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import type { MapleApiContract } from "../src/MapleApi"
import { recordDeploysWith } from "../src/RecordDeploys"

const worker = (fqn: string, status: string) => ({
	kind: "resource" as const,
	resourceType: "Cloudflare.Worker",
	namespace: undefined,
	fqn,
	logicalId: fqn,
	instanceId: "i1",
	providerVersion: 1,
	status,
	downstream: [],
	bindings: [
		{
			sid: "b1",
			data: { bindings: [{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: `shop-${fqn}` }] },
		},
	],
	props: { secretProp: "never-leaves" },
	attr: { workerName: `shop-${fqn}`, privateKey: "never-leaves-either" },
})

const harness = (opts: { readonly failPost?: boolean } = {}) => {
	const posted: Array<unknown> = []
	const api: MapleApiContract = {
		get: (path) => Effect.die(`unexpected GET ${path}`),
		post: (_path, body) =>
			opts.failPost === true ? Effect.die("api down") : Effect.sync(() => void posted.push(body)),
		patch: (path) => Effect.die(`unexpected PATCH ${path}`),
		put: (path) => Effect.die(`unexpected PUT ${path}`),
		delete: (path) => Effect.die(`unexpected DELETE ${path}`),
		upload: (path) => Effect.die(`unexpected upload ${path}`),
	}
	return { posted, api: Effect.succeedSome(api) }
}

/** Builds the wrapped store in its own scope, runs `use` on it, then closes the scope with `exit`. */
const deploy = (
	layer: Layer.Layer<State.State>,
	use: (store: State.StateService) => Effect.Effect<void, unknown>,
	exit: Exit.Exit<unknown, unknown> = Exit.void,
) =>
	Effect.gen(function* () {
		const scope = yield* Scope.make()
		const context = yield* Layer.buildWithScope(layer, scope)
		const store = yield* Context.get(context, State.State)
		yield* use(store)
		yield* Scope.close(scope, exit)
	})

const write = (store: State.StateService, fqn: string, status: string, mode?: "local") =>
	store.set({
		stack: "shop",
		stage: "prd",
		fqn,
		value: (mode === undefined
			? worker(fqn, status)
			: { ...worker(fqn, status), providerMode: mode }) as never,
	})

describe("recordDeploys", () => {
	it.effect(
		"records a settled deploy as succeeded, with the declared services and no props or secrets",
		() =>
			Effect.gen(function* () {
				const h = harness()
				yield* deploy(
					recordDeploysWith(h.api, { release: "abc123" })(State.inMemoryState()),
					(store) => Effect.andThen(write(store, "api", "created"), write(store, "web", "updated")),
				)
				expect(h.posted).toHaveLength(1)
				const body = h.posted[0] as Record<string, unknown>
				expect(body).toMatchObject({
					stack: "shop",
					stage: "prd",
					outcome: "succeeded",
					release: "abc123",
					services: ["shop-api", "shop-web"],
				})
				expect(JSON.stringify(body)).not.toContain("never-leaves")
			}),
	)

	it.effect("records a deploy that stopped part way as failed", () =>
		Effect.gen(function* () {
			const h = harness()
			yield* deploy(recordDeploysWith(h.api)(State.inMemoryState()), (store) =>
				Effect.andThen(write(store, "api", "created"), write(store, "web", "updating")),
			)
			expect(h.posted[0]).toMatchObject({ outcome: "failed" })
		}),
	)

	it.effect("records a failed run as failed even when every resource settled", () =>
		Effect.gen(function* () {
			const h = harness()
			yield* deploy(
				recordDeploysWith(h.api)(State.inMemoryState()),
				(store) => write(store, "api", "created"),
				Exit.fail("provider error"),
			)
			expect(h.posted[0]).toMatchObject({ outcome: "failed" })
		}),
	)

	it.effect("records nothing for a run that only reads, a local dev run, a destroy or another stage", () =>
		Effect.gen(function* () {
			const h = harness()
			const layer = () => recordDeploysWith(h.api, { stages: ["prd"] })(State.inMemoryState())
			yield* deploy(layer(), (store) => Effect.asVoid(store.list({ stack: "shop", stage: "prd" })))
			yield* deploy(layer(), (store) => write(store, "api", "created", "local"))
			yield* deploy(layer(), (store) =>
				Effect.andThen(
					store.delete({ stack: "shop", stage: "prd", fqn: "api" }),
					store.deleteStack({ stack: "shop", stage: "prd" }),
				),
			)
			yield* deploy(layer(), (store) =>
				Effect.asVoid(
					store.set({
						stack: "shop",
						stage: "dev",
						fqn: "api",
						value: worker("api", "created") as never,
					}),
				),
			)
			expect(h.posted).toEqual([])
		}),
	)

	it.effect("records nothing during alchemy dev", () =>
		Effect.gen(function* () {
			const h = harness()
			const dev = Layer.succeed(AlchemyContext, { dotAlchemy: ".alchemy", dev: true, adopt: false })
			yield* deploy(recordDeploysWith(h.api)(State.inMemoryState()).pipe(Layer.provide(dev)), (store) =>
				write(store, "api", "created"),
			)
			expect(h.posted).toEqual([])
		}),
	)

	it.effect("never fails the deploy when Maple is unreachable or no key is set", () =>
		Effect.gen(function* () {
			const down = harness({ failPost: true })
			yield* deploy(recordDeploysWith(down.api)(State.inMemoryState()), (store) =>
				write(store, "api", "created"),
			)
			yield* deploy(recordDeploysWith(Effect.succeedNone)(State.inMemoryState()), (store) =>
				write(store, "api", "created"),
			)
		}),
	)
})
