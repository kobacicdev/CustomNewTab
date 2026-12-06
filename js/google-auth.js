// ===== Google OAuth 共有モジュール (Authorization Code + PKCE) =====
// Calendar/Driveで共通利用。1回のログインで両方のスコープを同時に取得する。

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_REDIRECT_URI = 'https://' + chrome.runtime.id + '.chromiumapp.org/';

const GOOGLE_SCOPES = {
  calendar: 'https://www.googleapis.com/auth/calendar.readonly',
  calendarEvents: 'https://www.googleapis.com/auth/calendar.events',
  drive: 'https://www.googleapis.com/auth/drive.metadata.readonly',
  email: 'https://www.googleapis.com/auth/userinfo.email'
};

function getGoogleClientId() {
  return chrome.runtime.getManifest().oauth2.client_id;
}

function getAllGoogleScopes() {
  return [GOOGLE_SCOPES.calendar, GOOGLE_SCOPES.calendarEvents, GOOGLE_SCOPES.drive, GOOGLE_SCOPES.email].join(' ');
}

// ===== PKCE =====
function base64UrlEncode(buffer) {
  var bytes = new Uint8Array(buffer);
  var str = '';
  for (var i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generateCodeVerifier() {
  var array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return base64UrlEncode(array);
}

async function generateCodeChallenge(verifier) {
  var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(digest);
}

// ===== 認証フロー =====
async function launchGoogleAuth(loginHint) {
  var verifier = generateCodeVerifier();
  var challenge = await generateCodeChallenge(verifier);

  var authUrl = GOOGLE_AUTH_ENDPOINT + '?' +
    'client_id=' + encodeURIComponent(getGoogleClientId()) +
    '&redirect_uri=' + encodeURIComponent(GOOGLE_REDIRECT_URI) +
    '&response_type=code' +
    '&scope=' + encodeURIComponent(getAllGoogleScopes()) +
    '&code_challenge=' + encodeURIComponent(challenge) +
    '&code_challenge_method=S256' +
    '&access_type=offline' +
    '&prompt=consent' +
    (loginHint ? '&login_hint=' + encodeURIComponent(loginHint) : '');

  var redirectUrl = await new Promise(function(resolve, reject) {
    chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, function(url) {
      if (chrome.runtime.lastError || !url) {
        reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : '認証がキャンセルされました'));
        return;
      }
      resolve(url);
    });
  });

  var code = new URLSearchParams(new URL(redirectUrl).search).get('code');
  if (!code) throw new Error('認可コードを取得できませんでした');

  var tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: getGoogleClientId(),
      code: code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: GOOGLE_REDIRECT_URI
    })
  });
  var tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || tokenData.error || 'トークン取得に失敗しました');
  }

  var profileRes = await fetch('https://www.googleapis.com/oauth2/v1/userinfo?alt=json', {
    headers: { 'Authorization': 'Bearer ' + tokenData.access_token }
  });
  var profile = await profileRes.json();

  return {
    email: profile.email || 'unknown@gmail.com',
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || null,
    expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000
  };
}

async function refreshGoogleToken(refreshToken) {
  var res = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: getGoogleClientId(),
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });
  var data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'トークン更新に失敗しました');
  }
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000
  };
}

// ===== アカウント保存 (chrome.storage.local, key: googleAccounts) =====
function getGoogleAccounts() {
  return new Promise(function(resolve) {
    chrome.storage.local.get('googleAccounts', function(data) {
      resolve(data.googleAccounts || []);
    });
  });
}

function saveGoogleAccounts(accounts) {
  return new Promise(function(resolve) {
    chrome.storage.local.set({ googleAccounts: accounts }, function() { resolve(accounts); });
  });
}

async function addGoogleAccount(opts) {
  opts = opts || {};
  var result = await launchGoogleAuth(opts.loginHint);
  var accounts = await getGoogleAccounts();
  var existing = accounts.find(function(a) { return a.email === result.email; });
  if (existing) {
    existing.accessToken = result.accessToken;
    existing.refreshToken = result.refreshToken || existing.refreshToken;
    existing.expiresAt = result.expiresAt;
    existing.needsReauth = false;
  } else {
    accounts.push({
      email: result.email,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresAt: result.expiresAt,
      color: opts.color || '#6c63ff'
    });
  }
  return saveGoogleAccounts(accounts);
}

async function removeGoogleAccount(email) {
  var accounts = await getGoogleAccounts();
  accounts = accounts.filter(function(a) { return a.email !== email; });
  return saveGoogleAccounts(accounts);
}

function googleAccountNeedsReauth(account) {
  return !account.refreshToken;
}

// ===== トークン取得(有効期限切れならリフレッシュ) =====
async function getValidGoogleToken(account) {
  var now = Date.now();
  if (account.accessToken && account.expiresAt && now < account.expiresAt - 120000) {
    return account.accessToken;
  }
  if (googleAccountNeedsReauth(account)) {
    throw new Error('再ログインが必要です');
  }
  var refreshed = await refreshGoogleToken(account.refreshToken);
  var accounts = await getGoogleAccounts();
  var idx = accounts.findIndex(function(a) { return a.email === account.email; });
  if (idx !== -1) {
    accounts[idx].accessToken = refreshed.accessToken;
    accounts[idx].expiresAt = refreshed.expiresAt;
    await saveGoogleAccounts(accounts);
  }
  return refreshed.accessToken;
}
