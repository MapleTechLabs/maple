// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Search Console's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { Effect, Layer } from "effect"
import { ShowToast } from "../../../app-requests"
import { SearchConsoleSites, SearchConsoleStatus } from "../../../queries/integrations"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import {
	grantOfStatus,
	initSearchConsoleCard,
	PrimeSearchConsole,
	RetrySearchConsoleSites,
	SaveSearchConsoleSites,
	SearchConsoleCardDef,
	searchConsoleCardImpl,
} from "./search-console"
import type { SearchConsoleCase } from "./search-console-states"

export const searchConsoleProps = (c: SearchConsoleCase): ProviderCardProps => ({
	integration: "google-search-console",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: c.isConnecting === true,
	disconnect: { open: c.dialog !== undefined, isPending: false },
	connectedVersion: 0,
})

const answer = <A, E>(value: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	value === undefined ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.failed)

/** The status and Google's list answering as `case` has them (never, while loading); writes that succeed. */
export const searchConsoleLayer = (c: SearchConsoleCase) =>
	Layer.mergeAll(
		SearchConsoleStatus.toLayer(() => answer(c.status)),
		SearchConsoleSites.toLayer(() => answer(c.sites)),
		SaveSearchConsoleSites.toLayer(() => (c.draft === "saving" ? Effect.never : Effect.void)),
		PrimeSearchConsole.toLayer(() => Effect.void),
		RetrySearchConsoleSites.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The picker as `case` left it: the blog property ticked, and saving. */
const modelOf = (c: SearchConsoleCase) => {
	if (c.draft === undefined || c.status === undefined || !("ok" in c.status)) return initSearchConsoleCard()
	return {
		draft: ["https://acme.dev/", "https://blog.acme.dev/"],
		draftGrant: grantOfStatus(c.status.ok),
		isSaving: c.draft === "saving",
	}
}

export const seededSearchConsoleCard = (c: SearchConsoleCase) =>
	SearchConsoleCardDef.make({ ...searchConsoleCardImpl, init: ($) => $.set(modelOf(c)) })
