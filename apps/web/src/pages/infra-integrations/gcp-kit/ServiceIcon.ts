// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Google Cloud's product icon as a tile, or a Cloud SQL instance's engine logo (Effect UI), as `gcp/service-icon`. */
import { HStack } from "@maple/views/kit/Stack"
import type { Html } from "effect/ui/html"
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Array as Arr, Option, String as Str } from "effect"

const SERVICE_ICON = {
	cloudRun: "CloudRunIcon",
	cloudFunctions: "CloudFunctionsIcon",
	gke: "GkeIcon",
	computeEngine: "ComputeEngineIcon",
	cloudSql: "CloudSqlIcon",
	pubsub: "GooglePubSubIcon",
	loadBalancing: "CloudLoadBalancingIcon",
} as const satisfies Record<GcpInfraServiceId, IconName>

const ENGINE_ICON: ReadonlyArray<readonly [prefix: string, icon: IconName]> = [
	["POSTGRES", "PostgresIcon"],
	["MYSQL", "MysqlDolphinIcon"],
	["SQLSERVER", "SqlServerIcon"],
]

const TILE = {
	sm: { box: "size-6 rounded-md", icon: 13 },
	md: { box: "size-7 rounded-md", icon: 15 },
	lg: { box: "size-9 rounded-lg", icon: 20 },
} as const

const engineIcon = (databaseVersion: string | null | undefined): IconName | undefined =>
	databaseVersion === null || databaseVersion === undefined
		? undefined
		: Option.getOrUndefined(
				Option.map(
					Arr.findFirst(ENGINE_ICON, ([prefix]) => Str.startsWith(prefix)(databaseVersion)),
					([, engine]) => engine,
				),
			)

export const GcpServiceIcon = <M>(
	h: Html.H<M>,
	options: Readonly<{
		service: GcpInfraServiceId
		databaseVersion?: string | null | undefined
		size?: keyof typeof TILE | undefined
		className?: string | undefined
	}>,
) => {
	const name =
		(options.service === "cloudSql" ? engineIcon(options.databaseVersion) : undefined) ??
		SERVICE_ICON[options.service]
	const tile = TILE[options.size ?? "md"]
	return HStack(h, {
		as: "span",
		justify: "center",
		className: cn("shrink-0 border bg-surface-sunken text-foreground-soft", tile.box, options.className),
	})
		.attrs({ "aria-hidden": "true" })
		.children(Icon(h, name, { size: tile.icon }))
}
