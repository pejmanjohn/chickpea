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
