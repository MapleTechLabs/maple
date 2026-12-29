import { extname } from "node:path"

/** An `onLoad` filter for exactly these files. */
export function exactPaths(paths: readonly string[]) {
	const escaped = paths.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
	return new RegExp("^(?:" + escaped.join("|") + ")$")
}

export function bunLoader(path: string) {
	switch (extname(path)) {
		case ".ts":
		case ".mts":
			return "ts"
		case ".tsx":
			return "tsx"
		case ".jsx":
			return "jsx"
		default:
			return "js"
	}
}
