import { expect, it } from "bun:test"
import { Array as Arr } from "effect"
import { resolve } from "node:path"

const CLI_ROOT = resolve(import.meta.dir, "..")
const REPO_ROOT = resolve(CLI_ROOT, "..", "..")

async function collectResolvedImports(entrypoint: string): Promise<ReadonlySet<string>> {
	const resolved = new Set<string>()
	const build = await Bun.build({
		entrypoints: [entrypoint],
		target: "bun",
		plugins: [
			{
				name: "record-imports",
				setup(builder) {
					builder.onResolve({ filter: /.*/ }, (args) => {
						resolved.add(args.path)
						return null
					})
				},
			},
		],
	})
	if (!build.success) {
		throw new Error(
			Arr.join(
				Arr.map(build.logs, (log) => log.message),
				"\n",
			),
		)
	}
	return resolved
}

it("CLI and query-engine pure subpath isolation", async () => {
	{
		// keeps the local CLI executor free of effect/http-api and the internal @maple/domain/http barrel
		const imports = await collectResolvedImports(resolve(CLI_ROOT, "src/core/executor.ts"))
		expect(imports.has("effect/http-api")).toBe(false)
		expect(imports.has("@maple/domain/http")).toBe(false)
	}
	{
		// keeps @maple/query-engine/runtime/raw-sql free of effect/http-api and @maple/domain/http
		const imports = await collectResolvedImports(
			resolve(REPO_ROOT, "packages/query-engine/src/runtime/raw-sql.ts"),
		)
		expect(imports.has("effect/http-api")).toBe(false)
		expect(imports.has("@maple/domain/http")).toBe(false)
	}
	{
		// keeps @maple/query-engine/execution free of effect/http-api and @maple/domain/http
		const imports = await collectResolvedImports(
			resolve(REPO_ROOT, "packages/query-engine/src/execution/index.ts"),
		)
		expect(imports.has("effect/http-api")).toBe(false)
		expect(imports.has("@maple/domain/http")).toBe(false)
	}
	{
		// keeps CLI operations free of @maple/domain/http and the full @maple/query-engine/runtime barrel
		const imports = await collectResolvedImports(resolve(CLI_ROOT, "src/core/operations.ts"))
		expect(imports.has("@maple/domain/http")).toBe(false)
		expect(imports.has("@maple/query-engine/runtime")).toBe(false)
	}
})
