/**
 * @typedef {Object} OAuthUserProfile
 * @property {'google'|'fake'} provider
 * @property {string} providerUserId
 * @property {string|null} email  lowercased
 * @property {boolean} emailVerified
 * @property {string} name
 * @property {string} [picture]  Google profile photo URL
 */

export class HttpOAuthAdapter {
  constructor(env) {
    this.cfg = env.google;
  }

  buildAuthorizeUrl(_provider, redirectUri, state) {
    const params = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  }

  /** @returns {Promise<OAuthUserProfile>} */
  async exchangeCode(_provider, code, redirectUri) {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
      }),
    });
    const tokenJson = tokenRes.ok ? await tokenRes.json() : {};
    if (!tokenJson.access_token) throw new Error('Google authorization failed.');
    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!userRes.ok) throw new Error('Failed to fetch Google user profile.');
    const profile = await userRes.json();
    if (!profile.sub) throw new Error('Google profile missing subject.');
    const email = profile.email ? profile.email.trim().toLowerCase() : null;
    return {
      provider: 'google',
      providerUserId: String(profile.sub),
      email,
      emailVerified: Boolean(email && profile.email_verified === true),
      name: profile.name?.trim() || email || 'Google User',
      picture: profile.picture,
    };
  }
}

// Local dev only: the "code" is the email typed on the login page.
export class FakeOAuthAdapter {
  buildAuthorizeUrl(_provider, redirectUri, state, email = '') {
    return `${redirectUri}?${new URLSearchParams({ code: email, state })}`;
  }

  async exchangeCode(_provider, code) {
    const email = String(code).trim().toLowerCase();
    return { provider: 'fake', providerUserId: email, email, emailVerified: Boolean(email), name: email };
  }
}

export function createAdapters(env) {
  const all = { google: new HttpOAuthAdapter(env), fake: new FakeOAuthAdapter() };
  return Object.fromEntries(env.providers.map((p) => [p, all[p]]));
}
