/**
 * Claude Code reports a lost login as a normal result whose text is the error, e.g.
 * "Failed to authenticate: OAuth session expired and could not be refreshed",
 * "Invalid API key · Please run /login" or "OAuth token has expired".
 */
const AUTH_FAILURE = /failed to authenticate|oauth (session|token)[^.]*expired|invalid api key|please run \/login|authentication_error/i;

/** True when the text of a failed turn says that Claude Code is not logged in any more. */
export function isAuthFailure(text: string | undefined): boolean {
  return text !== undefined && AUTH_FAILURE.test(text);
}
