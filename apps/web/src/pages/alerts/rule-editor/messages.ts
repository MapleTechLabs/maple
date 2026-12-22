/** The rule editor's messages, and the writes and one-off reads that answer with them. */
import { AlertDestinationId, AlertRuleId, AnomalySignalType } from "@maple/domain/http"
import { V2AlertRuleCreateParams, V2AlertRuleTestParams, V2ChatConnector } from "@maple/domain/http/v2"
import { Command, Component, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Number as Num, Clock, Effect, Exit, Layer, Schema, String as Str } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { HttpClientError } from "effect/http"
import { trackProduct } from "../../../data/analytics"
import { RuleCard, Tier } from "./form"
import { SignalKind, TextField } from "./form"
import { DryRun } from "./form"
import * as ChatConnect from "../model/shared/chat-connect"
import { testSendFailureMessage } from "../model/shared/delivery-failure"
import { QueryChange } from "../../../kit/query-builder/change"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { AlertRulesSnapshotTag } from "../../../queries/alerts-snapshot"
import { EscalationChainsTag } from "../../../queries/escalation"

const Failure = Schema.Struct({ title: Schema.String, message: Schema.String })
export type Failure = typeof Failure.Type

export const RuleEditorMessage = UiSchema.TaggedEnum({
	GeneratedDraftId: { id: Schema.String },
	ReadClock: { nowMs: Schema.Number },
	/** A list the draft may wait on answered (rules, destinations, the widget's dashboard). */
	AnsweredReads: {},
	/** The draft's preview answered: a timing that lands too slow opens "Alert when". */
	AnsweredPreview: {},
	ClickedReloadPage: {},
	BlockedNavigation: { url: Schema.String },
	RequestedCloseLeaveDialog: {},
	ClickedDiscard: {},
	/** The preview's lookback picked; the clock is read again to resolve it. */
	PickedPreviewPreset: { preset: Schema.String },
	ClickedSignalKind: { kind: SignalKind },
	PickedSignal: { value: Schema.String },
	PickedSeverity: { value: Schema.String },
	ClickedOpenInBuilder: {},
	ToggledAnomalySignal: { signal: AnomalySignalType },
	ChangedQuery: { change: QueryChange },
	PickedMetric: { value: Schema.String },
	ChangedMetricSearch: { search: Schema.String },
	/** One of the form's selects picked a value (kind, comparator, interval, breach mode, chain, reducer). */
	PickedSelect: { id: Schema.String, value: Schema.String },
	ChangedChips: { id: Schema.String, selected: Schema.Array(Schema.String) },
	ChangedField: { field: TextField, value: Schema.String },
	ChangedEscalationField: { field: Schema.Literals(["threshold", "recoveryValue"]), value: Schema.String },
	ClickedAddCriticalTier: {},
	ClickedRemoveCriticalTier: {},
	ToggledAlertOnNoData: {},
	ClickedUseInterval: { minutes: Schema.String },
	ClickedDryRun: {},
	ClickedSendTest: {},
	CompletedTest: {
		isSending: Schema.Boolean,
		key: Schema.String,
		result: Schema.Result(DryRun, Failure),
	},
	ClickedSave: {},
	CompletedSave: { result: Schema.Result(Schema.Void, Failure) },
	ClickedShowTemplates: {},
	ClosedTemplates: {},
	ClickedTemplate: { id: Schema.String },
	ClickedStartBlank: {},
	ClickedSuggestName: {},
	ChangedTagDraft: { value: Schema.String },
	PressedTagKey: { key: Schema.String },
	BlurredTagInput: {},
	ClickedRemoveTag: { tag: Schema.String },
	ClickedAddNotes: {},
	ClickedExpandCard: { card: RuleCard },
	ClickedCollapseCard: { card: RuleCard },
	BlurredField: { id: Schema.String },
	ClickedIssue: { issue: Schema.String },
	ToggledSqlCollapsed: {},
	ClickedSqlToken: { token: Schema.String },
	CompletedInsertSqlToken: { sql: Schema.String, caret: Schema.Number },
	ToggledMessageTemplate: {},
	ClickedTemplateVariable: { key: Schema.String },
	/** A tier's Add destination menu picked an entry (`existing:<id>`, `type:<t>`, `chat:…`, `connect:…`). */
	PickedDestinationEntry: { tier: Tier, value: Schema.String },
	ClickedRemoveDestination: { tier: Tier, id: AlertDestinationId },
	ClosedDestinationDialog: {},
	CreatedDestination: { id: AlertDestinationId },
	DestinationToast: {
		type: Schema.Literals(["success", "error", "info"]),
		title: Schema.String,
		description: Schema.String,
	},
	GotChatConnect: { message: ChatConnect.Message },
	AnsweredConnectors: { connectors: Schema.Array(V2ChatConnector) },
	ReturnedToTab: {},
	/** The org's escalation chains could not be read: read them again. */
	ClickedRetryChains: {},
	/** The org's alert flows could not be read: read them again. */
	ClickedRetryRoutingFlows: {},
	FailedLoadProviderLogo: { type: Schema.String },
	GotChartMessage: { message: Chart.Message },
})
export type RuleEditorMessage = typeof RuleEditorMessage.Type
const Msg = RuleEditorMessage

