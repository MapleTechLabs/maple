import assert from "node:assert/strict"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown"
import { NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Miniflare } from "miniflare"

// Supply the class list a deployment plan would discover. Use Alchemy's real
// Worker and Durable Object bridges without evaluating the Maple stack.
const names = ["ClusterEntity", "ClusterWorkflow", "ClusterDurableQueue", "ClusterSingleton"]
const byName = (make) => Object.fromEntries(names.map((name) => [name, make(name)]))
const compatibilityDate = "2026-10-01"
const bundle = await Effect.runPromise(
	Effect.gen(function* () {
		const bundler = yield* WorkerBundle
		return yield* bundler.build({
			id: "ClusterTest",
			main: join(process.cwd(), "worker.ts"),
			compatibility: { date: compatibilityDate, flags: ["nodejs_compat"] },
			entry: { kind: "effect", exports: byName(() => ({ kind: "durableObject" })) },
			stack: { name: "local", stage: "dev" },
			extraOptions: { output: { codeSplitting: false, sourcemap: false } },
		})
	}).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
)

const storage = await mkdtemp(join(tmpdir(), "maple-cluster-"))
const start = () =>
	new Miniflare({
		resourcePersistencePath: storage,
		enableDevRegistry: false,
		telemetry: { enabled: false },
		cf: false,
		workers: [
			{
				config: {
					name: "pilot",
					compatibilityDate,
					manifest: {
						mainModule: "worker.mjs",
						modulesRoot: process.cwd(),
						modules: { "worker.mjs": { type: "esm", contents: bundle.files[0].content } },
					},
					env: byName((exportName) => ({ type: "durable-object", worker: "pilot", exportName })),
					exports: byName(() => ({ type: "durable-object", storage: "sqlite" })),
				},
			},
		],
	})

// Read SQLite directly. A client RPC could replay a missed wake.
async function inspect(name, query) {
	const dir = join(storage, "do", "pilot-" + name)
	const files = (await readdir(dir)).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")
	assert.equal(files.length, 1, name)
	const db = new DatabaseSync(join(dir, files[0]), { readOnly: true })
	try {
		return db.prepare(query).get()
	} finally {
		db.close()
	}
}

// A discarded start can return while the workflow is still journaling its first activity.
// Check both writes before shutdown, well before either three-second timer should fire.
async function waitForSuspension() {
	const deadline = AbortSignal.timeout(2000)
	do {
		const state = await inspect(
			"ClusterWorkflow",
			"SELECT EXISTS(SELECT 1 FROM workflow_activities WHERE exit IS NOT NULL) AND EXISTS(SELECT 1 FROM workflow_clocks WHERE fired = 0) AS suspended",
		)
		if (state.suspended === 1) return
		await delay(25)
	} while (!deadline.aborted)
	assert.fail("Workflow did not persist its activity and pending clock before shutdown")
}

async function run(test) {
	const mf = start()
	try {
		await mf.ready
		await test(async (path, method = "GET") => {
			const response = await mf.dispatchFetch("http://local/" + path, { method })
			const text = await response.text()
			assert.ok(response.ok, text)
			return text
		})
	} finally {
		await mf.dispose()
	}
}

try {
	const count = () => inspect("ClusterEntity", "SELECT COUNT(*) AS n FROM wakes")
	await run(async (send) => {
		assert.equal(await send("a"), "0")
		const path = "a?due=" + (Date.now() + 3000)
		await Promise.all([send(path, "POST"), send(path, "POST")])
		await send("check", "POST")
		await waitForSuspension()
	})
	assert.equal((await count()).n, 0)
	const before = await inspect("ClusterWorkflow", "SELECT exit FROM workflow_activities")
	const snapshot = JSON.parse(before.exit).value
	assert.ok(snapshot)
	assert.equal((await inspect("ClusterWorkflow", "SELECT fired FROM workflow_clocks")).fired, 0)

	// A fresh workerd with the same disk receives no requests.
	await run(() => delay(4500))
	assert.equal((await count()).n, 1)
	const after = await inspect("ClusterWorkflow", "SELECT result FROM workflow_execution")
	assert.deepEqual(JSON.parse(after.result), {
		_tag: "Complete",
		exit: { _tag: "Success", value: snapshot },
	})
	await run(async (send) => {
		assert.equal(await send("a"), "1")
		assert.equal(await send("b"), "0")
	})
	console.log(
		"Passed: delayed wake, duplicate suppression, site isolation, workflow activity replay after restart",
	)
} finally {
	await rm(storage, { recursive: true, force: true })
}
