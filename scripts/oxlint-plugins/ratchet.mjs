// Per-rule, per-file allowances. A drop in the count requires lowering the baseline too.
import { readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "../..")
export const makeRatchet = ({ file, disabled, command, applies = () => true }) => {
	const baseline = disabled ? {} : JSON.parse(readFileSync(resolve(HERE, file), "utf8"))
	const hint = `This file allows {{allowed}} of these in scripts/oxlint-plugins/${file} and now has {{count}}.`

	/**
	 * `collect(context, push)` returns visitors that `push(node, data)` each violation. A file over its
	 * baseline gets every violation reported; a file under it gets one report asking to lower it.
	 */
	return (name, { description, message, collect }) => ({
		meta: {
			type: "problem",
			docs: { description },
			messages: {
				bad: message,
				overBaseline: `${message} ${hint} Fix the ones you added, or more.`,
				staleBaseline: `${hint} Run \`${command}\` to lower the count.`,
			},
		},
		create(context) {
			if (!applies(context)) return {}
			const allowed = baseline[name]?.[relative(ROOT, context.filename).replaceAll("\\", "/")] ?? 0
			const found = []
			const visitors = collect(context, (node, data = {}) => found.push({ node, data }))
			return {
				...visitors,
				"Program:exit"(program) {
					if (found.length > allowed) {
						const messageId = allowed === 0 ? "bad" : "overBaseline"
						for (const { node, data } of found)
							context.report({
								node,
								messageId,
								data: { ...data, allowed, count: found.length },
							})
					} else if (found.length < allowed) {
						context.report({
							node: program,
							messageId: "staleBaseline",
							data: { allowed, count: found.length },
						})
					}
				},
			}
		},
	})
}

export const ratcheted = makeRatchet({
	file: "ui-kit-baseline.json",
	disabled: process.env.MAPLE_UI_BASELINE === "off",
	command: "bun run lint:ui-baseline",
})
