import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';

import * as schemaUsers from './schema/users';
import * as schemaCompanyDetails from './schema/companyDetails';



const client = createClient({
    url: process.env.LEGACY_DATABASE_URL!,
    authToken: process.env.LEGACY_DATABASE_AUTH_TOKEN!,
});

const database = drizzle(client, {
    schema: {
        ...schemaUsers,
        ...schemaCompanyDetails,
    },
});


export default database;
