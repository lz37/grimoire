/**
 * Public surface of the sigil node-link SDK.
 *
 * The wire contract comes first because everything else is typed by it: the
 * generated module is the single description of the frames, methods, and error
 * codes a weaved node and a sigil process exchange. The modules after it are the
 * pieces a host needs to serve one node connection — trust parsing, the frame
 * gate, the handshake verdict, the link, the hub, the registry, and the shared
 * name rules — plus the failure type they all raise.
 *
 * `./pending` is deliberately absent: the request-correlation table is owned by
 * `SigilLink` and means nothing outside it. Test helpers are behind the separate
 * `sigil/testing` entry, so nothing importable from here drags a fake node into
 * a production bundle.
 */

export * from '#sigil/protocol.gen'
export * from '#sigil/names'
export * from '#sigil/errors'
export * from '#sigil/logger'
export * from '#sigil/hub/hub'
export * from '#sigil/sigil/auth'
export * from '#sigil/sigil/frame'
export * from '#sigil/sigil/handshake'
export * from '#sigil/sigil/link'
export * from '#sigil/sigil/registry'
export * from '#sigil/sigil/transfer'
export * from '#sigil/sigil/ulid'
