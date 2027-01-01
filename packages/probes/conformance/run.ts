// Checks a probes SDK in any language against protocol/README.md, from the outside:
//   node conformance/run.ts <command that starts the SDK's conformance program>
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { gzipSync } from "node:zlib"

const KEY = "conformance-key"
const SERVICE = "checkout"
const ENVIRONMENT = "conformance"
const TARGET = "checkout.charge"
const SPAN = "POST /checkout"

type Answer = (request: IncomingMessage, response: ServerResponse) => void
interface ProbeEvent {
	readonly name: string
	readonly attributes: Record<string, unknown>
}
interface Report {
	readonly service: string
	readonly environment: string
	readonly instance: string
	readonly revision: number
	readonly targets: ReadonlyArray<{
		target: string
		parameters: string[]
		bound: boolean
		span_name?: string
	}>
}
const isReport = (value: unknown): value is Report =>
	typeof value === "object" &&
	value !== null &&
	"service" in value &&
	value.service === SERVICE &&
	"environment" in value &&
	value.environment === ENVIRONMENT &&
	"instance" in value &&
	typeof value.instance === "string" &&
	"revision" in value &&
	typeof value.revision === "number" &&
	"targets" in value &&
	Array.isArray(value.targets)
/** Undefined for a body that is no report: a request listener must not throw. */
function parseReport(body: string) {
	try {
		const report: unknown = JSON.parse(body)
		return isReport(report) ? report : undefined
	} catch {
		return undefined
	}
}
const isReply = (value: unknown): value is { error?: string; events: readonly ProbeEvent[] } =>
	typeof value === "object" && value !== null && ("error" in value || "events" in value)

const json =
	(body: unknown, status = 200): Answer =>
	(_request, response) => {
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
	}
const fails =
	(status: number): Answer =>
	(_request, response) => {
		response.writeHead(status).end()
	}
const config = (snapshot: unknown, scope = {}) =>
	json({ service: SERVICE, environment: ENVIRONMENT, snapshot, ...scope })
const idle = (revision: number) => config({ revision, target: null })
const active = (revision: number, fields = {}, scope = {}) =>
	config(
		{
			revision,
			target: TARGET,
			parameter: "provider",
			max_events: 100,
			expires_at_ms: Date.now() + 60_000,
			...fields,
		},
		scope,
	)

/** One fake Maple and one run of the SDK's program. */
async function start(
	command: readonly string[],
	options: { host?: string; key?: string; answer?: Answer } = {},
) {
	const seen = {
		requests: 0,
		/** Method and media type of each kind of request. */
		kinds: new Set<string>(),
		polls: 0,
		urls: new Set<string>(),
		keys: new Set<unknown>(),
		reports: [] as Report[],
		unexpected: [] as string[],
	}
	let bodies = ""
	let answer = options.answer ?? idle(0)
	let reportStatus = 200
	const server = createServer((request, response) => {
		seen.requests++
		const { method, url = "" } = request
		const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase()
		seen.kinds.add(method === "POST" ? `POST ${type}` : `${method}`)
		seen.keys.add(request.headers.authorization)
		const route = `${method} ${url.split("?")[0]}`
		if (route === "POST /v2/probe_reports") {
			let body = ""
			request.setEncoding("utf8")
			request.on("data", (chunk: string) => (body += chunk))
			request.on("end", () => {
				bodies += body
				const report = parseReport(body)
				if (report) seen.reports.push(report)
				else seen.unexpected.push(body)
				json({ received_at_ms: Date.now() }, reportStatus)(request, response)
			})
			return
		}
		// Anything else, such as a followed redirect, fails the case it happens in.
		if (route !== "GET /v2/probes/config") {
			seen.unexpected.push(route)
			return fails(404)(request, response)
		}
		seen.polls++
		seen.urls.add(url)
		answer(request, response)
	})
	server.listen(0, options.host ? "0.0.0.0" : "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	assert.ok(address !== null && typeof address === "object")
	const [file = "", ...args] = command
	const app = spawn(file, args, {
		stdio: ["pipe", "pipe", "inherit"],
		env: {
			...process.env,
			MAPLE_PROBE_API_URL: `http://${options.host ?? "127.0.0.1"}:${address.port}`,
			MAPLE_PROBE_SDK_KEY: options.key ?? KEY,
			MAPLE_PROBE_SERVICE: SERVICE,
			MAPLE_PROBE_ENVIRONMENT: ENVIRONMENT,
			MAPLE_PROBE_INTERVAL_MS: "30",
		},
	})
	const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]()

	async function until(condition: () => boolean, what: string) {
		for (let waited = 0; !condition(); waited += 10) {
			assert.ok(waited < 5000, `Timed out waiting for ${what}`)
			await sleep(10)
		}
	}
	/** Two more checks: the second one starts only after the first one was applied. */
	async function settle() {
		const from = seen.polls
		await until(() => seen.polls >= from + 2, "the SDK to check for a configuration")
	}
	async function call(
		values: Record<string, unknown> = { provider: "stripe" },
		{ span = SPAN, target = TARGET }: { span?: string | null; target?: string } = {},
	): Promise<readonly ProbeEvent[]> {
		app.stdin.write(JSON.stringify({ ...(span ? { span } : undefined), target, values }) + "\n")
		const line = await Promise.race([lines.next(), sleep(5000)])
		assert.ok(line && !line.done, "The program did not answer")
		const reply: unknown = JSON.parse(line.value)
		assert.ok(isReply(reply), `Not an answer: ${line.value}`)
		assert.equal(reply.error, undefined, `probe() must never throw: ${reply.error}`)
		return reply.events.filter((event) => event.name === "maple.probe")
	}
	return {
		seen,
		sent: () => bodies,
		call,
		settle,
		until,
		reports: (status: number) => {
			reportStatus = status
		},
		async serve(next: Answer) {
			answer = next
			await settle()
		},
		/** Registers the target, then serves this configuration. */
		async activate(next: Answer) {
			await call()
			await this.serve(next)
		},
		async close() {
			app.stdin.end()
			const exited = app.exitCode !== null || (await Promise.race([once(app, "exit"), sleep(3000)]))
			app.kill("SIGKILL")
			server.closeAllConnections()
			server.close()
			return Boolean(exited)
		},
	}
}
type Run = Awaited<ReturnType<typeof start>>

