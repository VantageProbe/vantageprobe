import type { FastifyRequest } from 'fastify';
import type { Input } from './views';

/** One address parameter of a request (the `:id` in `/checks/:id`), as text; empty when the request has none. */
export const param = (req: FastifyRequest, name: string): string =>
  String((req.params as Input)[name] ?? '');

/** One value of a request's query string, as text; empty when it is not there or is given more than once. */
export const queryText = (req: FastifyRequest, name: string): string => {
  const v = (req.query as Input)[name];
  return typeof v === 'string' ? v : '';
};