/** The id a fresh query draft takes, read once on entry. */
export class GenerateDraftId extends Command.Service<GenerateDraftId>()("ruleEditor/GenerateDraftId", {
	success: RuleEditorMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(SecureRandom.SecureRandom),
			(random) => () => Effect.map(random.uuidV4(), (id) => Msg.GeneratedDraftId({ id })),
		),
	).pipe(Layer.provide(SecureRandom.layerWebCrypto))
}

export const ReadClock = Command.make("ruleEditor/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
)

/** A live query past its recovery has no other retry. */
export const ReloadPage = Command.make("ruleEditor/ReloadPage", {}, () =>
	Effect.sync(() => {
		window.location.reload()
		return Component.noop
	}),
)

/** Focuses an element by id once painted: a card's heading, its summary button, or a field. */
export const FocusById = Command.make("ruleEditor/FocusById", { args: { id: Schema.String } }, ({ id }) =>
	Effect.callback<typeof Component.noop>((resume) => {
		const focus = () => {
			const element = document.getElementById(id)
			if (element instanceof HTMLElement) element.focus()
			resume(Effect.succeed(Component.noop))
		}
		// Two frames: the first renders the opened card, the second finds its controls.
		const handle = requestAnimationFrame(() => requestAnimationFrame(focus))
		return Effect.sync(() => cancelAnimationFrame(handle))
	}),
)

/** The token at the caret (replacing a selection), read off the textarea. */
export const InsertSqlToken = Command.make(
	"ruleEditor/InsertSqlToken",
	{ args: { id: Schema.String, sql: Schema.String, token: Schema.String } },
	({ id, sql, token }) =>
		Effect.sync(() => {
			const element = document.getElementById(id)
			const textarea = element instanceof HTMLTextAreaElement ? element : null
			const start = textarea?.selectionStart ?? sql.length
			const end = textarea?.selectionEnd ?? start
			return Msg.CompletedInsertSqlToken({
				sql: `${Str.slice(0, start)(sql)}${token}${Str.slice(end)(sql)}`,
				caret: Num.sum(start, token.length),
			})
		}),
)

/** The caret after the inserted token, once the textarea holds it. */
export const FocusSqlCaret = Command.make(
	"ruleEditor/FocusSqlCaret",
	{ args: { id: Schema.String, caret: Schema.Number } },
	({ id, caret }) =>
		Effect.sync(() => {
			const element = document.getElementById(id)
			if (element instanceof HTMLTextAreaElement) {
				element.focus()
				element.setSelectionRange(caret, caret)
			}
			return Component.noop
		}),
)

/** Transport and decode failures are defects, which the toast reads as unexpected. */
const failureOf = (error: unknown): Failure => {
	const isDefect = Schema.isSchemaError(error) || HttpClientError.isHttpClientError(error)
	const body = displayError(isDefect ? Exit.die(error) : Exit.fail(error))
	return { title: body.title, message: testSendFailureMessage(body) }
}

/** Dry run evaluates once; Send test also notifies. */
export class RunRuleTest extends Command.Service<RunRuleTest>()("ruleEditor/RunTest", {
	args: { key: Schema.String, payload: V2AlertRuleTestParams },
	success: RuleEditorMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ key, payload }) =>
					client.alertRules.test({ payload }).pipe(
						Effect.mapBoth({
							onSuccess: (answer) => ({ key, status: answer.status, value: answer.value }),
							onFailure: failureOf,
						}),
						Effect.result,
						Effect.map((result) =>
							Msg.CompletedTest({ isSending: payload.send_notification === true, key, result }),
						),
					),
		),
	)
}

/** Create, or update the rule being edited. */
export class SaveRule extends Command.Service<SaveRule>()("ruleEditor/Save", {
	args: { ruleId: Schema.NullOr(AlertRuleId), payload: V2AlertRuleCreateParams },
	success: RuleEditorMessage,
	invalidates: () => [AlertRulesSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ ruleId, payload }) =>
					(ruleId === null
						? Effect.asVoid(client.alertRules.create({ payload }))
						: Effect.asVoid(client.alertRules.update({ params: { id: ruleId }, payload }))
					).pipe(
						Effect.mapError(failureOf),
						Effect.result,
						Effect.map((result) => Msg.CompletedSave({ result })),
					),
		),
	)
}

/** `trackProduct("alert_rule_created")`, handed to the session SDK. */
export const TrackRuleCreated = Command.make(
	"ruleEditor/TrackRuleCreated",
	{ args: { signal: Schema.String } },
	({ signal }) => Effect.as(trackProduct("alert_rule_created", { signal }), Component.noop),
)

/** Back on the tab: a chain made from "Create a chain" (a new tab) can now be picked. */
export class RefreshEditorChains extends Command.Service<RefreshEditorChains>()("ruleEditor/RefreshChains", {
	invalidates: () => [EscalationChainsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The writes and reloads the page sends, as layers. */
export const ruleEditorWriteLayers = [
	GenerateDraftId.layer,
	RunRuleTest.layer,
	SaveRule.layer,
	RefreshEditorChains.layer,
] as const
