// @effect-diagnostics missingEffectContext:off
import type { Row } from "@electric-sql/client"
import type { ManagedRuntime } from "effect"
import { convertDeleteHandler, convertUpdateHandler } from "./handlers"
import type { EffectDeleteHandler, EffectUpdateHandler } from "./types"

type TestRow = Row<unknown>
type TestUtils = Record<string, never>
interface TestRequirement {
	readonly _tag: "TestRequirement"
}

declare const update: EffectUpdateHandler<TestRow, string, TestUtils, never, TestRequirement>
declare const remove: EffectDeleteHandler<TestRow, string, TestUtils, never, TestRequirement>
declare const runtime: ManagedRuntime.ManagedRuntime<TestRequirement, unknown>

convertUpdateHandler(update, runtime)
convertDeleteHandler(remove, runtime)

// @ts-expect-error A runtime is required.
convertUpdateHandler(update)
// @ts-expect-error A runtime is required.
convertDeleteHandler(remove)
