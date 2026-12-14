#!/usr/bin/env bun
/**
 * Dashboard stylesheet rules. oxlint reads no CSS, so `maple/no-raw-color` never sees a hex,
 * `rgb()`, `oklch()` or named colour in a stylesheet. This fails on any outside the token files
 * (packages/ui/src/styles/tokens.css, syntax-tokens.css) and vendored files (first line
 * `/* Vendored verbatim`). Masks, and custom properties a mask reads, may use opaque black.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { checkDeclaration, MASK_PROPERTIES } from "./ui-declarations.mjs"
import { String as Str } from "effect"
import { list, parse } from "postcss"

const root = join(import.meta.dir, "..")
const DIRS = ["apps/web/src", "apps/local-ui/src", "packages/views/src", "packages/ui/src"]
const TOKEN_FILES = new Set(["packages/ui/src/styles/tokens.css", "packages/ui/src/styles/syntax-tokens.css"])

type Violation = { readonly line: number; readonly message: string }

function* walk(dir: string): Generator<string> {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) yield* walk(path)
		else if (Str.endsWith(".css")(path)) yield path
	}
}

export const checkCss = (source: string): ReadonlyArray<Violation> => {
	const sheet = parse(source)
	const masks = new Set(MASK_PROPERTIES)
	const iterations = new Map<object, string[]>()
	sheet.walkDecls((decl) => {
		if (decl.parent && decl.prop === "animation-iteration-count")
			iterations.set(decl.parent, list.comma(Str.toLowerCase(decl.value)))
		if (decl.parent && decl.prop === "animation") iterations.delete(decl.parent)
		if (!MASK_PROPERTIES.has(decl.prop)) return
		for (const match of decl.value.matchAll(/var\(\s*(--[\w-]+)/g))
			if (match[1] !== undefined) masks.add(match[1])
	})
	const violations: Violation[] = []
	sheet.walkDecls((decl) => {
		const prop = Str.toLowerCase(decl.prop)
		const value = decl.value
		const report = (_rule: string, message: string) => {
			violations.push({ line: decl.source?.start?.line ?? 1, message })
		}
		checkDeclaration(
			prop,
			value,
			masks.has(decl.prop),
			prop === "animation-duration" && decl.parent ? iterations.get(decl.parent) : undefined,
			report,
		)
	})
	return violations
}

if (import.meta.main) {
	let failed = false
	for (const dir of DIRS) {
		for (const file of walk(join(root, dir))) {
			const path = relative(root, file)
			if (TOKEN_FILES.has(path)) continue
			const raw = readFileSync(file, "utf8")
			if (Str.startsWith("/* Vendored verbatim")(raw)) continue
			for (const { line, message } of checkCss(raw)) {
				failed = true
				console.error(`${path}:${line}  ${message}`)
			}
		}
	}
	if (failed) process.exit(1)
	console.log("Dashboard CSS checks passed.")
}
