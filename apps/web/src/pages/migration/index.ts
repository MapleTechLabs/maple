import { defineNativePage, type NativePageSpec } from "../../island"
import { preloadQuery } from "../../queries/define"
import { GetMigration } from "../../queries/migration"
import { MIGRATION_BREADCRUMBS, MigrationProps } from "./def"
import { MigrationPage } from "./MigrationPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const migrationPageSpec: NativePageSpec<"Migration", MigrationProps> = {
	routes: ["Migration"],
	propsSchema: MigrationProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: MIGRATION_BREADCRUMBS,
	preload: (route, { context }) => [
		preloadQuery(GetMigration, { orgId: context.orgId, id: route.search.id ?? null }),
	],
}

/** `/migration`: one instance; another report arrives as props. */
export const page = defineNativePage("Migration", MigrationPage, migrationPageSpec)
