import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { context } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { installProbes, type CaptureOptions } from "../src/index.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple-links-")))
const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
const tracer = provider.getTracer("test")
const file = pathToFileURL(join(dir, "payments.mjs"))
const link = pathToFileURL(join(dir, "alias.mjs"))
const charge = { id: "charge", name: "charge", parameters: ["provider"], module: file }
const refund = { ...charge, name: "refund", id: "refund" }
const policy: CaptureOptions = {
	allowValue: ({ target, parameter, value }) => {
		if (value === "throw") throw new Error("broken policy")
		return (
			parameter === "provider" &&
			((target === "charge" && (value === "a" || value === "b")) ||
				(target === "refund" && value === "c"))
		)
	},
}
const installs: ReturnType<typeof installProbes>[] = []
try {
	writeFileSync(
		file,
		"export function charge(provider){return provider} export function refund(provider){return provider}",
	)
	symlinkSync(file, link)
	assert.throws(
		() => installProbes([charge, { ...charge, id: "alias", module: link }], policy),
		/duplicate/,
	)
	// Bun keeps the first onLoad registered even after its controller closes.
	const closed = installProbes([{ ...charge, module: link }], policy)
	closed.close()
	const first = installProbes([{ ...charge, module: link }], policy)
	const second = installProbes([{ ...refund, module: link }], policy)
	installs.push(first, second)
	const activation = { parameter: "provider", maxEvents: 2, expiresAt: Date.now() + 10000 }
	assert.equal(first.apply({ ...activation, target: "charge", revision: 1 }), "pending")
	assert.deepEqual(first.boundTargets(), [])
	const app = await import(link.href)
	assert.deepEqual(closed.boundTargets(), [])
	assert.deepEqual(first.boundTargets(), ["charge"])
	assert.deepEqual(second.boundTargets(), ["refund"])
	for (const [probes, target] of [
		[first, "charge"],
		[second, "refund"],
	] as const) {
		assert.equal(probes.apply({ ...activation, target, revision: 2 }), "active")
	}
	tracer.startActiveSpan("payment", (span) => {
		assert.equal(app.charge("private@example.test"), "private@example.test")
		assert.equal(app.charge("unapproved"), "unapproved")
		assert.equal(app.charge("throw"), "throw")
		assert.equal(app.charge("a"), "a")
		first.close()
		assert.equal(app.charge("b"), "b")
		assert.equal(app.refund("c"), "c")
		span.end()
	})
	await provider.forceFlush()
	assert.deepEqual(
		exporter
			.getFinishedSpans()[0]
			?.events.map((event) => [
				event.attributes?.["maple.probe.target"],
				event.attributes?.["maple.probe.arg.provider"],
			]),
		[
			["charge", "a"],
			["refund", "c"],
		],
	)
} finally {
	for (const probes of installs) probes.close()
	await provider.shutdown()
	context.disable()
	rmSync(dir, { recursive: true, force: true })
}
