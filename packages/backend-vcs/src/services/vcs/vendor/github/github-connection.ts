import { IntegrationsPersistenceError } from "@maple/domain/http"
import { Effect } from "effect"

export const GITHUB_PROVIDER = "github" as const

// Repo / queue / state errors all carry a `message`; collapse them to the
// integration persistence error the HTTP layer speaks.
export const asPersistence = <A, E extends { readonly message: string }>(
	eff: Effect.Effect<A, E>,
): Effect.Effect<A, IntegrationsPersistenceError> =>
	eff.pipe(Effect.mapError((error) => new IntegrationsPersistenceError({ message: error.message })))
