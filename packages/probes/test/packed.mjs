// Run the loopback demo as an external Bun and npm consumer. Node skips TypeScript
// stripping in node_modules, so importing workspace sources would miss failures.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const dir = mkdtempSync(join(tmpdir(), "maple-packed-"))
try {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
	const otel = Object.entries(pkg.devDependencies)
		.filter(([name]) => name.startsWith("@opentelemetry/"))
		.map(([name, version]) => name + "@" + version)
	const pack = (cwd) =>
		execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", dir], {
			encoding: "utf8",
			cwd,
		}).trim()
	const tarball = pack(new URL("../", import.meta.url))
	const effectSdk = pack(new URL("../../effect-sdk/", import.meta.url))
	for (const [manager, runtime, args] of [
		["npm", process.execPath, ["install", "--no-audit", "--no-fund"]],
		["bun", "bun", ["add"]],
	]) {
		const cwd = join(dir, manager)
		mkdirSync(cwd)
		writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}')
		execFileSync(manager, [...args, "--ignore-scripts", "../" + tarball, ...otel], {
			cwd,
			stdio: "inherit",
			timeout: 90000,
		})
		for (const file of ["checkout.ts", "service.ts", "register.ts", "run.ts"]) {
			const source = readFileSync(new URL("../demo/" + file, import.meta.url), "utf8")
			writeFileSync(join(cwd, file), source.replaceAll("../src/index.ts", pkg.name))
		}
		// Preserving symlinks needs npm's hoisted dependency layout.
		const lifecycle = readFileSync(new URL("./loader-lifecycle.ts", import.meta.url), "utf8")
		writeFileSync(join(cwd, "loader.ts"), lifecycle.replace("../src/index.ts", pkg.name))
		const flags = manager === "npm" ? ["--preserve-symlinks"] : []
		execFileSync(runtime, [...flags, "loader.ts"], { cwd, timeout: 15000 })
		const output = execFileSync(runtime, ["run.ts"], { cwd, encoding: "utf8", timeout: 15000 })
		const rows = output
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
		assert.deepEqual(
			rows.map((row) => row.phase),
			["before", "active", "stopped"],
		)
		assert.deepEqual(
			rows.map((row) => row.events.length),
			[0, 1, 0],
		)
		assert.equal(rows[1].events[0].attributes["maple.probe.arg.provider"], "stripe")
		// Add the optional peer only after the standalone OpenTelemetry trial.
		execFileSync(manager, [...args, "--ignore-scripts", "../" + effectSdk, "effect@4.2.1"], {
			cwd,
			stdio: "inherit",
			timeout: 90000,
		})
		for (const file of ["effect-app.ts", "effect-register.ts", "effect-run.ts", "effect-export.mjs"]) {
			const source = readFileSync(new URL(file, import.meta.url), "utf8")
			writeFileSync(join(cwd, file), source.replace("../src/effect.ts", pkg.name + "/effect"))
		}
		for (const file of ["effect-run.ts", "effect-export.mjs"]) {
			execFileSync(
				runtime,
				[manager === "npm" ? "--import" : "--preload", "./effect-register.ts", file],
				{
					cwd,
					timeout: 15000,
					stdio: "inherit",
				},
			)
		}
		// The build plugin and the bundled runtime must resolve to one copy of the installed package.
		for (const file of ["bundle-build.ts", "bundled-register.ts"]) {
			const source = readFileSync(new URL(file, import.meta.url), "utf8")
			writeFileSync(
				join(cwd, file),
				source
					.replace("../src/bun.ts", pkg.name + "/bun")
					.replace("../src/bundled.ts", pkg.name + "/bundled"),
			)
		}
		const target = manager === "npm" ? "node" : "bun"
		execFileSync("bun", ["bundle-build.ts", "bundle", target], { cwd, timeout: 20000, stdio: "inherit" })
		execFileSync(runtime, ["bundle/effect-run.js"], { cwd, timeout: 15000, stdio: "inherit" })
		const app = readFileSync(new URL("./conformance-app.ts", import.meta.url), "utf8")
		writeFileSync(join(cwd, "app.ts"), app.replace("../src/probe.ts", pkg.name + "/probe"))
		const runner = fileURLToPath(new URL("../conformance/run.ts", import.meta.url))
		execFileSync("node", [runner, runtime, "app.ts"], { cwd, timeout: 60000, stdio: "inherit" })
		console.log(`Packed SDK passed discovery, capture and stop in an isolated ${manager} project.`)
	}
} finally {
	rmSync(dir, { recursive: true, force: true })
}
