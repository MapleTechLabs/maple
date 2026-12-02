/** The sources' titles and icons, as the sidebar names them. */
import type { IconName } from "@maple/views/ui/icons.generated"
import { PROVIDERS } from "../../../../page/kit/providers"
import type { SourceId } from "./sources"

export const SOURCE_TITLE = {
	hosts: "Hosts",
	containers: "Containers",
	kubernetes: "Kubernetes",
	cloudflare: PROVIDERS.cloudflare.name,
	railway: PROVIDERS.railway.name,
	vercel: PROVIDERS.vercel.name,
	supabase: PROVIDERS.supabase.name,
	planetscale: PROVIDERS.planetscale.name,
	gcp: PROVIDERS.gcp.name,
	aws: PROVIDERS.aws.name,
} satisfies Record<SourceId, string>

export const SOURCE_ICON = {
	hosts: "ServerIcon",
	containers: "DockerIcon",
	kubernetes: "KubernetesIcon",
	cloudflare: PROVIDERS.cloudflare.icon,
	railway: PROVIDERS.railway.icon,
	vercel: PROVIDERS.vercel.icon,
	supabase: PROVIDERS.supabase.icon,
	planetscale: PROVIDERS.planetscale.icon,
	gcp: PROVIDERS.gcp.icon,
	aws: PROVIDERS.aws.icon,
} satisfies Record<SourceId, IconName>
