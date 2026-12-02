// Loader hooks: Wedger's engine imports the hledger session from LIB_BASE/js/hledger.js (a URL). Tests answer
// that import with fake-hledger.mjs, a scripted engine that records what it is asked to do.
const URL_PREFIX = "http://localhost:5001/js/hledger.js";
const FAKE = new URL("./fake-hledger.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === URL_PREFIX) return next(FAKE, context);
  return next(specifier, context);
}
