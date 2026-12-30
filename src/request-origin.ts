import type { NormalizedRequest } from '@animalabs/membrane';

/**
 * Who a provider request is for. One Membrane carries the requests of every
 * agent of a host and of the framework's own side calls, and a host's
 * `beforeRequest` hook sees them all alike: this says whose each one is.
 *
 * - `agent`: a round of that agent's own turn, by its registered name (a
 *   fork's own name, whatever name its request presents its words under).
 * - `side`: a call beside the agents' turns. `by` names what makes it; `agent`
 *   is the agent it is made for, where there is one.
 */
export type RequestOrigin =
  | { readonly kind: 'agent'; readonly agent: string }
  | { readonly kind: 'side'; readonly by: string; readonly agent?: string };

// By name, so that two copies of this package in one host read each other's marks.
const ORIGIN = Symbol.for('@animalabs/agent-framework:request-origin');

/**
 * Mark `request` with its origin, and return it. The mark is on the object
 * handed to Membrane, which hands the same one to its hooks. It isn't
 * enumerable: it is in no copy, no comparison and no serialized body.
 */
export function markRequestOrigin<T extends Partial<NormalizedRequest>>(request: T, origin: RequestOrigin): T {
  // A frozen request can take no mark and goes without one, which a guard reads as an unknown caller.
  if (Object.isExtensible(request)) Object.defineProperty(request, ORIGIN, { value: Object.freeze({ ...origin }), configurable: true });
  return request;
}

/** The origin `request` was marked with, or undefined: a caller that named none, or a copy. */
export function requestOriginOf(request: Readonly<Partial<NormalizedRequest>> | undefined): RequestOrigin | undefined {
  return (request as { [ORIGIN]?: RequestOrigin } | undefined)?.[ORIGIN];
}
