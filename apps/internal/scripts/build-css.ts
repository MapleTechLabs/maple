/**
 * Writes `src/ui/styles.generated.ts` from `src/ui/styles.css`. Run after changing classes in
 * `src/ui/**`: `bun apps/internal/scripts/build-css.ts`.
 */
import { writeFileSync } from "node:fs"
import { Console, Effect } from "effect"
import { compileCss, GENERATED_PATH, generatedModule } from "./css"

const program = compileCss.pipe(
	Effect.tap((css) => Effect.sync(() => writeFileSync(GENERATED_PATH, generatedModule(css)))),
	Effect.tap((css) => Console.log(`Wrote ${GENERATED_PATH} (${css.length} bytes of CSS)`)),
)

// runPromise rejects on failure, so a broken build exits non-zero.
void Effect.runPromise(program)
