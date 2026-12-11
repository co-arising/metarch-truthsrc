// Conditional emission predicate for the HTTP api/snapshot suite
// (Barry 2026-12-11 21:09, H-28 first slice), split from onion-routes
// to keep that module under the arch export ratchet.
import { deriveStateApiRoutes, deriveStoryHttpRoutes } from './onion-routes.mjs';

/** Conditional emission predicate for the HTTP api/snapshot suite
 * (Barry 2026-12-11 21:09, H-28 first slice): truth declares an HTTP
 * surface only through story routes or the opt-in GetState API. No
 * declaration => no infrastructure/api, no ApiDto, no controllers
 * (health included: liveness is not a declaration), no snapshot
 * cloze slot, no Guice binding. Shared by every emitter of that
 * suite so emission and binding can never disagree. */
export function hasHttpApiDeclaration(canonicalV2) {
  return deriveStoryHttpRoutes(canonicalV2).length > 0
    || deriveStateApiRoutes(canonicalV2).length > 0;
}

/** Conditional emission predicate for the outbound-connectors suite
 * (Barry 2026-12-12, H-28 residue): the connectors port/impls, the
 * aggregate command dispatcher and the in-memory store exist only to
 * serve application-layer behaviors (their Extern/Effects ports) and
 * declared extern contracts. A pure aggregate/saga truth declares
 * neither, so the whole suite (and its Guice binding) is not emitted
 * instead of shipping dead code with a dangling binding. Shared by
 * the emitter and the bindings renderer so they cannot disagree. */
export function hasOutboundConnectorDeclaration(canonicalV2) {
  return (canonicalV2.behaviors ?? []).some(b => b.layer === 'application')
    || (canonicalV2.structures?.externContracts ?? []).length > 0;
}

