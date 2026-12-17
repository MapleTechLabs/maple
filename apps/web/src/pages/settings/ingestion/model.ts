// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Ingestion tab's props, model and messages, and the reads its views share. */
import { UiSchema } from "effect/ui"
import {
	AttributeMappingPublicId,
	RecommendationPublicId,
	V2AttributeMapping,
	V2IngestRule,
	V2IngestRuleStats,
	V2IngestRuleSuggestions,
	V2Recommendation,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isOwnService } from "../../../kit/own-services"
import type { QuickStartState } from "../../onboarding/model/quick-start-state"
import { TestTrace } from "../../onboarding/quick-start/model"
import type { IngestKeyPair, OverviewRow } from "../../../queries/settings-ingestion"

export const IngestionTabProps = Schema.Struct({
	orgId: Schema.String,
	/** The quick-start storage key's org: the org id in Clerk mode, `default` self-hosted. */
	orgKey: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	timeZone: Schema.String,
	pinnedNamespace: Schema.NullOr(Schema.String),
	/** Hosted Maple (Clerk auth), not a self-hosted install: PrivateLink is on offer. */
	isHosted: Schema.Boolean,
	/** Preselected framework from `?framework=` deep link. */
	initialFramework: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** Preselected setup tab (`install` | `instrument` | `agent`) from `?setupTab=` deep link. */
	initialSetupTab: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type IngestionTabProps = typeof IngestionTabProps.Type

/** The org's ingest key pair: `public` for browser SDKs, `private` for servers. */
export const IngestKeyKind = Schema.Literals(["public", "private"])
export type IngestKeyKind = typeof IngestKeyKind.Type

export const RecommendationTab = Schema.Literals(["open", "closed"])
export type RecommendationTab = typeof RecommendationTab.Type

export const RecommendationAction = Schema.Literals(["apply", "dismiss", "reopen"])
export type RecommendationAction = typeof RecommendationAction.Type

const RuleId = V2IngestRule.fields.id

/** One opening of the add / edit mapping dialog: a new key per opening starts the form afresh. */
export const MappingOpening = Schema.Struct({
	opening: Schema.Finite,
	editing: Schema.NullOr(V2AttributeMapping),
})
export type MappingOpening = typeof MappingOpening.Type

export const IngestionTabModel = Schema.Struct({
	revealedKeys: Schema.Array(IngestKeyKind),
	rollType: IngestKeyKind,
	isRollOpen: Schema.Boolean,
	isRolling: Schema.Boolean,
	isSetupExpanded: Schema.Boolean,
	/** The quick-start framework picked here, `null` while the stored one (or the default) stands. */
	framework: Schema.NullOr(Schema.String),
	setupTab: Schema.String,
	packageTab: Schema.String,
	testTrace: TestTrace,
	isChecklistReset: Schema.Boolean,
	recommendationTab: RecommendationTab,
	/** Rows with an apply, dismiss or reopen in flight. */
	pendingRecommendations: Schema.Array(Schema.String),
	/** Mapping rows with a toggle in flight. */
	pendingMappings: Schema.Array(Schema.String),
	mappingDialog: Schema.NullOr(MappingOpening),
	isMappingOpen: Schema.Boolean,
	deletingMapping: Schema.NullOr(V2AttributeMapping),
	isMappingDeleteOpen: Schema.Boolean,
	isDeletingMapping: Schema.Boolean,
	/** Rule rows with a toggle in flight. */
	pendingRules: Schema.Array(Schema.String),
	isMovingRules: Schema.Boolean,
	deletingRule: Schema.NullOr(V2IngestRule),
	isRuleDeleteOpen: Schema.Boolean,
	isDeletingRule: Schema.Boolean,
})
export type IngestionTabModel = typeof IngestionTabModel.Type

export const INGESTION_TAB_ENTRY: IngestionTabModel = {
	revealedKeys: [],
	rollType: "public",
	isRollOpen: false,
	isRolling: false,
	isSetupExpanded: false,
	framework: null,
	setupTab: "install",
	packageTab: "npm",
	testTrace: { _tag: "Idle" },
	isChecklistReset: false,
	recommendationTab: "open",
	pendingRecommendations: [],
	pendingMappings: [],
	mappingDialog: null,
	isMappingOpen: false,
	deletingMapping: null,
	isMappingDeleteOpen: false,
	isDeletingMapping: false,
	pendingRules: [],
	isMovingRules: false,
	deletingRule: null,
	isRuleDeleteOpen: false,
	isDeletingRule: false,
}

const failed = { error: Schema.String }

export const IngestionTabMessage = UiSchema.TaggedEnum({
	TickedPoll: {},
	ClickedRetryIngestKeys: {},
	ClickedRetryMappings: {},
	ClickedRetryRules: {},
	ToggledKeyReveal: { kind: IngestKeyKind },
	ClickedRegenerateKey: { kind: IngestKeyKind },
	ClosedRoll: {},
	ClickedConfirmRoll: {},
	RolledKey: { kind: IngestKeyKind },
	FailedRoll: failed,
	ClickedShowSetup: {},
	ClickedFramework: { framework: Schema.String },
	SavedFramework: {},
	PickedSetupTab: { value: Schema.String },
	PickedPackageTab: { value: Schema.String },
	ClickedSendTestTrace: { apiKey: Schema.String },
	SucceededSendTestTrace: {},
	FailedSendTestTrace: { message: Schema.String },
	ClickedResetOverviewChecklist: {},
	ResetOverviewChecklist: {},
	ClickedRecommendationTab: { tab: RecommendationTab },
	ClickedApplyRecommendation: { id: RecommendationPublicId },
	ClickedDismissRecommendation: { id: RecommendationPublicId },
	ClickedReopenRecommendation: { id: RecommendationPublicId },
	CompletedRecommendationAction: {
		id: RecommendationPublicId,
		action: RecommendationAction,
		label: Schema.String,
	},
	FailedRecommendationAction: {
		id: RecommendationPublicId,
		action: RecommendationAction,
		error: Schema.String,
	},
	ClickedAddMapping: {},
	PickedMappingAction: { id: AttributeMappingPublicId, value: Schema.String },
	ToggledMapping: { id: AttributeMappingPublicId },
	ToggledMappingDone: { id: AttributeMappingPublicId },
	FailedToggleMapping: { id: AttributeMappingPublicId, error: Schema.String },
	SavedMapping: { isCreate: Schema.Boolean },
	ClosedMappingDialog: {},
	ClosedMappingDelete: {},
	ClickedConfirmMappingDelete: {},
	DeletedMapping: {},
	FailedDeleteMapping: failed,
	ToggledRule: { id: RuleId },
	ToggledRuleDone: { id: RuleId },
	FailedToggleRule: { id: RuleId, error: Schema.String },
	PickedRuleAction: { id: RuleId, value: Schema.String },
	MovedRules: {},
	FailedMoveRules: failed,
	ClosedRuleDelete: {},
	ClickedConfirmRuleDelete: {},
	DeletedRule: {},
	FailedDeleteRule: failed,
})
export type IngestionTabMessage = typeof IngestionTabMessage.Type

export type IngestionQueries = Readonly<{
	overview: AsyncResult.AsyncResult<ReadonlyArray<OverviewRow>, LoadFailure>
	keys: AsyncResult.AsyncResult<IngestKeyPair, LoadFailure>
	recommendations: AsyncResult.AsyncResult<ReadonlyArray<V2Recommendation>, LoadFailure>
	mappings: AsyncResult.AsyncResult<ReadonlyArray<V2AttributeMapping>, LoadFailure>
	rules: AsyncResult.AsyncResult<ReadonlyArray<V2IngestRule>, LoadFailure>
	stats: AsyncResult.AsyncResult<V2IngestRuleStats, LoadFailure>
	suggestions: AsyncResult.AsyncResult<V2IngestRuleSuggestions, LoadFailure>
	quickStart: AsyncResult.AsyncResult<QuickStartState>
}>

export type IngestionCtx = Readonly<{
	model: IngestionTabModel
	props: IngestionTabProps
	queries: IngestionQueries
}>

type Grants = Pick<IngestionTabProps, "grants">
/** The ingest key pair shows (`ingest_keys:view`). */
export const canViewKeys = (props: Grants): boolean => Policy.can(props.grants, "ingest_keys:view")
/** At least the public ingest key shows (`ingest_keys:view_public` or `ingest_keys:view`). */
export const canViewPublicKey = (props: Grants): boolean =>
	canViewKeys(props) || Policy.can(props.grants, "ingest_keys:view_public")
/** The pair can be regenerated (`ingest_keys:roll`). */
export const canRollKeys = (props: Grants): boolean => Policy.can(props.grants, "ingest_keys:roll")
/** Ingest rules can be added, edited and removed (`ingest_rules:manage`). */
export const canManageRules = (props: Grants): boolean => Policy.can(props.grants, "ingest_rules:manage")
/** Attribute mappings, and the rename recommendations that create them (`attribute_mappings:manage`). */
export const canManageMappings = (props: Grants): boolean =>
	Policy.can(props.grants, "attribute_mappings:manage")

/** The framework the setup guide shows: picked here, else stored by the quick start, else Node.js. */
export const frameworkOf = (ctx: Pick<IngestionCtx, "model" | "queries">): string =>
	ctx.model.framework ??
	(AsyncResult.isSuccess(ctx.queries.quickStart) ? ctx.queries.quickStart.value.selectedFramework : null) ??
	"nodejs"

/** A read's failure, `null` while it loads or once it has data. */
export const failureOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): E | null =>
	AsyncResult.isFailure(result) ? Option.getOrNull(AsyncResult.error(result)) : null

/** The overview's rows for the org's own services (no demo or test-trace ones), none until it loads. */
export const ownServiceRows = (
	overview: AsyncResult.AsyncResult<ReadonlyArray<OverviewRow>, LoadFailure>,
): ReadonlyArray<OverviewRow> =>
	AsyncResult.isSuccess(overview) ? Arr.filter(overview.value, (row) => isOwnService(row.serviceName)) : []
