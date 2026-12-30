/**
 * Stable machine-readable failure codes for the auth API. Additive contract:
 * append new values, never rename or repurpose a shipped one. Clients may key
 * behavior (and bug reports) off these without parsing human messages.
 */
export const ErrorCode = {
  AUTH_MISSING_FIELDS: 'AUTH_MISSING_FIELDS',
  AUTH_BAD_DEVICE_ID: 'AUTH_BAD_DEVICE_ID',
  AUTH_BAD_URL: 'AUTH_BAD_URL',
  AUTH_BAD_CREDENTIALS: 'AUTH_BAD_CREDENTIALS',
  AUTH_SERVER_NOT_FOUND: 'AUTH_SERVER_NOT_FOUND',
  AUTH_INVALID_RESTORE_TOKEN: 'AUTH_INVALID_RESTORE_TOKEN',
  UPSTREAM_BAD_GATEWAY: 'UPSTREAM_BAD_GATEWAY',
  UPSTREAM_UNAUTHORIZED: 'UPSTREAM_UNAUTHORIZED',
  UPSTREAM_FORBIDDEN: 'UPSTREAM_FORBIDDEN',
  UPSTREAM_BAD_RESPONSE: 'UPSTREAM_BAD_RESPONSE',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_UNREACHABLE: 'UPSTREAM_UNREACHABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_AUTHENTICATED: 'NOT_AUTHENTICATED',
  BAD_REQUEST: 'BAD_REQUEST',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Error response shape shared by the auth routes, token guard and limiter. */
export interface ErrorResponse {
  error: string;
  code: ErrorCode;
}

export interface LoginRequest {
  serverUrl: string;
  username: string;
  password: string;
  deviceId: string;
}

export interface JellyfinAuthResponse {
  User: {
    Id: string;
    Name: string;
    [key: string]: unknown;
  };
  AccessToken: string;
  ServerId: string;
  [key: string]: unknown;
}

export interface LoginSuccessResponse {
  user: {
    id: string;
    name: string;
  };
  serverUrl: string;
  /**
   * Per-device credential the client stores in localStorage and exchanges for
   * a fresh session cookie when the browser drops the cookie between runs.
   */
  restoreToken: string;
}

export interface RestoreRequest {
  token: string;
}

/** POST /auth/restore response. restoreToken is present only when the
 * presented token was rotated (current-token match); the client must
 * persist the replacement over the token it presented. */
export interface RestoreSuccessResponse {
  user: {
    id: string;
    name: string;
  };
  serverUrl: string;
  restoreToken?: string;
}
