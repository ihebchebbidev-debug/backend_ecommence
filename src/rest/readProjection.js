import { forbidden } from '../lib/errors.js';
import { parseSelect } from './queryBuilder.js';

// Check source names before SQL execution: output aliases never grant access.
export async function readProjection(ctx, policy, select) {
  const parsed = parseSelect(select);
  if (ctx.isServiceRole) return parsed;
  const superAdmin = !!ctx.userId && await ctx.isSuperAdmin();
  const hidden = [...(policy.hidden || []).filter(c => !(superAdmin && policy.adminVisible?.includes(c))),
    ...(!ctx.userId ? policy.publicHidden || [] : [])];
  for (const match of parsed.columns.matchAll(/"([A-Za-z0-9_]+)"(?: AS "([A-Za-z0-9_]+)")?/g)) {
    const [, source, alias] = match;
    if (hidden.includes(source)) throw forbidden('Protected column cannot be selected');
    if (!superAdmin && alias && (policy.planMask || policy.planMaskClients || []).includes(source))
      throw forbidden('Customer fields cannot be aliased');
    // Aliases must not overwrite internal row identifiers needed for authorization/masking.
    if (alias && alias !== source && (alias === 'id' || alias.endsWith('_id')))
      throw forbidden('Reserved column alias');
  }
  return parsed;
}