import { describe, expect, it } from "vitest"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { DeploymentSnapshot, diffSnapshots, snapshotFromAlchemyState } from "./deployments"

const SECRETS = {
	privateKey: "-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0BAQEFAAS",
	password: "pscale_pw_7f3a9c1e2b4d6f8a0c2e4f6a8b0d2f4a",
	connectionUrl: "postgresql://user:pscale_pw_x@aws.connect.psdb.cloud/db",
	token: "cf_token_9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a",
	plainText: "https://internal.example.com/secret-ish-config-value",
	secretText: "sk_live_51Hx0000000000000000000000",
}

/** The shape `alchemy state read <stack>/<stage> --recursive` prints. */
const state = (overrides: { apiVersion?: string; withSandbox?: boolean; webStatus?: string } = {}) => ({
	"app/prd/api": {
		resourceType: "Cloudflare.Worker",
		fqn: "api",
		status: "updated",
		downstream: ["web"],
		props: { main: "./src/worker.ts", env: { SECRET: SECRETS.secretText } },
		attr: {
			workerName: "app-api",
			versionId: overrides.apiVersion ?? "v1",
			secretNames: ["STRIPE_KEY"],
			accountId: "acc_1",
		},
		bindings: [
			{
				sid: "x",
				data: {
					bindings: [
						{ type: "plain_text", name: "PUBLIC_URL", text: SECRETS.plainText },
						{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: "api" },
						{ type: "secret_text", name: "STRIPE_KEY", text: SECRETS.secretText },
						{ type: "hyperdrive", name: "DB", id: "hd_123" },
						{ type: "r2_bucket", name: "BLOBS", bucketName: "app-blobs" },
						{ type: "queue", name: "JOBS", queueName: "app-jobs" },
						...(overrides.withSandbox === true
							? [{ type: "service", name: "SANDBOX", service: "app-sandbox" }]
							: []),
						{ type: "durable_object_namespace", name: "Session", className: "Session" },
					],
				},
			},
		],
	},
	"app/prd/web": {
		resourceType: "Cloudflare.Worker",
		fqn: "web",
		status: overrides.webStatus ?? "created",
		attr: { workerName: "app-web" },
		bindings: [{ data: { bindings: [{ type: "service", name: "API", service: "app-api" }] } }],
	},
	"app/prd/blobs": {
		resourceType: "Cloudflare.R2.Bucket",
		fqn: "blobs",
		status: "created",
		attr: { bucketName: "app-blobs" },
	},
	"app/prd/jobs": {
		resourceType: "Cloudflare.Queues.Queue",
		fqn: "jobs",
		status: "created",
		attr: { queueName: "app-jobs", queueId: "q1" },
	},
	"app/prd/jobs-consumer": {
		resourceType: "Cloudflare.Queues.Consumer",
		fqn: "jobs-consumer",
		status: "created",
		attr: { queueId: "q1", scriptName: "app-api" },
	},
	"app/prd/keys": {
		resourceType: "Alchemy.KeyPair",
		fqn: "keys",
		status: "created",
		attr: { privateKey: SECRETS.privateKey, publicKey: "pub" },
	},
	"app/prd/role": {
		resourceType: "Planetscale.PostgresRole",
		fqn: "role",
		status: "created",
		attr: { password: SECRETS.password, connectionUrl: SECRETS.connectionUrl, databaseName: "app" },
	},
	"app/prd/token": {
		resourceType: "Cloudflare.ApiToken.AccountApiToken",
		fqn: "token",
		status: "created",
		attr: { value: SECRETS.token, tokenId: "t1", accountId: "other-account" },
	},
	"app/prd/output": { url: "https://app.example.com" },
})

