// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every add-source step draws: its trail, a connection's read, the provider mark, its events. */
import { UiSchema, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	type DialogParts,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../../../route"
import type { CostProviderEntry } from "../../shared/providers"

export const ADD_DIALOG_ID = "cost-add-source"

/** What a step tells the dialog: go back, a save started or ended, or the source is in. */
export const StepEvents = UiSchema.TaggedEnum({
	ClickedBack: {},
	/** Escape, the close icon, a press outside, Close or a replace's Cancel. */
	RequestedClose: {},
	ChangedSaving: { isSaving: Schema.Boolean },
	Added: { title: Schema.String, description: Schema.String },
})
export type StepEvents = typeof StepEvents.Type

/** A step's props: the org, which opening of the step this is, and the org's sources. */
export const StepPropsFields = {
	orgId: Schema.String,
	/** The page holds the dialog's `open`; the step draws it. */
	open: Schema.Boolean,
	/** Bumped each time the step opens: its connection is read again. */
	opening: Schema.Number,
}

export const CONNECT_AWS_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "aws" } }))
/** Where an AWS connection and its Cost module are changed. */
export const AWS_INTEGRATION_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "aws" } }))
export const CONNECT_GITHUB_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "github" } }))
export const CONNECT_VERCEL_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "vercel" } }))
/** Where the Vercel connection's token is replaced. */
export const VERCEL_INTEGRATION_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "vercel" } }))
export const CONNECT_PLANETSCALE_HREF = hrefOf(
	AppRoute.SourcesNew({ search: { integration: "planetscale" } }),
)
/** Where the PlanetScale connection is managed, and authorized again. */
export const PLANETSCALE_INTEGRATION_HREF = hrefOf(
	AppRoute.Integrations({ search: { integration: "planetscale" } }),
)
export const CONNECT_GCP_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } }))
/** Where a GCP connection's Metrics and resources switch is turned on. */
export const GCP_INTEGRATION_HREF = hrefOf(AppRoute.Integrations({ search: { integration: "gcp" } }))

/**
 * The add-source dialog around a step's content. Each step draws it (one root per component), under
 * the same id, so moving between steps keeps the dialog's markup; `dialog.close` is for Close.
 */
export const AddSourceFrame = <M>(
	h: Html.H<M>,
	options: Readonly<{
		open: boolean
		onClose: M
		/** The providers take two cards a row; every later step is a narrow form. */
		isWide?: boolean | undefined
		content: (dialog: DialogParts) => View.Children<M, never>
	}>,
) =>
	Dialog(h, {
		key: ADD_DIALOG_ID,
		props: { id: ADD_DIALOG_ID, kind: "dialog", open: options.open, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: options.isWide === true ? "sm:max-w-2xl" : "",
				hasDescription: true,
			})?.children(options.content(dialog)) ?? h.text(""),
	})

/** The add-source dialog's progress: the provider picked (null on the picker), then connecting it. */
export const AddTrail = <M>(h: Html.H<M>, provider: string | null) =>
	AnswerTrail(h, {
		label: "Add source progress",
		steps:
			provider === null
				? [
						{ label: "Provider", state: "current" },
						{ label: "Connect", state: "next" },
					]
				: [
						// Not a button: the dialog's first focus belongs to its field, and Back is in the footer.
						{ label: "Provider", state: "done", answer: provider },
						{ label: "Connect", state: "current" },
					],
	})

/** A provider's mark, as the dialog's rows lead with it. */
export const ProviderMark = <M>(h: Html.H<M>, provider: CostProviderEntry) =>
	Icon(h, provider.icon, { size: 18, className: cn("shrink-0", provider.iconClassName) })

/** The prose under a step's rows. */
export const StepNote = <M>(h: Html.H<M>, size: "xs" | "sm" = "xs") =>
	Typography(h, { size, tone: "muted", as: "p", className: "font-prose" })

/** A warning or a refusal in a step, its text (and a link) as the description's column. */
export const StepAlert = <M>(h: Html.H<M>, variant: "warn" | "crit", children: View.Children<M, never>) =>
	Alert(h, { variant, size: "sm" }).children(AlertDescription(h).children(children))

/**
 * A connection step's primary action: a link to where the connection is made or fixed, or a click
 * that acts on the connection the step read.
 */
export type ConnectionStepAction<M> =
	| Readonly<{ label: string; href: string }>
	| Readonly<{ label: string; onClick: M; isLoading?: boolean; isDisabled?: boolean }>

const ActionButton = <M>(h: Html.H<M>, action: ConnectionStepAction<M>) =>
	"href" in action
		? LinkButton(h, { href: action.href }, [action.label])
		: Button(h, { isLoading: action.isLoading ?? false, isDisabled: action.isDisabled ?? false }, [
				action.label,
			]).on("click", action.onClick)

const failureOf = <A>(read: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(read, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => (AsyncResult.isWaiting(read) ? null : failure),
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** The read's answer, once it is in and not being read again. */
const dataOf = <A>(read: AsyncResult.AsyncResult<A, LoadFailure>): A | null =>
	AsyncResult.isSuccess(read) && !read.waiting ? read.value : null

/**
 * A step that works from a connection the org already has, as the dialog's content: its title,
 * the read of the connection (a reading line, a failure with Try again, or what the step makes of
 * the answer) and a footer of Back beside the primary action.
 */
export const ConnectionStep = <M, A>(
	h: Html.H<M>,
	options: Readonly<{
		title: string
		description: string
		trail: string
		read: AsyncResult.AsyncResult<A, LoadFailure>
		/** What the step says while the read is out: "Reading the Vercel connection". */
		readingLabel: string
		onRetry: M
		content: (data: A) => View.Children<M, never>
		/** The way on from what was read, or null when there is nothing to do but go back. */
		primary: (data: A) => ConnectionStepAction<M> | null
		onBack: M
		/** A write is in flight: Back waits for it. */
		isBusy: boolean
	}>,
) => {
	const data = dataOf(options.read)
	const failure = failureOf(options.read)
	const primary = data === null ? null : options.primary(data)
	return [
		DialogHeader(h, "dialog").children(
			DialogTitle(h, "dialog", ADD_DIALOG_ID).children(options.title),
			AddTrail(h, options.trail),
			DialogDescription(h, "dialog", ADD_DIALOG_ID).children(options.description),
		),
		DialogPanel(h, "dialog", ADD_DIALOG_ID).children(
			VStack(h, { gap: "3" }).children(
				data !== null
					? options.content(data)
					: failure !== null
						? [
								StepAlert(h, "crit", [failureMessage(failure)]),
								HStack(h).children(
									Button(h, { variant: "outline", size: "sm" }, ["Try again"]).on(
										"click",
										options.onRetry,
									),
								),
							]
						: [
								HStack(h, { gap: "2" }).children(
									Spinner(h, undefined, 14, true),
									Typography(h, { size: "sm", tone: "muted" }).children(
										options.readingLabel,
									),
								),
							],
			),
		),
		DialogFooter(h, "dialog").children(
			Button(h, { variant: "outline", isDisabled: options.isBusy }, ["Back"]).on(
				"click",
				options.onBack,
			),
			primary !== null && ActionButton(h, primary),
		),
	]
}
