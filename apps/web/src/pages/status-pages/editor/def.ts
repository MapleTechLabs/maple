/** The status page editor's component: props, Model, messages and the page's reads. */
import { Html } from "effect/ui/html"
import { Option, Schema } from "effect"
import { StatusPageSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { ListMonitors } from "../../../queries/alerts-core"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	ListStatusPageComponents,
	ListStatusPageIncidents,
	RetrieveStatusPage,
	RetrieveStatusPageConfig,
	RetrieveStatusPageCustomDomain,
	ViewStatusPage,
} from "../../../queries/status-pages"
import { pageIdFromUrl } from "../api"
import { resolveView } from "./location"
import { EditorMessage as Msg } from "./messages"
import { EditorModel } from "./model"

export const EditorProps = nativePageProps({ pageId: Schema.String, search: StatusPageSearch })
export type EditorProps = typeof EditorProps.Type

type PropsOnly = { readonly props: EditorProps }

/** The page's reads, keyed by the page in the address; none for an address that is not a page id. */
const pageArgs = ({ props }: PropsOnly) =>
	Option.match(pageIdFromUrl(props.pageId), {
		onNone: () => undefined,
		onSome: (pageId) => ({ orgId: props.context.orgId, pageId }),
	})

export const EditorDef = Html.component({
	name: "StatusPageEditor",
	props: EditorProps,
	model: EditorModel,
	message: Msg,
	queries: {
		page: { query: RetrieveStatusPage, args: pageArgs, onChange: () => Msg.ChangedPage() },
		components: {
			query: ListStatusPageComponents,
			args: pageArgs,
			onChange: () => Msg.ChangedComponents(),
		},
		incidents: { query: ListStatusPageIncidents, args: pageArgs, onChange: () => Msg.ChangedIncidents() },
		monitors: {
			query: ListMonitors,
			args: ({ props }: PropsOnly) =>
				Option.isSome(pageIdFromUrl(props.pageId)) ? { orgId: props.context.orgId } : undefined,
		},
		// The page's own bars: a component whose monitor was changed keeps its earlier days.
		view: { query: ViewStatusPage, args: pageArgs },
		customDomain: {
			query: RetrieveStatusPageCustomDomain,
			args: pageArgs,
			onChange: () => Msg.ChangedDomain(),
		},
		// Only Advanced (the JSON editor) reads the config: it lists every component.
		config: {
			query: RetrieveStatusPageConfig,
			args: ({ props }: PropsOnly) => {
				const location = resolveView(props.search)
				return location.tab === "settings" && location.section === "advanced"
					? pageArgs({ props })
					: undefined
			},
			onChange: () => Msg.ChangedConfig(),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: PropsOnly) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
	},
})

export type EditorImpl = Parameters<typeof EditorDef.make>[0]
export type EditorHandlers = Extract<EditorImpl["update"], { readonly ReadClock: unknown }>
/** An update handler's `$`. */
export type EditorStep = Parameters<EditorHandlers["ReadClock"]>[0]
export type EditorQueries = EditorStep["queries"]
