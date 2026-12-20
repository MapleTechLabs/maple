import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { compileCss, GENERATED_PATH, generatedModule } from "../../scripts/css"

it("styles.generated.ts matches the compiled CSS (run bun apps/internal/scripts/build-css.ts)", async () => {
	const css = await Effect.runPromise(compileCss)
	expect(readFileSync(GENERATED_PATH, "utf8")).toBe(generatedModule(css))
}, 60_000)
