// The API's handler for uncaught errors — logs which kind of failure it was, never the data in it.
import type { ErrorHandler } from 'hono';
import { errorCodes } from './error-codes.js';

// The stack without its message. V8 puts the message at the top of the stack, so
// when it cannot be found there, nothing is known to be safe and nothing is returned.
function stackFrames(err: Error): string {
  const at = err.message === '' ? -1 : (err.stack?.indexOf(err.message) ?? -1);
  return at === -1 ? '' : err.stack!.slice(at + err.message.length);
}

// Replaces Hono's default, which logs the whole error. A failed query's message lists
// its bound parameters and Postgres's detail quotes the row: start coordinates, the
// typed address, the route. So no message, detail or path reaches the log.
export const onRequestError: ErrorHandler = (err, c) => {
  if ('getResponse' in err) {
    const res = err.getResponse();
    return c.newResponse(res.body, res);
  }
  // The class, because DrizzleQueryError leaves `name` as "Error".
  const kind = [err.constructor.name, ...errorCodes(err)].join(' ');
  console.error(`Request failed: ${c.req.method} ${kind}${stackFrames(err)}`);
  return c.text('Internal Server Error', 500);
};
