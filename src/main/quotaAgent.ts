import { HttpsProxyAgent } from 'https-proxy-agent';
import * as https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

const MAX_RESPONSE_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 8_000;

async function systemRoute(url: string): Promise<string> {
  if (process.type !== 'browser') throw new Error('proxy-required');
  const { session } = await import('electron');
  return session.defaultSession.resolveProxy(url);
}

// Pin each quota request to one explicit CONNECT tunnel. Never follow DIRECT.
export async function quotaAgent(url: string, resolve = systemRoute, signal?: AbortSignal) {
  try {
    const route = (await resolve(url)).split(';', 1)[0].trim();
    const match = /^PROXY (localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i.exec(route);
    if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535) {
      // The proxy socket is not attached to ClientRequest until CONNECT succeeds.
      return new HttpsProxyAgent(`http://${match[1]}:${match[2]}`, { keepAlive: false, signal });
    }
  } catch { /* Fail closed when Windows cannot resolve a proxy. */ }
  throw new Error('proxy-required');
}

interface QuotaResponse {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

export async function quotaGet(
  url: string,
  headers: Record<string, string>,
  options: { resolveProxy?: typeof systemRoute; timeoutMs?: number } = {},
): Promise<QuotaResponse> {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:') throw new Error('insecure-url');

  // One deadline covers proxy resolution, CONNECT, TLS and the entire response.
  // Electron cannot cancel resolveProxy, so a late result must not start a GET.
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timeout'));
      controller.abort();
    }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  });

  let agent: Awaited<ReturnType<typeof quotaAgent>> | undefined;
  try {
    agent = await Promise.race([quotaAgent(url, options.resolveProxy, controller.signal), deadline]);
    const response = new Promise<QuotaResponse>((resolve, reject) => {
      const request = https.request({
        protocol: 'https:',
        hostname: endpoint.hostname,
        port: endpoint.port || 443,
        path: endpoint.pathname + endpoint.search,
        method: 'GET',
        headers,
        agent,
        signal: controller.signal,
      }, res => {
        let body = '';
        let bytes = 0;
        res.on('error', reject);
        res.on('data', (chunk: Buffer | string) => {
          bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            reject(new Error('response-too-large'));
            request.destroy();
            return;
          }
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      request.on('error', reject);
      request.end();
    });
    return await Promise.race([response, deadline]);
  } finally {
    clearTimeout(timer);
    agent?.destroy();
  }
}
