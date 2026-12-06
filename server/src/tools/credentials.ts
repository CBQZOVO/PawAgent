// list_credentials 工具：只读查询用户已配置的凭证元数据（绝不返回任何密文）。
// 模型通过此工具得知有哪些数据库/K8s/Docker/TLS/云服务/业务系统凭证可用，再把 code 传给对应工具按引用注入。
import type { ToolSchema } from '@paw/kernel';
import { CREDENTIAL_TYPES, formatCredentialCatalog, listCredentialViews, type CredentialType } from '../credentials.js';

export const LIST_CREDENTIALS_SCHEMA: ToolSchema = {
  name: 'list_credentials',
  description: 'List metadata of configured credentials (database, kubeconfig, docker_registry, tls, env, custom business systems). Never returns secret values — only code, type, name, description, non-sensitive fields, and scopes. Pass the returned `code` to sql_query(credential), k8s_*(credential), docker_*(credential), or run_command/run_python(credentials) so the server injects secrets securely.',
  parameters: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: [...CREDENTIAL_TYPES],
        description: 'Optional filter by credential type',
      },
      summary: { type: 'string', description: '用简体中文简述查询目的，20字以内' },
    },
  },
};

export function executeListCredentials(args: Record<string, unknown>): string {
  const rawType = typeof args.type === 'string' && args.type.trim() ? args.type.trim() : undefined;
  const filter = rawType && (CREDENTIAL_TYPES as readonly string[]).includes(rawType)
    ? (rawType as CredentialType)
    : undefined;
  return formatCredentialCatalog(listCredentialViews(filter));
}
