#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun"
import { Effect, Runtime } from "effect"
import { FetchHttpClient } from "effect/http"
import { exitCodeOf, run } from "./program"

// The CLI's entry point: the one place its layer is provided.
// oxlint-disable-next-line effecttsgo/strict-effect-provide
const program = run(process.argv.slice(2)).pipe(Effect.provide(FetchHttpClient.layer))

const teardown: Runtime.Teardown = (exit) => process.exit(exitCodeOf(exit))

BunRuntime.runMain(program, { teardown, disableErrorReporting: true })
