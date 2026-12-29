import type { Request, Response } from 'express';
import { PipelineValidationError, QueryParseError } from '@enginehq/core';

/**
 * Sends the response for an error that a router does not handle itself.
 *
 * A database error holds the row, and an internal message can name hosts or queries.
 * So the client gets no part of them: a 5xx response has a fixed message.
 */
export function sendError(req: Request, res: Response, error: unknown) {
  const e = error as any;

  const duplicate = e?.name === 'SequelizeUniqueConstraintError';
  if (duplicate || e?.name === 'SequelizeValidationError') {
    const message = duplicate ? 'Duplicate value' : 'Validation failed';
    const items: any[] = Array.isArray(e.errors) ? e.errors : [];
    const errors = items.length
      ? Object.fromEntries(items.map((i) => [i?.path ?? 'root', i?.message ?? message]))
      : { root: message };
    return res.fail({ code: duplicate ? 409 : 400, message, errors });
  }

  const invalid = e instanceof PipelineValidationError || e instanceof QueryParseError;
  // Only a number can be a status. A string such as 'ECONNREFUSED' makes res.status throw.
  const code = invalid ? 400 : Number.isInteger(e?.code) && e.code >= 400 && e.code <= 599 ? e.code : 500;
  if (code < 500) {
    return res.fail({ code, message: e?.message || 'Error', errors: e?.errors || { root: 'Error' } });
  }

  logError(req, e);
  return res.fail({ code, message: 'Internal server error', errors: { root: 'Error' } });
}

function logError(req: Request, e: any) {
  const logger = req.services?.has('logger') ? req.services.get<any>('logger') : console;
  logger.error('[http] request failed', {
    method: req.method,
    url: req.originalUrl,
    name: e?.name,
    error: e?.message ?? String(e),
    stack: e?.stack,
  });
}