describe("snapshotFromAlchemyState", () => {
	it("keeps no secret held in props, outputs or value bindings", () => {
		const out = JSON.stringify(snapshotFromAlchemyState(state()).snapshot)
		for (const secret of Rec.values(SECRETS)) expect(out).not.toContain(secret)
		expect(out).not.toContain("STRIPE_KEY")
		expect(out).not.toContain("other-account")
	})

	it("resolves Worker bindings and queue consumers to the resources the stack owns", () => {
		const { snapshot, skipped } = snapshotFromAlchemyState(state())
		expect(snapshot.resources).toContainEqual(
			expect.objectContaining({ fqn: "api", ids: expect.objectContaining({ accountId: "acc_1" }) }),
		)
		const edges = Arr.filter(snapshot.edges, (e) => e.kind !== "depends_on")
		expect(edges).toEqual(
			expect.arrayContaining([
				{ from: "api", to: "blobs", kind: "r2_bucket", via: "BLOBS" },
				{ from: "api", to: "jobs", kind: "queue", via: "JOBS" },
				{ from: "api", to: "external:hyperdrive/hd_123", kind: "hyperdrive", via: "DB" },
				{ from: "api", to: "api#Session", kind: "durable_object", via: "Session" },
				{ from: "web", to: "api", kind: "service", via: "API" },
				{ from: "jobs", to: "api", kind: "queue_consumer" },
			]),
		)
		expect(skipped).toBe(1)
		expect(Schema.decodeSync(DeploymentSnapshot)(snapshot)).toEqual(snapshot)
	})

	it("names a binding to a Worker outside the stack as external", () => {
		const { snapshot } = snapshotFromAlchemyState(state({ withSandbox: true }))
		expect(snapshot.edges).toContainEqual({
			from: "api",
			to: "external:worker/app-sandbox",
			kind: "service",
			via: "SANDBOX",
		})
	})

	it("reports moving a cross-Worker Durable Object binding to another class", () => {
		const withDo = (className: string) =>
			snapshotFromAlchemyState({
				"app/prd/web": {
					resourceType: "Cloudflare.Worker",
					fqn: "web",
					status: "updated",
					attr: { workerName: "app-web" },
					bindings: [
						{
							sid: "d",
							data: {
								bindings: [
									{
										type: "durable_object_namespace",
										name: "STORE",
										className,
										scriptName: "app-api",
									},
								],
							},
						},
					],
				},
			}).snapshot
		const diff = diffSnapshots(withDo("Cart"), withDo("Session"))
		expect(diff.edgesAdded).toEqual([
			{ from: "web", to: "external:worker/app-api#Session", kind: "durable_object", via: "STORE" },
		])
		expect(diff.edgesRemoved).toHaveLength(1)
	})

	it("yields an empty snapshot for input that is not state", () => {
		expect(snapshotFromAlchemyState("nope").snapshot.resources).toEqual([])
		expect(snapshotFromAlchemyState([1, 2]).snapshot.edges).toEqual([])
	})

	it("reads the declared service name, and lets an override win", () => {
		const declared = snapshotFromAlchemyState(state()).snapshot.resources
		const serviceOf = (resources: typeof declared, fqn: string) =>
			Option.getOrUndefined(Arr.findFirst(resources, (r) => r.fqn === fqn))?.service
		expect(serviceOf(declared, "api")).toBe("api")
		expect(serviceOf(declared, "web")).toBeUndefined()
		const overridden = snapshotFromAlchemyState(state(), new Map([["web", "maple-web-worker"]])).snapshot
		expect(serviceOf(overridden.resources, "web")).toBe("maple-web-worker")
	})

	it("refuses a snapshot carrying an identity key outside the allowlist", () => {
		const snapshot = snapshotFromAlchemyState(state()).snapshot
		const tampered = {
			...snapshot,
			resources: Arr.map(snapshot.resources, (r) =>
				r.fqn === "role" ? { ...r, ids: { ...r.ids, password: SECRETS.password } } : r,
			),
		}
		expect(() => Schema.decodeSync(DeploymentSnapshot)(tampered)).toThrow()
	})
})

