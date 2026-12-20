import { afterEach, describe, expect, it, vi } from "@effect/vitest"
import { V2DeploymentRecordRequest } from "@maple/domain/http/v2"

import * as State from "alchemy/State"
import { Array as Arr, Context, Effect, Exit, Layer, Logger, Schema, Scope, String as Str } from "effect"

import type { MapleApiContract } from "../src/MapleApi"
import { recordDeploys, recordDeploysWith } from "../src/RecordDeploys"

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

afterEach(() => {
	vi.unstubAllEnvs()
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
					recordDeploysWith(h.api, {
						release: "abc123",
						region: (stage) => (stage === "prd" ? "us" : "eu"),
						services: { api: "api-worker" },
						releases: { api: "def456" },
					})(State.inMemoryState()),
					(store) => Effect.andThen(write(store, "api", "created"), write(store, "web", "updated")),
				)
				expect(h.posted).toHaveLength(1)
				const wire = JSON.stringify(h.posted[0])
				const body = yield* Schema.decodeEffect(Schema.fromJsonString(V2DeploymentRecordRequest))(
					wire,
				)
				expect(body).toMatchObject({
					stack: "shop",
					stage: "prd",
					outcome: "succeeded",
					release: "abc123",
					services: ["api-worker", "shop-web"],
					snapshot: {
						region: "us",
						resources: [
							{ fqn: "api", service: "api-worker", release: "def456" },
							{ fqn: "web", service: "shop-web" },
						],
					},
				})
				expect(wire).not.toContain("never-leaves")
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
			// A destroy that failed part way, and `alchemy state rm`: deletes without a deploy.
			yield* deploy(
				layer(),
				(store) =>
					Effect.andThen(
						write(store, "api", "deleting"),
						store.delete({ stack: "shop", stage: "prd", fqn: "web" }),
					),
				Exit.fail("delete failed"),
			)
			yield* deploy(layer(), (store) => store.delete({ stack: "shop", stage: "prd", fqn: "api" }))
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

	it.effect("says the deploy was not recorded when an over-cap graph names no service", () =>
		Effect.gen(function* () {
			const h = harness()
			const logs: Array<string> = []
			const capture = Logger.layer([
				Logger.make(({ message }) => {
					logs.push(
						Arr.isArray(message) ? Arr.join(Arr.map(message, String), " ") : String(message),
					)
				}),
			])
			// R2 buckets declare no service, so an over-cap graph leaves nothing the endpoint accepts.
			const bucket = (i: number) => ({
				kind: "resource",
				resourceType: "Cloudflare.R2.Bucket",
				fqn: `b${i}`,
				status: "created",
				attr: { bucketName: `${Str.repeat(1000)("b")}${i}` },
			})
			yield* deploy(recordDeploysWith(h.api)(State.inMemoryState()), (store) =>
				Effect.forEach(
					Arr.makeBy(1100, (i) => i),
					(i) =>
						store.set({ stack: "shop", stage: "prd", fqn: `b${i}`, value: bucket(i) as never }),
					{ discard: true },
				),
			).pipe(Effect.provide(capture))
			expect(h.posted).toEqual([])
			expect(
				Arr.some(
					logs,
					(l) => Str.includes("was not recorded")(l) && Str.includes("services option")(l),
				),
			).toBe(true)
		}),
	)

	it.effect("names MAPLE_API_KEY when recordDeploys has no key to record with", () =>
		Effect.gen(function* () {
			vi.stubEnv("MAPLE_API_KEY", "")
			const logs: Array<string> = []
			const capture = Logger.layer([
				Logger.make(({ message }) => {
					logs.push(
						Arr.isArray(message) ? Arr.join(Arr.map(message, String), " ") : String(message),
					)
				}),
			])
			yield* deploy(recordDeploys(State.inMemoryState()), (store) =>
				write(store, "api", "created"),
			).pipe(Effect.provide(capture))
			expect(Arr.some(logs, (l) => Str.includes("MAPLE_API_KEY is not set")(l))).toBe(true)
		}),
	)
})
