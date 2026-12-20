import { HttpsProxyAgent } from 'https-proxy-agent';

async function systemRoute(url: string): Promise<string> {
  if (process.type !== 'browser') throw new Error('proxy-required');
  const { session } = await import('electron');
  return session.defaultSession.resolveProxy(url);
}

// Pin each quota request to one explicit CONNECT tunnel. Never follow DIRECT.
export async function quotaAgent(url: string, resolve = systemRoute) {
  try {
    const route = (await resolve(url)).split(';', 1)[0].trim();
    const match = /^PROXY (localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(route);
    if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535) {
      return new HttpsProxyAgent('http://' + match[1] + ':' + match[2], {keepAlive:false});
    }
  } catch { /* Fail closed when Windows cannot resolve a proxy. */ }
  throw new Error('proxy-required');
}
