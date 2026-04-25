import crypto from 'crypto';

// Amazon Q OAuth endpoints
const OIDC_BASE = 'https://oidc.us-east-1.amazonaws.com';
const REGISTER_URL = `${OIDC_BASE}/client/register`;
const DEVICE_AUTH_URL = `${OIDC_BASE}/device_authorization`;
const TOKEN_URL = `${OIDC_BASE}/token`;
const START_URL = 'https://view.awsapps.com/start';

const USER_AGENT = 'aws-sdk-rust/1.3.9 os/windows lang/rust/1.87.0';
const X_AMZ_USER_AGENT = 'aws-sdk-rust/1.3.9 ua/2.1 api/ssooidc/1.88.0 os/windows lang/rust/1.87.0 m/E app/AmazonQ-For-CLI';
const AMZ_SDK_REQUEST = 'attempt=1; max=3';

function makeHeaders() {
  return {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    'x-amz-user-agent': X_AMZ_USER_AGENT,
    'amz-sdk-request': AMZ_SDK_REQUEST,
    'amz-sdk-invocation-id': crypto.randomUUID(),
  };
}

async function postJson(url, payload) {
  const headers = makeHeaders();
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`HTTP ${response.status}: ${errorText}`);
  }

  return response.json();
}

/**
 * Register an OIDC client and return clientId and clientSecret
 */
export async function registerClient() {
  const payload = {
    clientName: 'Amazon Q Developer for command line',
    clientType: 'public',
    scopes: [
      'codewhisperer:completions',
      'codewhisperer:analysis',
      'codewhisperer:conversations',
    ],
  };

  const data = await postJson(REGISTER_URL, payload);
  return {
    clientId: data.clientId,
    clientSecret: data.clientSecret,
  };
}

/**
 * Start device authorization flow
 */
export async function deviceAuthorize(clientId, clientSecret) {
  const payload = {
    clientId,
    clientSecret,
    startUrl: START_URL,
  };

  const data = await postJson(DEVICE_AUTH_URL, payload);
  return {
    deviceCode: data.deviceCode,
    userCode: data.userCode,
    verificationUri: data.verificationUri,
    verificationUriComplete: data.verificationUriComplete,
    expiresIn: data.expiresIn,
    interval: data.interval || 5,
  };
}

/**
 * Poll for token using device code
 */
export async function pollToken(clientId, clientSecret, deviceCode, interval = 5, maxTimeout = 300) {
  const payload = {
    clientId,
    clientSecret,
    deviceCode,
    grantType: 'urn:ietf:params:oauth:grant-type:device_code',
  };

  const startTime = Date.now();
  const pollInterval = Math.max(1, interval) * 1000;

  while (Date.now() - startTime < maxTimeout * 1000) {
    try {
      const data = await postJson(TOKEN_URL, payload);
      return {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresIn: data.expiresIn,
      };
    } catch (error) {
      const errorMessage = error.message.toLowerCase();

      // Check if authorization is still pending
      if (errorMessage.includes('authorization_pending') || errorMessage.includes('slow_down')) {
        await new Promise(resolve => setTimeout(resolve, pollInterval));
        continue;
      }

      // Other errors should be thrown
      throw error;
    }
  }

  throw new Error('Device authorization timeout');
}

/**
 * Refresh access token using refresh token
 */
export async function refreshToken(clientId, clientSecret, refreshToken) {
  const payload = {
    clientId,
    clientSecret,
    refreshToken,
    grantType: 'refresh_token',
  };

  const data = await postJson(TOKEN_URL, payload);
  return {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken || refreshToken, // Keep old refresh token if not returned
    expiresIn: data.expiresIn,
  };
}

/**
 * Complete OAuth flow - register client and start device authorization
 */
export async function startOAuthFlow() {
  const { clientId, clientSecret } = await registerClient();
  const authData = await deviceAuthorize(clientId, clientSecret);

  return {
    clientId,
    clientSecret,
    deviceCode: authData.deviceCode,
    userCode: authData.userCode,
    verificationUri: authData.verificationUri,
    verificationUriComplete: authData.verificationUriComplete,
    expiresIn: authData.expiresIn,
    interval: authData.interval,
  };
}

/**
 * Complete the OAuth flow by polling for token
 */
export async function completeOAuthFlow(clientId, clientSecret, deviceCode, interval, maxTimeout = 300) {
  return pollToken(clientId, clientSecret, deviceCode, interval, maxTimeout);
}
