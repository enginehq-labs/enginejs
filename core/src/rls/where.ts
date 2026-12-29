export type RlsWhere =
  | { eq: { field: string; value: string | number | boolean } }
  | { in: { field: string; values: Array<string | number | boolean> } }
  // The engine makes this node from a custom rule, so that writes check the written row.
  | { custom: { name: string; where: RlsWhere } }
  | {
      via: {
        subject: string;
        subjectId: string | number;
        chain: Array<{ fromModel: string; fromField: string; toModel: string; toField: string }>;
      };
    }
  | { and: RlsWhere[] }
  | { or: RlsWhere[] };

export function andWhere(parts: Array<RlsWhere | null | undefined>): RlsWhere | null {
  const xs = parts.filter(Boolean) as RlsWhere[];
  if (!xs.length) return null;
  if (xs.length === 1) return xs[0]!;
  return { and: xs };
}

export function orWhere(parts: Array<RlsWhere | null | undefined>): RlsWhere | null {
  const xs = parts.filter(Boolean) as RlsWhere[];
  if (!xs.length) return null;
  if (xs.length === 1) return xs[0]!;
  return { or: xs };
}

/**
 * True when a client value is the subject id. A token holds the id as a string, and the
 * column can be a number, so '5' and 5 are the same id.
 */
export function isSubjectId(value: unknown, id: string | number): boolean {
  return (typeof value === 'string' || typeof value === 'number') && String(value) === String(id);
}

/** True when a field guard cannot check the filter, so a write must select the written row. */
export function whereNeedsRowCheck(where: RlsWhere | null | undefined): boolean {
  if (!where) return false;
  if ('via' in where || 'custom' in where) return true;
  if ('and' in where) return where.and.some(whereNeedsRowCheck);
  if ('or' in where) return where.or.some(whereNeedsRowCheck);
  return false;
}
