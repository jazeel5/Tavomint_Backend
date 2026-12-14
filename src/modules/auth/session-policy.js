export const SESSION_IDLE_SECONDS = 12 * 60 * 60;
export const REMEMBER_ME_MS = 30 * 24 * 60 * 60 * 1000;

// Keep credentials on the server. Only the opaque HttpOnly session cookie
// persists on a remembered device; unchecked logins use a browser-session cookie.
export function setLoginPersistence(session, rememberMe) {
  session.cookie.maxAge = rememberMe === true ? REMEMBER_ME_MS : null;
}
