import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

// BOUNDARY: SDK report JSON received over loopback HTTP.
function hasReportIdentity(
	report: unknown,
): report is { readonly instance: string; readonly revision: number } {
	return (
		report !== null &&
		typeof report === "object" &&
		"instance" in report &&
		typeof report.instance === "string" &&
		/^[0-9a-f-]{36}$/.test(report.instance) &&
		"revision" in report &&
		typeof report.revision === "number"
	)
}

// A separate controller serves two successive revisions. Only the service process
// has access to application code, arguments, and the OpenTelemetry provider.
let revision = 0
let instance: string | undefined
const reportedRevisions: number[] = []
const controller = createServer((request, response) => {
	if (request.headers.authorization !== "Bearer demo-sdk") return response.writeHead(401).end()
	if (request.method === "POST" && request.url === "/v2/probe_reports") {
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			const report: unknown = JSON.parse(body)
			assert.ok(hasReportIdentity(report))
			instance ??= report.instance
			assert.deepEqual(report, {
				service: "checkout",
				environment: "local",
				instance,
				revision,
				targets: [
					{
						target: "checkout.charge",
						span_name: "POST /checkout",
						parameters: ["provider"],
						bound: true,
					},
				],
			})
			reportedRevisions.push(report.revision)
			// Start only after discovery. Stop on the poll after the activation is observed.
			if (report.revision < 2) revision = report.revision + 1
			response.writeHead(200).end()
		})
		return
	}
	if (request.url !== "/v2/probes/config?service=checkout&environment=local")
		return response.writeHead(404).end()
	const snapshot =
		revision === 1
			? {
					revision,
					target: "checkout.charge",
					parameter: "provider",
					span_name: "POST /checkout",
					expires_at_ms: Date.now() + 60_000,
					max_events: 10,
				}
			: { revision, target: null }
	return response
		.writeHead(200, { "content-type": "application/json" })
		.end(JSON.stringify({ service: "checkout", environment: "local", snapshot }))
})
controller.listen(0, "127.0.0.1")
await once(controller, "listening")
try {
	const address = controller.address()
	if (address === null || typeof address === "string") throw new Error("Expected loopback port")
	const entry = fileURLToPath(new URL("./service.ts", import.meta.url))
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[
			process.versions.bun ? "--preload" : "--import",
			fileURLToPath(new URL("./register.ts", import.meta.url)),
			entry,
			String(address.port),
		],
		{ timeout: 10_000 },
	)
	assert.deepEqual(reportedRevisions, [0, 1, 2])
	process.stdout.write(stdout)
} finally {
	controller.close()
}
