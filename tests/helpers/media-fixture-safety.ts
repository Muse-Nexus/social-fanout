/** Reject unknown databases BEFORE any fixture DDL. No drop-schema fallback. */
export function assertDisposableMediaDatabase(url: string, identity: {
 database: string; currentUser: string; sessionUser: string; serverVersion: number;
 recovery: boolean; publicObjects: number; publicFunctions: number; publicTypes: number;
}): void {
  const target = new URL(url);
  if (!['127.0.0.1','localhost'].includes(target.hostname) || target.pathname !== '/media_assets_test' || target.username !== 'postgres' || target.search || target.hash ||
    identity.database !== 'media_assets_test' || identity.currentUser !== 'postgres' || identity.sessionUser !== 'postgres' ||
    !Number.isInteger(identity.serverVersion) || identity.serverVersion < 170000 || identity.serverVersion >= 180000 || identity.recovery !== false ||
    identity.publicObjects !== 0 || identity.publicFunctions !== 0 || identity.publicTypes !== 0) {
    throw Error('Refusing nonempty, unknown, or non-disposable media database. No schema will be dropped.');
  }
}