const cases = {
	async "asks for its own scope with the key"(run: Run) {
		await run.settle()
		const [url = "", ...others] = run.seen.urls
		assert.deepEqual(others, [])
		const { pathname, searchParams } = new URL(url, "http://maple")
		assert.equal(pathname, "/v2/probes/config")
		assert.deepEqual(Object.fromEntries(searchParams), { service: SERVICE, environment: ENVIRONMENT })
		assert.deepEqual([...run.seen.keys], [`Bearer ${KEY}`])
	},
	async "records nothing while idle"(run: Run) {
		await run.activate(idle(1))
		assert.deepEqual(await run.call(), [])
	},
	async "records exactly the requested value"(run: Run) {
		await run.call({ provider: "stripe", items: 3 })
		await run.serve(active(7))
		assert.deepEqual(await run.call({ provider: "stripe", items: 3 }), [
			{
				name: "maple.probe",
				attributes: {
					"maple.probe.target": TARGET,
					"maple.probe.revision": 7,
					"maple.probe.arg.provider": "stripe",
				},
			},
		])
		assert.deepEqual(await run.call({ provider: "stripe" }, { target: "checkout.other" }), [])
	},
	async "keeps the type of a value and refuses the rest without using budget"(run: Run) {
		await run.activate(active(1, { max_events: 5 }))
		for (const refused of [null, { id: 1 }, ["stripe"], "x".repeat(129)])
			assert.deepEqual(await run.call({ provider: refused }), [])
		for (const value of [true, 0, 1.5, "", "x".repeat(128)]) {
			const [event] = await run.call({ provider: value })
			assert.strictEqual(event?.attributes["maple.probe.arg.provider"], value)
		}
		assert.deepEqual(await run.call(), [])
	},
	async "counts a string in UTF-16 code units"(run: Run) {
		await run.activate(active(1))
		assert.equal((await run.call({ provider: "\u{1F600}".repeat(64) })).length, 1)
		assert.equal((await run.call({ provider: "\u{1F600}".repeat(65) })).length, 0)
	},
	async "stops at max_events, also when the same revision arrives again"(run: Run) {
		await run.activate(active(1, { max_events: 2 }))
		const counts = []
		for (let index = 0; index < 4; index++) counts.push((await run.call()).length)
		assert.deepEqual(counts, [1, 1, 0, 0])
		await run.serve(active(1, { max_events: 2 }))
		assert.equal((await run.call()).length, 0)
		await run.serve(active(2, { max_events: 1 }))
		assert.equal((await run.call()).length, 1)
	},
	async "ignores an older revision"(run: Run) {
		await run.activate(active(5))
		await run.serve(idle(4))
		assert.equal((await run.call())[0]?.attributes["maple.probe.revision"], 5)
	},
	async "stops on request"(run: Run) {
		await run.activate(active(1))
		assert.equal((await run.call()).length, 1)
		await run.serve(idle(2))
		assert.equal((await run.call()).length, 0)
	},
	async "expires without hearing from Maple"(run: Run) {
		// Registered first, so a slow start does not use up the short lifetime.
		await run.call()
		await run.serve(active(1, { expires_at_ms: Date.now() + 1500 }))
		assert.equal((await run.call()).length, 1)
		await run.serve(fails(503))
		await sleep(1500)
		assert.equal((await run.call()).length, 0)
	},
	async "does not start an expired capture, and ends the one before it"(run: Run) {
		await run.activate(active(1))
		await run.serve(active(2, { expires_at_ms: Date.now() - 1 }))
		assert.equal((await run.call()).length, 0)
	},
	async "keeps capturing through outages and answers it cannot use"(run: Run) {
		await run.activate(active(5))
		const unusable = {
			"status 500": fails(500),
			"status 429": fails(429),
			"a broken connection": (request: IncomingMessage) => request.socket.destroy(),
			"no JSON": (_request: IncomingMessage, response: ServerResponse) => response.end("<html>"),
			"no object": json(null),
			"no snapshot": json({ service: SERVICE, environment: ENVIRONMENT }),
			"another service": active(9, {}, { service: "other" }),
			"another environment": active(9, {}, { environment: "other" }),
			"a revision that is no integer": active(9.5),
			"a revision that is text": config({ revision: "9", target: null }),
			"a negative revision": config({ revision: -1, target: null }),
			"no parameter": active(9, { parameter: undefined }),
			"no expiry": active(9, { expires_at_ms: undefined }),
			"too many events": active(9, { max_events: 101 }),
			"zero events": active(9, { max_events: 0 }),
			"half an event": active(9, { max_events: 1.5 }),
			"a revision above 2^53 - 1": active(2 ** 53),
		} satisfies Record<string, Answer>
		for (const [name, answer] of Object.entries(unusable)) {
			await run.serve(answer)
			assert.equal((await run.call())[0]?.attributes["maple.probe.revision"], 5, name)
		}
	},
	async "gives up on an answer that never comes"(run: Run) {
		await run.activate(active(1))
		// Sees a second request only if the first one was abandoned.
		const from = performance.now()
		await run.serve(() => undefined)
		assert.ok(performance.now() - from < 3000, "The SDK waited longer than 2 seconds")
		assert.equal((await run.call()).length, 1)
	},
	async "ends the capture for a target or parameter it does not have"(run: Run) {
		await run.activate(active(1))
		await run.serve(active(2, { parameter: "unknown" }))
		assert.equal((await run.call()).length, 0)
		await run.serve(active(3))
		assert.equal((await run.call()).length, 1)
		await run.serve(active(4, { target: "checkout.unknown" }))
		assert.equal((await run.call()).length, 0)
	},
	async "refuses a configuration above 16 KB, also a compressed one"(run: Run) {
		await run.activate(active(1))
		const large = JSON.stringify({
			service: SERVICE,
			environment: ENVIRONMENT,
			snapshot: { revision: 2, target: null },
			padding: "x".repeat(1_000_000),
		})
		await run.serve((_request, response) => response.end(large))
		assert.equal((await run.call()).length, 1)
		await run.serve((_request, response) =>
			response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(large)),
		)
		assert.equal((await run.call()).length, 1)
	},
	async "ends the capture when the key is refused, and recovers"(run: Run) {
		for (const [index, status] of [401, 403].entries()) {
			await run.activate(active(index + 1))
			assert.equal((await run.call()).length, 1)
			await run.serve(fails(status))
			assert.equal((await run.call()).length, 0)
		}
		await run.serve(active(3))
		assert.equal((await run.call()).length, 1)
	},
	async "never follows a redirect"(run: Run) {
		await run.serve((_request, response) => {
			response.writeHead(307, { location: "/elsewhere" }).end()
		})
	},
	async "accepts a revision again once its target registers"(run: Run) {
		await run.serve(active(1))
		await run.call()
		await run.settle()
		assert.equal((await run.call()).length, 1)
	},
	async "needs an active span, with the requested name"(run: Run) {
		await run.activate(active(1, { span_name: SPAN, max_events: 1 }))
		// Without `span_name` in the report, an SDK may refuse the whole activation.
		await run.call({ provider: "stripe" }, { span: null })
		assert.deepEqual(await run.call({ provider: "stripe" }, { span: "GET /other" }), [])
		await run.serve(active(2, { max_events: 1 }))
		await run.call({ provider: "stripe" }, { span: null })
		assert.equal((await run.call()).length, 1)
	},
	async "never offers or captures a sensitive name"(run: Run) {
		const values = { provider: "stripe", accessToken: "hidden-value", OTPCode: "hidden-value" }
		await run.call(values)
		await run.serve(active(1, { parameter: "accessToken" }))
		assert.deepEqual(await run.call(values), [])
		await run.serve(active(2, { parameter: "OTPCode" }))
		assert.deepEqual(await run.call(values), [])
		await run.until(() => run.seen.reports.some((report) => report.revision === 2), "a report")
		assert.ok(!/hidden-value|accessToken|OTPCode/.test(run.sent()))
	},
	async "reports names and never values"(run: Run) {
		await run.call({ provider: "hidden-value", items: 3 })
		await run.until(() => run.seen.reports.some((report) => report.targets.length > 0), "a report")
		const report = run.seen.reports.at(-1)
		assert.match(report?.instance ?? "", /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
		assert.deepEqual([...run.seen.kinds].toSorted(), ["GET", "POST application/json"])
		assert.deepEqual([...run.seen.keys], [`Bearer ${KEY}`])
		const [target] = report?.targets ?? []
		const { span_name: spanName = SPAN, ...rest } = target ?? {}
		assert.equal(spanName, SPAN)
		assert.deepEqual(
			{ ...rest, parameters: target?.parameters.toSorted() },
			{ target: TARGET, parameters: ["items", "provider"], bound: true },
		)
		assert.ok(!run.sent().includes("hidden-value"))
	},
	async "reports a change once, from one instance"(run: Run) {
		await run.activate(idle(1))
		await run.until(() => run.seen.reports.at(-1)?.revision === 1, "a report")
		const before = run.seen.reports.length
		for (let index = 0; index < 5; index++) await run.settle()
		assert.equal(run.seen.reports.length, before)
		await run.serve(idle(2))
		await run.until(() => run.seen.reports.at(-1)?.revision === 2, "a report of the new revision")
		assert.equal(new Set(run.seen.reports.map((report) => report.instance)).size, 1)
	},
	async "keeps working when reports fail"(run: Run) {
		run.reports(403)
		await run.activate(active(1))
		assert.equal((await run.call()).length, 1)
		await run.serve(idle(2))
		assert.equal((await run.call()).length, 0)
	},
	async "exits when the application is done"(run: Run) {
		await run.settle()
		assert.ok(await run.close(), "The SDK kept the process alive")
	},
} satisfies Record<string, (run: Run) => Promise<void>>

