import type { NativePageEntry } from "../pages"
import * as InfraAws from "../../pages/infra-integrations/aws-list"
import * as InfraAwsResource from "../../pages/infra-integrations/aws-resource"
import * as InfraCloudflare from "../../pages/infra-integrations/cloudflare-list"
import * as InfraCloudflareWorker from "../../pages/infra-integrations/cloudflare-worker"
import * as InfraCloudflareZone from "../../pages/infra-integrations/cloudflare-zone"
import * as InfraGcp from "../../pages/infra-integrations/gcp-list"
import * as InfraGcpWorkload from "../../pages/infra-integrations/gcp-workload"
import * as InfraPlanetscaleDatabase from "../../pages/infra-integrations/planetscale-db"
import * as InfraPlanetscale from "../../pages/infra-integrations/planetscale-list"
import * as InfraRailway from "../../pages/infra-integrations/railway-list"
import * as InfraRailwayService from "../../pages/infra-integrations/railway-service"
import * as InfraSupabase from "../../pages/infra-integrations/supabase-list"
import * as InfraSupabaseProject from "../../pages/infra-integrations/supabase-project"
import * as InfraVercel from "../../pages/infra-integrations/vercel-list"
import * as InfraVercelProject from "../../pages/infra-integrations/vercel-project"

export const entries: ReadonlyArray<NativePageEntry> = [
	InfraRailway.page.native,
	InfraRailwayService.page.native,
	InfraVercel.page.native,
	InfraVercelProject.page.native,
	InfraSupabase.page.native,
	InfraSupabaseProject.page.native,
	InfraPlanetscale.page.native,
	InfraPlanetscaleDatabase.page.native,
	InfraAws.page.native,
	InfraAwsResource.page.native,
	InfraGcp.page.native,
	InfraGcpWorkload.page.native,
	InfraCloudflare.page.native,
	InfraCloudflareWorker.page.native,
	InfraCloudflareZone.page.native,
]
