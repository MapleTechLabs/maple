import { posix } from "node:path"
import MagicString from "magic-string"
import { parseSync, Visitor } from "oxc-parser"
import { styleSites } from "./oxlint-plugins/style-sites.mjs"

const workspace = /(?:^|\/)((?:apps\/(?:web|local-ui)|packages\/(?:views|ui))\/src\/.+\.ts)$/

// Run before TypeScript is stripped, so diagnostics and source maps point at the view.
export function uiRuntimeChecks({ test = false } = {}) {
	return {
		name: "maple-runtime-styles",
		enforce: "pre",
		apply: "serve",
		// The injected import is invisible to Vite's initial dependency scan. Discovering
		// this CommonJS module mid-test would reload the browser project.
		config: () => ({ optimizeDeps: { include: ["postcss/lib/list"] } }),
		transform(code, id) {
			const file = workspace.exec(id)?.[1]
			if (
				!file ||
				file.endsWith(".test.ts") ||
				!/\.(?:class|attrs?|setAttribute|style)\b|\.className\s*=|\/kit\//.test(code)
			)
				return
			const page =
				!/^(?:packages\/ui\/|packages\/views\/src\/testing\/|apps\/web\/src\/lab\/)/.test(file) &&
				!file.includes("/src/kit/")
			const { program } = parseSync(id, code)
			const source = new MagicString(code)
			function check(arg, kind, target) {
				if (!arg || arg.type === "SpreadElement" || (kind === "class" && arg.type === "Literal"))
					return
				const line = code.slice(0, arg.start).split("\n").length
				const args = [kind, target ?? "", file + ":" + line]
					.map((value) => JSON.stringify(value))
					.join(",")
				source.appendLeft(arg.start, "__mapleStyle((")
				source.appendLeft(arg.end, ")," + args + (test ? ",__mapleFinish)" : ")"))
			}
			new Visitor(styleSites(program, page, check)).visit(program)
			if (!source.hasChanged()) return
			const path = posix.relative(posix.dirname(file), "scripts/ui-runtime.mjs")
			source.prepend("import { checkStyle as __mapleStyle } from " + JSON.stringify(path) + ";\n")
			if (test) source.prepend('import { onTestFinished as __mapleFinish } from "vitest";\n')
			return { code: source.toString(), map: source.generateMap({ hires: true, source: id }) }
		},
	}
}
