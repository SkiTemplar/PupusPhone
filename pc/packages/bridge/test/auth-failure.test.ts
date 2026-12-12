import { describe, expect, it } from 'vitest';
import { isAuthFailure } from '../src/auth-failure.ts';

describe('isAuthFailure', () => {
  it.each([
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    'Invalid API key · Please run /login',
    'OAuth token has expired. Please obtain a new token.',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"x"}}',
  ])('detects %j', (text) => {
    expect(isAuthFailure(text)).toBe(true);
  });

  it.each([undefined, '', 'No he encontrado el contacto.', 'API Error: 529 overloaded_error', 'Request timed out'])(
    'does not take %j as a login failure',
    (text) => {
      expect(isAuthFailure(text)).toBe(false);
    },
  );
});
