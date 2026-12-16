/**
 * Approximate "site" (registrable domain) computation without shipping the
 * full Public Suffix List. Good enough to decide whether the human and the
 * agent are on the same web property; not a security boundary.
 */

const MULTI_PART_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.hk', 'org.hk', 'net.hk', 'com.tw', 'org.tw', 'net.tw', 'com.mo',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr', 'ne.kr',
  'com.au', 'net.au', 'org.au', 'edu.au',
  'com.sg', 'com.my', 'com.br', 'com.mx', 'com.ar', 'com.tr',
  'co.in', 'co.nz', 'co.za', 'co.id', 'co.th',
]);

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/** "item.taobao.com" -> "taobao.com", "www.bbc.co.uk" -> "bbc.co.uk". */
export function siteOf(hostname: string): string {
  const host = normalizeHost(hostname);
  if (!host || isIp(host) || !host.includes('.')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) return labels.slice(-3).join('.');
  return lastTwo;
}

/** Hostname of a URL, or null for non-web URLs (about:, chrome:, data:, ...). */
export function hostOfUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return normalizeHost(u.hostname);
  } catch {
    return null;
  }
}

/**
 * Same site, or both sites belong to one configured group
 * (e.g. ["taobao.com", "tmall.com"] share one account system).
 */
export function sameSite(a: string, b: string, groups: string[][] = []): boolean {
  const sa = siteOf(a);
  const sb = siteOf(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  return groups.some((g) => {
    const sites = g.map(siteOf);
    return sites.includes(sa) && sites.includes(sb);
  });
}
