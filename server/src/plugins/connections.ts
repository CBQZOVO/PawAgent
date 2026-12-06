import type { PawPlugin } from '@paw/kernel';
import { callApiSchema, executeCallApi } from '../tools/connections.js';
import { executeListCredentials, LIST_CREDENTIALS_SCHEMA } from '../tools/credentials.js';
import type { ServerToolExecCtx } from './types.js';

export const connectionsPlugin: PawPlugin<ServerToolExecCtx> = {
  name: 'connections',
  tools: [
    {
      schema: LIST_CREDENTIALS_SCHEMA,
      meta: { readOnly: true },
      execute: (args) => executeListCredentials(args),
    },
    {
      schema: { name: 'call_api', description: 'Call configured external API connection', parameters: { type: 'object', properties: {} } },
      resolveSchema: () => callApiSchema(),
      meta: {
        prunable: true,
        mutating: (args) => {
          const method = String(args.method || 'GET').toUpperCase();
          return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        },
      },
      execute: (args, _id, ctx) => executeCallApi(args, ctx),
    },
  ],
};
