// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The add-source dialog's Google Cloud step: a connection whose read-only account queries the org's
 * Cloud Billing export to BigQuery, the export table's id, and the grants that let it.
 */
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { GcpCostAddRequest, type GcpCostConnector, type GcpCostStatus } from "@maple/domain/http"
import { GcpConnectorId } from "@maple/primitives"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { MapleInternalApiClient } from "../../../../../platform/api-clients"
import { CodeBlock } from "../../../../kit/CodeBlock"
import { ReadGcpCostStatus } from "../../../../queries/cost-page"
import { GCP_EXPORT_DOCS_HREF, gcpConnectorOf, gcpGrantCommands } from "../../shared/gcp-export"
import { COST_PROVIDERS } from "../../shared/providers"
import {
	AddSourceFrame,
	CONNECT_GCP_HREF,
	ConnectionStep,
	type ConnectionStepAction,
	GCP_INTEGRATION_HREF,
	ProviderMark,
	StepEvents,
	StepNote,
	StepPropsFields,
} from "./parts"

const Msg = UiSchema.TaggedEnum({
	ClickedRetry: {},
	PickedConnector: { connectorId: GcpConnectorId },
	ChangedTable: { value: Schema.String },
	FocusedTable: {},
	BlurredTable: {},
	Submitted: {},
	ClickedBack: {},
	RequestedClose: {},
	SucceededAdd: { title: Schema.String, description: Schema.String },
	FailedAdd: { message: Schema.String },
})
type Msg = typeof Msg.Type

/** Saves a billing export as a cost source, read through the connection named. */
export class AddGcpCostSource extends Command.Service<AddGcpCostSource>()("cost/AddGcpSource", {
	args: { connectorId: GcpConnectorId, tableRef: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ connectorId, tableRef }) =>
					client.gcpCost.add({ payload: new GcpCostAddRequest({ connectorId, tableRef }) }).pipe(
						Effect.match({
							onSuccess: ({ export: source, created }) =>
								created
									? Msg.SucceededAdd({
											title: "Google Cloud added",
											description: `The first sync of billing account ${source.billingAccountId} runs within a few minutes.`,
										})
									: Msg.SucceededAdd({
											title: "Already added",
											description: `Maple reads ${source.tableRef} already.`,
										}),
							onFailure: (raw) =>
								Msg.FailedAdd({ message: failureMessage(toLoadFailure(raw)) }),
						}),
					),
		),
	)
}

export const GcpStepDef = Html.component({
	name: "CostGcpStep",
	props: Schema.Struct(StepPropsFields),
	model: Schema.Struct({
		read: Schema.Number,
		/** The connection the export is read through; the first that can be, until one is picked. */
		connectorId: Schema.NullOr(GcpConnectorId),
		table: Field.Model,
		/** Why the last add was refused, shown under the field until the id changes. */
		error: Schema.NullOr(Schema.String),
		isSaving: Schema.Boolean,
	}),
	message: Msg,
	events: StepEvents,
	queries: {
		status: {
			query: ReadGcpCostStatus,
			args: ({ props, model }) => ({ orgId: props.orgId, opening: props.opening * 1000 + model.read }),
		},
	},
})

type H = Html.H<Msg>
type StepModel = Parameters<Parameters<typeof GcpStepDef.view>[0]>[1]

const TABLE_IDS: Field.FieldIds = {
	control: "cost-gcp-table",
	label: "cost-gcp-table-label",
	error: "cost-gcp-table-error",
	description: "cost-gcp-table-description",
}

/** A connection as the step lists it: the scope it reads, and whether its reader can be used. */
const ConnectorRow = (h: H, connector: GcpCostConnector, isSelected: boolean, isOnly: boolean) => {
	const row = {
		leading: ProviderMark(h, COST_PROVIDERS.gcp),
		title: connector.scopeId,
		meta: connector.metricsEnabled
			? `${Str.capitalize(connector.scopeType)} · queries run in ${connector.projectId}`
			: "Turn on Metrics and resources for this connection first",
		wrapMeta: true,
		selected: isSelected,
	}
	// One connection is the choice already; one without a reader cannot be picked.
	return isOnly || !connector.metricsEnabled
		? ListRow(h, row)
		: ListRow(h, {
				...row,
				as: "button",
				trailing: isSelected ? Icon(h, "CheckIcon", { size: 14 }) : undefined,
			}).on("click", Msg.PickedConnector({ connectorId: connector.id }))
}

const TableField = (h: H, model: StepModel) => {
	const state = Field.stateOf(model.table, model.error !== null)
	return Field.Field(h, { state }).children(
		Field.FieldLabel(h, { ids: TABLE_IDS, state }).children("Billing export table"),
		Field.FieldInput(h, { ids: TABLE_IDS, state })
			// Disabled as the Foldkit form disabled it: the attribute alone, no `data-disabled`.
			.disabled(model.isSaving)
			.attrs({
				autocomplete: "off",
				spellcheck: "false",
				placeholder: "billing-project.billing_export.gcp_billing_export_resource_v1_…",
			})
			.value(model.table.value)
			.on("input", ({ value }) => Msg.ChangedTable({ value }))
			.on("focus", Msg.FocusedTable())
			.on("blur", Msg.BlurredTable()),
		model.error !== null &&
			Field.FieldError(h, { ids: TABLE_IDS, state }).attr("role", "alert").children(model.error),
		Field.FieldDescription(h, { ids: TABLE_IDS, state }).children(
			"The table's ID from BigQuery. The detailed export names each resource; the standard one works too. ",
			TextLink(h, { href: GCP_EXPORT_DOCS_HREF, tone: "inherit", className: "underline" })
				.attrs({ target: "_blank", rel: "noreferrer" })
				.children("Set up the export"),
		),
	)
}

