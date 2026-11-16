/**
 * Where one call runs.
 *
 * P3 only needs the identity the pipeline hands to an operation, so the union is
 * the three places a call can land and nothing else: parsing `global`,
 * `node:<name>` and `ws:<name>`, default-target storage, and the permission
 * checks that decide whether a caller may address one are P4's.
 */
export type Target =
  | { readonly kind: 'global' }
  | { readonly kind: 'node'; readonly node: string }
  | { readonly kind: 'workspace'; readonly workspace: string }
