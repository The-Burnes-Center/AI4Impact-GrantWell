/** The caller's Cognito username, which owns their document library ("<owner>/..."). */
export function documentOwnerId(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  if (!claims) return null;
  return claims['cognito:username'] || claims.username || null;
}