/** The step's body: the connection to read through, the table, and the grants to run once. */
const content = (h: H, model: StepModel, status: GcpCostStatus) => {
	if (!Arr.isReadonlyArrayNonEmpty(status.connectors)) {
		return [
			StepNote(h, "sm").children(
				"No Google Cloud project is connected yet. Connect one with Metrics and resources on, then add its billing export here.",
			),
		]
	}
	const chosen = gcpConnectorOf(status, model.connectorId)
	const isOnly = status.connectors.length === 1
	return [
		VStack(h, { gap: "0" }).children(
			Arr.map(status.connectors, (connector) =>
				ConnectorRow(
					h,
					connector,
					Option.exists(chosen, (picked) => picked.id === connector.id),
					isOnly,
				),
			),
		),
		...Option.match(chosen, {
			onNone: () => [
				StepNote(h).children(
					"Maple reads the export as the connection's read-only service account, which exists while Metrics and resources is on. ",
					TextLink(h, {
						href: GCP_INTEGRATION_HREF,
						tone: "inherit",
						className: "underline",
					}).children("Open the Google Cloud connection"),
				),
			],
			onSome: (connector) => [
				TableField(h, model),
				VStack(h, { gap: "2" }).children(
					StepNote(h).children(
						"Run once in Cloud Shell: the connection's read-only account may then query the export table, and nothing else in its dataset. Each sync's query is billed to ",
						connector.projectId,
						".",
					),
					CodeBlock(h, {
						code: gcpGrantCommands(connector, model.table.value),
						language: "Cloud Shell",
						lang: "bash",
						copyKey: "gcp-grant-commands",
					}),
				),
				Arr.isReadonlyArrayNonEmpty(status.exports) &&
					StepNote(h).children(
						`Billing accounts already added: ${Arr.join(
							Arr.map(status.exports, (exp) => exp.billingAccountId),
							", ",
						)}.`,
					),
			],
		}),
	]
}

const primary = (model: StepModel, status: GcpCostStatus): ConnectionStepAction<Msg> | null => {
	if (!Arr.isReadonlyArrayNonEmpty(status.connectors)) {
		return { label: "Connect Google Cloud", href: CONNECT_GCP_HREF }
	}
	if (Option.isNone(gcpConnectorOf(status, model.connectorId))) {
		return { label: "Open the Google Cloud connection", href: GCP_INTEGRATION_HREF }
	}
	return {
		label: "Add source",
		onClick: Msg.Submitted(),
		isLoading: model.isSaving,
		isDisabled: Str.trim(model.table.value) === "",
	}
}

/** The GcpStep init, update and view; tests make it again over a seeded Model. */
export const gcpStepImpl: Parameters<typeof GcpStepDef.make>[0] = {
	init: ($) => $.set({ read: 0, connectorId: null, table: Field.init(), error: null, isSaving: false }),
	update: {
		ClickedRetry: ($) => $.evolve({ read: $.model.read + 1 }),
		PickedConnector: ($, { connectorId }) => $.evolve({ connectorId }),
		ChangedTable: ($, { value }) =>
			$.model.isSaving
				? $.model
				: $.evolve({ table: Field.changedValue($.model.table, value), error: null }),
		FocusedTable: ($) => $.evolve({ table: Field.focusedControl($.model.table) }),
		BlurredTable: ($) => $.evolve({ table: Field.blurredControl($.model.table) }),
		ClickedBack: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.ClickedBack())),
		RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(StepEvents.RequestedClose())),
		// The add names the connection on show; the API checks the table id and the connection again.
		Submitted: ($) => {
			const tableRef = Str.trim($.model.table.value)
			const status = $.queries.status
			const connector =
				status._tag === "Success" ? gcpConnectorOf(status.value, $.model.connectorId) : Option.none()
			return $.model.isSaving || tableRef === "" || Option.isNone(connector)
				? $.model
				: $.evolve({ isSaving: true, error: null })
						.run(AddGcpCostSource.make({ connectorId: connector.value.id, tableRef }))
						.emit(StepEvents.ChangedSaving({ isSaving: true }))
		},
		SucceededAdd: ($, { title, description }) =>
			$.evolve({ isSaving: false })
				.emit(StepEvents.ChangedSaving({ isSaving: false }))
				.emit(StepEvents.Added({ title, description })),
		// A refused add keeps the reason under the field, and reads the connections again: one deleted
		// or switched off since is no longer offered.
		FailedAdd: ($, { message }) =>
			$.evolve({ isSaving: false, error: message, read: $.model.read + 1 }).emit(
				StepEvents.ChangedSaving({ isSaving: false }),
			),
	},
	view: (h, model) =>
		AddSourceFrame(h, {
			open: h.props.open,
			onClose: Msg.RequestedClose(),
			content: () =>
				ConnectionStep(h, {
					title: "Add Google Cloud",
					trail: "Google Cloud",
					description:
						"Google has no API for cost: Maple reads your Cloud Billing export to BigQuery each day, by project, service, SKU, region and resource, credits apart.",
					read: h.queries.status,
					readingLabel: "Reading your Google Cloud connections",
					onRetry: Msg.ClickedRetry(),
					content: (status) => content(h, model, status),
					primary: (status) => primary(model, status),
					onBack: Msg.ClickedBack(),
					isBusy: model.isSaving,
				}),
		}),
}

export const GcpStepNoDeps = GcpStepDef.make(gcpStepImpl)

export const GcpStep = GcpStepNoDeps.pipe(
	Component.provide([ReadGcpCostStatus.layer, AddGcpCostSource.layer]),
)
