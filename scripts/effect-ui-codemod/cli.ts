// Usage: bun scripts/effect-ui-codemod/cli.ts <file.ts>... [--out <dir>] [--write] [--builder <name>]
// Prints each rewritten file (or writes it under --out, or over the input with --write) and a
// summary of the EUI-TODOs left for a person.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { transform } from "./transform"

const args = process.argv.slice(2)
const files: Array<string> = []
const builders: Array<string> = []
let out: string | undefined
let write = false
for (let index = 0; index < args.length; index += 1) {
	const arg = args[index]
	if (arg === "--out") out = args[(index += 1)]
	else if (arg === "--write") write = true
	else if (arg === "--builder") builders.push(args[(index += 1)] ?? "h")
	else if (arg !== undefined) files.push(arg)
}

if (files.length === 0) {
	console.error(
		"usage: bun scripts/effect-ui-codemod/cli.ts <file.ts>... [--out <dir>] [--write] [--builder <name>]",
	)
	process.exit(1)
}

let failed = false
for (const file of files) {
	const result = transform(file, readFileSync(file, "utf8"), builders.length === 0 ? {} : { builders })
	if (result.parseErrors.length > 0) {
		failed = true
		console.error(`${file}: parse errors:\n  ${result.parseErrors.join("\n  ")}`)
		continue
	}
	if (out !== undefined) {
		mkdirSync(out, { recursive: true })
		writeFileSync(join(out, basename(file)), result.code)
	} else if (write) writeFileSync(file, result.code)
	else process.stdout.write(result.code)
	console.error(`${file}: ${result.todos.length} EUI-TODO`)
	for (const reason of result.todos) console.error(`  - ${reason}`)
}
process.exit(failed ? 1 : 0)
