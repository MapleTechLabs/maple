// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud card's `/sources/new` update, as `update-gcp-configure`'s new-connection half:
 * the scope typed, what it collects, the create, and Go live's setup timed from the create.
 */
import { Command } from "@effect/ui"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { isUnexpectedError } from "@maple/web-data/lib/error-messages"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Option } from "effect"
import { gcpCollectLock, gcpCreateRequest } from "../../../../page/infra-integrations/gcp/connector-state"
import {
	CAPABILITIES,
	SCOPE_TYPES,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import type { Capability } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { canManageOf, ProviderCardEvents } from "../detail/provider-card"
import { type Impl, metricsAvailableOf, nowOf, type Step } from "./gcp-def"
import { type GcpConfigure, type GcpDraft, GcpCardMessage as Msg } from "./gcp-model"
import { CreateGcpConnector } from "./gcp-queries"

const withDraft = ($: Step, patch: (draft: GcpDraft) => Partial<GcpDraft>) =>
	$.model.draft === null ? $ : $.evolve({ draft: { ...$.model.draft, ...patch($.model.draft) } })

/** The draft as the API's create request, when every field is valid. */
export const createRequestOf = (draft: GcpDraft) =>
	gcpCreateRequest({
		scopeType: draft.scopeType,
		scopeId: draft.scopeId.value,
		hostProjectId: draft.hostProjectId.value,
		logsEnabled: draft.newFlags.logs_enabled,
		metricsEnabled: draft.newFlags.metrics_enabled,
		securityEnabled: draft.newFlags.security_enabled,
	})

/** A switch on the new connection's flags; a lock (the last one on, metrics unavailable) holds it. */
export const toggledNewCollect = ($: Step, capability: Capability) =>
	withDraft($, (draft) => {
		if (gcpCollectLock(draft.newFlags, capability, metricsAvailableOf($.queries)) !== null) return {}
		const flag = CAPABILITIES[capability].flag
		return { newFlags: { ...draft.newFlags, [flag]: !draft.newFlags[flag] }, createError: null }
	})

/** Go live's setup step, timed from `nowMs`, with the report on record so a newer run tells itself apart. */
export const setupOpened = (
	configure: GcpConfigure,
	connector: V2GcpConnector,
	nowMs: number,
): GcpConfigure => ({
	...configure,
	id: connector.id,
	opened: { at: nowMs, rerun: false, seen: connector.setup_reported_at },
	isScriptExpanded: false,
	sinkExisted: connector.applied_logs_enabled === true,
	manualOpen: null,
	isManualTouched: false,
	isPromptShown: false,
	promptCopied: null,
	isConfirmingRemoval: false,
})

type UpdateRecord = Extract<Impl["update"], { readonly ClickedRetry: unknown }>

export const gcpFlowUpdate: Pick<
	UpdateRecord,
	| "PickedScopeType"
	| "ChangedScopeField"
	| "FocusedScopeField"
	| "BlurredScopeField"
	| "SubmittedCreate"
	| "CompletedCreate"
	| "ReportedFlow"
> = {
	// A new kind of scope: the two kinds of ID never carry over, so the field starts over.
	PickedScopeType: ($, { value }) =>
		withDraft($, (draft) =>
			Option.match(
				Arr.findFirst(
					SCOPE_TYPES,
					(scopeType) => scopeType === value && scopeType !== draft.scopeType,
				),
				{
					onNone: () => ({}),
					onSome: (scopeType) => ({ scopeType, scopeId: Field.init(), createError: null }),
				},
			),
		),
	// An edit clears a refused create's message.
	ChangedScopeField: ($, { field, value }) =>
		withDraft($, (draft) => ({ [field]: Field.changedValue(draft[field], value), createError: null })),
	FocusedScopeField: ($, { field }) =>
		withDraft($, (draft) => ({ [field]: Field.focusedControl(draft[field]) })),
	BlurredScopeField: ($, { field }) =>
		withDraft($, (draft) => ({ [field]: Field.blurredControl(draft[field]) })),
	SubmittedCreate: ($) => {
		const draft = $.model.draft
		if (draft === null || draft.isCreating || draft.created !== null || !canManageOf($.props)) return $
		return Option.match(createRequestOf(draft), {
			onNone: () => $,
			onSome: (request) =>
				withDraft($, () => ({ isCreating: true, createError: null })).run(
					CreateGcpConnector.make({ request }).pipe(
						Command.match({
							onSuccess: (connector) => Msg.CompletedCreate({ connector, failure: null }),
							onFailure: (failure) => Msg.CompletedCreate({ connector: null, failure }),
						}),
					),
				),
		})
	},
	// A refused scope keeps its message on screen; a created one opens Go live's setup.
	CompletedCreate: ($, { connector, failure }) => {
		if (connector === null)
			return withDraft($, () => ({
				isCreating: false,
				createError:
					failure === null || isUnexpectedError(failure)
						? "Couldn't connect. Try again."
						: failure.message,
			}))
		const draft = $.model.draft
		const configure = $.model.configure
		if (draft === null) return $
		return $.evolve({
			draft: { ...draft, isCreating: false, created: connector },
			configure: configure === null ? null : setupOpened(configure, connector, nowOf($)),
		}).emit(ProviderCardEvents.WroteSource())
	},
	ReportedFlow: ($, { spec }) => $.emit(ProviderCardEvents.ReportedFlow({ spec })),
}
