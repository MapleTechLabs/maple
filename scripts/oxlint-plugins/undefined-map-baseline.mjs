/**
 * How many hand-written `undefined` maps each file may keep while existing code is converted to
 * `UndefinedOr.map` (`maple/no-manual-undefined-map`). A file not listed may keep none. A file
 * listed with `[least, most]` is one an open pull request changes the count of.
 * `bun run lint:undefined-map-baseline` rewrites the list; `MAPLE_UNDEFINED_MAP_BASELINE=off`
 * reports every site, which is how that script counts and how `oxlint --fix` converts a folder.
 */
import { readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "../..")
const BASELINE =
	process.env.MAPLE_UNDEFINED_MAP_BASELINE === "off"
		? {}
		: JSON.parse(readFileSync(resolve(HERE, "undefined-map-baseline.json"), "utf8"))

export const undefinedMapAllowance = (filename) =>
	BASELINE[relative(ROOT, filename).replaceAll("\\", "/")] ?? 0