describe("diffSnapshots", () => {
	it("reports a new Worker version, a new binding and nothing else", () => {
		const before = snapshotFromAlchemyState(state()).snapshot
		const after = snapshotFromAlchemyState(state({ apiVersion: "v2", withSandbox: true })).snapshot
		const diff = diffSnapshots(before, after)
		expect(diff.added).toEqual([])
		expect(diff.removed).toEqual([])
		expect(diff.changed).toEqual([{ fqn: "api", type: "Cloudflare.Worker", keys: ["versionId"] }])
		expect(diff.unsettled).toEqual([])
		expect(diff.edgesAdded).toEqual([
			{ from: "api", to: "external:worker/app-sandbox", kind: "service", via: "SANDBOX" },
		])
		expect(diff.edgesRemoved).toEqual([])
	})

	it("compares known fields across parser upgrades without inventing account or release changes", () => {
		const current = snapshotFromAlchemyState(state(), new Map(), {
			releases: new Map([["api", "blue"]]),
		}).snapshot
		const api = Arr.findFirst(current.resources, (r) => r.fqn === "api").pipe(Option.getOrThrow)
		const next = { ...current, resources: [api] }
		const legacy = {
			...next,
			parser: 1,
			resources: [
				{
					fqn: api.fqn,
					type: api.type,
					status: api.status,
					service: "api",
					ids: { workerName: "app-api", versionId: "v1" },
				},
			],
		}
		expect(diffSnapshots(legacy, next).changed).toEqual([])
		expect(diffSnapshots(next, legacy).changed).toEqual([])
		const moved = {
			...next,
			resources: [
				{ ...api, release: "green", ids: { ...api.ids, accountId: "acc_2", versionId: "v2" } },
			],
		}
		expect(diffSnapshots(legacy, moved).changed).toEqual([
			{ fqn: "api", type: api.type, keys: ["versionId"] },
		])
		expect(diffSnapshots(next, moved).changed).toEqual([
			{ fqn: "api", type: api.type, keys: ["accountId", "versionId", "release"] },
		])
	})

	it("reports a resource whose declared service name changed", () => {
		const api = {
			fqn: "api",
			type: "Cloudflare.Worker",
			status: "updated",
			ids: { workerName: "app-api" },
		}
		const diff = diffSnapshots(
			{ v: 1, source: "alchemy", parser: 1, resources: [{ ...api, service: "api" }], edges: [] },
			{ v: 1, source: "alchemy", parser: 1, resources: [{ ...api, service: "api-v2" }], edges: [] },
		)
		expect(diff.changed).toEqual([{ fqn: "api", type: "Cloudflare.Worker", keys: ["service"] }])
	})

	it("keeps an unknown binding type's wiring but not its name", () => {
		const { snapshot } = snapshotFromAlchemyState({
			"app/prd/api": {
				resourceType: "Cloudflare.Worker",
				fqn: "api",
				status: "created",
				attr: { workerName: "app-api" },
				bindings: [
					{ sid: "s", data: { bindings: [{ type: "secret_key", name: "STRIPE_SIGNING_KEY" }] } },
				],
			},
		})
		expect(snapshot.edges).toEqual([{ from: "api", to: "external:secret_key", kind: "other" }])
	})

	it("counts a replaced resource, whose new generation is live, as settled", () => {
		const r = { fqn: "api", type: "Cloudflare.Worker", ids: { workerName: "app-api" } }
		const diff = diffSnapshots(undefined, {
			v: 1,
			source: "alchemy",
			parser: 1,
			resources: [{ ...r, status: "replaced" }],
			edges: [],
		})
		expect(diff.unsettled).toEqual([])
	})

	it("lists resources a deploy left part way", () => {
		const snapshot = snapshotFromAlchemyState(state({ webStatus: "updating" })).snapshot
		expect(diffSnapshots(undefined, snapshot).unsettled).toEqual([
			{ fqn: "web", type: "Cloudflare.Worker", status: "updating" },
		])
	})

	it("shows a resource swapped for another type as removed and added", () => {
		const resource = (type: string) => ({ fqn: "blobs", type, status: "updated", ids: {} })
		const snap = (type: string) => ({
			v: 1 as const,
			source: "alchemy" as const,
			parser: 1,
			resources: [resource(type)],
			edges: [],
		})
		const diff = diffSnapshots(snap("Cloudflare.R2Bucket"), snap("AWS.S3.Bucket"))
		expect(diff.added).toEqual([{ fqn: "blobs", type: "AWS.S3.Bucket" }])
		expect(diff.removed).toEqual([{ fqn: "blobs", type: "Cloudflare.R2Bucket" }])
		expect(diff.changed).toEqual([])
	})

	it("reads a service name alchemy bound JSON-encoded as the Worker sees it", () => {
		const { snapshot } = snapshotFromAlchemyState({
			"app/prd/api": {
				resourceType: "Cloudflare.Worker",
				fqn: "api",
				status: "created",
				attr: { workerName: "app-api" },
				bindings: [
					{
						sid: "s",
						data: {
							bindings: [{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: '"2048"' }],
						},
					},
				],
			},
		})
		expect(snapshot.resources[0]?.service).toBe("2048")
	})

	it("drops an empty declared service name, keeping a snapshot the record schema accepts", () => {
		const { snapshot } = snapshotFromAlchemyState({
			"app/prd/api": {
				resourceType: "Cloudflare.Worker",
				fqn: "api",
				status: "created",
				attr: { workerName: "app-api" },
				bindings: [
					{
						sid: "s",
						data: { bindings: [{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: "" }] },
					},
				],
			},
		})
		expect(snapshot.resources[0]?.service).toBeUndefined()
		expect(Schema.decodeResult(DeploymentSnapshot)(snapshot)._tag).toBe("Success")
	})

	it("ignores a --map service name too long to record", () => {
		const { snapshot } = snapshotFromAlchemyState(state(), new Map([["api", Str.repeat(300)("x")]]))
		expect(
			Arr.findFirst(snapshot.resources, (r) => r.fqn === "api").pipe(Option.map((r) => r.service)),
		).toEqual(Option.some("api"))
	})

	it("treats a first deploy as all added", () => {
		const snapshot = snapshotFromAlchemyState(state()).snapshot
		expect(diffSnapshots(undefined, snapshot).added).toHaveLength(snapshot.resources.length)
	})
})
