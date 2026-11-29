import { V2Source, V2SourceWithSecret } from "@maple/domain/http/v2"
import { PushSourcePlatform } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as CopyButton from "@maple/views/ui/copy-button"
import { SourceList } from "../kit/data"
import * as Rules from "../kit/rules"
import * as Setup from "../kit/setup"
import { DataIntegration, Message as IntegrationMessage } from "../../integrations/embed"

export const Message = defineMessageUnion({
	/** `null`: the session could not be read, so the grants are still unknown. */
	CompletedReadGrants: { grants: Schema.NullOr(Schema.Array(Policy.PermissionName)) },
	ClickedPushPlatform: { platform: PushSourcePlatform },
	ClickedIntegration: { integration: DataIntegration },
	ChangedSearch: { value: Schema.String },
	ChangedName: { value: Schema.String },
	ToggledAdvanced: {},
	GotRulesMessage: { message: Rules.Message },
	ClickedBack: {},
	/** The footer: the integration's next step, or the one before it. */
	ClickedContinue: {},
	ClickedStepBack: {},
	/** The drawer's way out on the last step, where the page links to the source instead. */
	ClickedDone: {},
	SubmittedForm: {},
	CompletedScrollToTop: {},
	CompletedCreate: { result: Schema.Result(V2SourceWithSecret, LoadFailure) },
	CompletedFetchList: { key: Schema.String, result: Schema.Result(SourceList, LoadFailure) },
	CompletedFetchSource: { key: Schema.String, result: Schema.Result(V2Source, LoadFailure) },
	ElapsedPoll: { key: Schema.String },
	GotSetupMessage: { message: Setup.Message },
	GotTokenCopyMessage: { message: CopyButton.Message },
	GotIntegrationsMessage: { message: IntegrationMessage },
})
export type Message = typeof Message.Type
