import { describe, expect, it } from "vitest"
import { Array as Arr, Option, Record as Rec, Schema } from "effect"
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
})
