import { isIP } from 'node:net';
import path from 'node:path';

export function privateIPv4(value) {
  if (isIP(value) !== 4) return false;
  const [a, b] = value.split('.').map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}
function port(value, name) {
  const number = Number(value || 9100);
  if (!Number.isInteger(number) || number < 1 || number > 65535)
    throw new Error(`${name} must be a port from 1 to 65535.`);
  return number;
}
export function readConfig(env = process.env) {
  let api;
  try {
    api = new URL(env.PRINT_AGENT_API_URL || '');
  } catch {
    throw new Error(
      'Set PRINT_AGENT_API_URL to the backend HTTPS /api/print-agent address.'
    );
  }
  const local =
    env.ALLOW_INSECURE_LOCAL_API === 'true' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(api.hostname);
  if (
    (api.protocol !== 'https:' && !(api.protocol === 'http:' && local)) ||
    api.username ||
    api.password ||
    api.search ||
    api.hash ||
    !api.pathname.replace(/\/$/, '').endsWith('/api/print-agent')
  ) {
    throw new Error(
      'PRINT_AGENT_API_URL must be HTTPS, end in /api/print-agent, and have no credentials, query or fragment.'
    );
  }
  const token = env.PRINT_AGENT_TOKEN?.trim();
  if (!token || token.length < 32 || token.length > 512 || /\s/.test(token))
    throw new Error(
      'Set PRINT_AGENT_TOKEN to the key created in Tavomint printer settings.'
    );
  const printers = {};
  for (const [kind, prefix] of [
    ['kot', 'KOT'],
    ['receipt', 'BILL'],
  ]) {
    const host = env[`${prefix}_PRINTER_HOST`]?.trim();
    if (!privateIPv4(host))
      throw new Error(
        `${prefix}_PRINTER_HOST must be the printer's private LAN IPv4 address (10.x, 172.16–31.x or 192.168.x), not its model name.`
      );
    printers[kind] = {
      host,
      port: port(env[`${prefix}_PRINTER_PORT`], `${prefix}_PRINTER_PORT`),
    };
  }
  const stateDir = path.resolve(
    env.PRINT_AGENT_STATE_DIR ||
      (env.LOCALAPPDATA
        ? path.join(env.LOCALAPPDATA, 'Tavomint', 'PrintAgent')
        : '.state')
  );
  return {
    api: api.href.replace(/\/$/, ''),
    token,
    printers,
    stateDir,
    pollMs: 5000,
  };
}

export function validateJob(job) {
  if (
    !job ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(String(job.id)) ||
    !['kot', 'receipt'].includes(job.kind) ||
    ![80, 58].includes(job.paperWidth) ||
    typeof job.leaseToken !== 'string' ||
    job.leaseToken.length < 20 ||
    job.leaseToken.length > 512 ||
    typeof job.html !== 'string' ||
    Buffer.byteLength(job.html) > 2 * 1024 * 1024 ||
    !Number.isFinite(Date.parse(job.leaseExpiresAt))
  ) {
    throw new Error(
      'The cloud returned an invalid print job. No printer data was sent.'
    );
  }
  return { ...job, id: String(job.id) };
}
