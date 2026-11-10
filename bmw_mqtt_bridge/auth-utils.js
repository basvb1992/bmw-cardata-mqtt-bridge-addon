'use strict';

function isReauthenticationRequired(error) {
  return error && error.oauthError === 'invalid_grant';
}

function isRetryable(error) {
  return !!(error && error.retryable);
}

function retryDelay(attempt) {
  return Math.min(30000 * 2 ** Math.max(0, attempt), 15 * 60 * 1000);
}

function oauthResponseError(operation, response) {
  const body = response && response.json;
  const error = new Error(
    `${operation} failed${response && response.status ? ` (HTTP ${response.status})` : ''}` +
      (body && body.error ? `: ${body.error}` : '')
  );
  error.oauthError = body && body.error;
  error.retryable = !!(
    (response && (response.status === 429 || response.status >= 500)) ||
    (body && body.error === 'temporarily_unavailable')
  );
  return error;
}

module.exports = {
  isReauthenticationRequired,
  isRetryable,
  oauthResponseError,
  retryDelay,
};
