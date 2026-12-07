import { projectCreationRoutes } from '../../../../../project-creation-api';

export const dynamic = 'force-dynamic';

/** Where a new project can go and which billing accounts can be linked, for the signed-in account. Read-only. */
export const GET = projectCreationRoutes().OPTIONS_GET;