const command = process.argv.slice(2)
if (command.length === 0) throw new Error("Usage: run.ts <command> [arguments]")
let failed = 0

async function check(name: string, test: () => Promise<void>) {
	try {
		await test()
		console.log(`ok      ${name}`)
	} catch (error) {
		failed++
		console.log(`FAILED  ${name}\n${error instanceof Error ? error.message : String(error)}`)
	}
}

/** Runs one case against its own process, which always ends. */
const against = (options: Parameters<typeof start>[1], test: (run: Run) => Promise<void>) => async () => {
	const run = await start(command, options)
	try {
		await test(run)
	} finally {
		await run.close()
		// Last, so it also explains a case that timed out waiting for a report.
		assert.deepEqual(run.seen.unexpected, [], "The SDK sent a wrong request or report")
	}
}

const silent = async (run: Run) => {
	await run.call()
	await sleep(500)
	assert.equal(run.seen.requests, 0, "The SDK sent a request")
}
const all: Array<[string, () => Promise<void>]> = Object.entries(cases).map(([name, test]) => [
	name,
	against({}, test),
])
all.push(["stays off without a key", against({ key: "" }, silent)])
all.push([
	"reports nothing before the first valid configuration",
	against({ answer: fails(503) }, async (run) => {
		await run.call()
		await run.settle()
		await run.settle()
		assert.deepEqual(run.seen.reports, [])
	}),
])
// 0.0.0.0 reaches this server on any machine, and is not one of the hosts that may use plain HTTP.
all.push(["never sends the key over plain HTTP to another host", against({ host: "0.0.0.0" }, silent)])

// A few at a time: each case waits on its own process, not on the CPU.
await Promise.all(
	Array.from({ length: 6 }, async () => {
		for (let next = all.shift(); next; next = all.shift()) await check(...next)
	}),
)
console.log(failed === 0 ? "This SDK follows the protocol." : `${failed} failed.`)
process.exit(failed === 0 ? 0 : 1)
