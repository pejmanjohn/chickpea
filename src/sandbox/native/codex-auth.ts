// The same parser protects the operator file and the trusted fetch site.
// Fixed ASCII fields only. Refuse duplicate keys, escapes and extra fields.
export function codexAuth(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 8448 || raw.includes('\\') || raw.split(':').length !== 3) return;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return;
    const { accessToken, accountId } = value;
    if (typeof accessToken === 'string' && /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(accessToken) &&
        typeof accountId === 'string' && /^[\w-]{1,128}$/.test(accountId)) return { accessToken, accountId };
  } catch { /* Never surface parser errors containing input. */ }
}

// Decode only identity and expiry. The exchange authenticates the issuer by
// TLS and the outbound reader authenticates the stored pair by its envelope.
export function codexClaims(token: string) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[2] || !/^[\w-]+$/.test(parts[1]!)) return;
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(parts[1]!, 'base64url')));
    return { accountId: payload['https://api.openai.com/auth'].chatgpt_account_id, exp: payload.exp };
  } catch { return; }
}
