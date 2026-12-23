import * as Num from "effect/Number"

const CLASSES = { "++": "diff add", "--": "diff remove" }
const NOTATION = /\s*\/\/ \[!code (\+\+|--)\]$/

/**
 * Shiki transformer: a code line ending in `// [!code ++]` or `// [!code --]` loses that comment
 * and gets the diff classes `.blog-content` styles.
 *
 * @returns {import("astro").ShikiTransformer}
 */
export const diffNotation = () => ({
	name: "maple:diff-notation",
	preprocess(code) {
		const changes = new Map()
		const lines = code.split("\n").map((line, index) => {
			const kind = NOTATION.exec(line)?.[1]
			if (kind === undefined) return line
			changes.set(Num.increment(index), CLASSES[kind])
			return line.replace(NOTATION, "")
		})
		if (changes.size === 0) return
		this.meta.changes = changes
		return lines.join("\n")
	},
	pre(node) {
		if (this.meta.changes) this.addClassToHast(node, "has-diff")
	},
	line(node, line) {
		const change = this.meta.changes?.get(line)
		if (change) this.addClassToHast(node, change)
	},
})
