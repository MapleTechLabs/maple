import { labAiCardGate } from "../ai-card-gate-flag"
import { OrgId } from "@maple/domain"
import { Schema, String as Str } from "effect"
import type { PageContext } from "../../page/contract"

// The page context and command filter the Foldkit Security Center labs (findings, repo scan) share.

export const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_lab"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
	...labAiCardGate(),
}

/** Commands that leave the page (API, session, clock) are the lab's to answer, not the browser's. */
export const isLocalCommand = (command: { readonly name: string }): boolean =>
	!Str.startsWith("SecurityApi")(command.name) && !Str.startsWith("ReadSecurity")(command.name)
