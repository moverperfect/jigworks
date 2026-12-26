/**
 * How the packed bundles hand esbuild's Go program its messages
 * (scripts/pack-tester.mjs). It goes into them as it's written here, so it
 * keeps its count on itself.
 *
 * Each message is delivered in a microtask, but every 16th from a timer, so a
 * long Build still lets go of its thread about as often as it did. Messages
 * don't wait in a queue: a timer never fires once its request is cancelled,
 * and the requests that share the isolate would wait behind it for good. They
 * can overtake each other, as each is a whole packet with an ID of its own.
 */
export function deliverSoon(deliver) {
  deliverSoon.count = (deliverSoon.count ?? 0) + 1;
  if (deliverSoon.count % 16 === 0) setTimeout(deliver);
  else queueMicrotask(deliver);
}
