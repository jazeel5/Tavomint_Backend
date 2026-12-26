import { isIP } from 'node:net';
import path from 'node:path';

const printerKeyPattern = /^[a-z][a-z0-9_-]{0,39}$/;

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
export function stateDirectory(env = process.env) {
  const profile = agentProfile(env);
  const configured = env.PRINT_AGENT_STATE_DIR?.trim();
  const defaultDirectory = env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'Tavomint', 'PrintAgent')
    : '.state';
  if (
    profile &&
    (!configured ||
      !path.isAbsolute(configured) ||
      /^[/\\]{2}/.test(configured) ||
      /%[^%]+%/.test(configured) ||
      path.resolve(configured).toLowerCase() ===
        path.resolve(defaultDirectory).toLowerCase())
  )
    throw new Error(
      'A named PRINT_AGENT_PROFILE requires its own absolute local PRINT_AGENT_STATE_DIR, separate from the default journal. Use a different folder for each company; do not use a network share or unexpanded environment variables.'
    );
  return path.resolve(configured || defaultDirectory);
}
export function agentProfile(env = process.env) {
  const profile = env.PRINT_AGENT_PROFILE?.trim() || '';
  if (profile && !/^[a-z][a-z0-9-]{0,31}$/.test(profile))
    throw new Error(
      'PRINT_AGENT_PROFILE must start with a lowercase letter and use only lowercase letters, numbers or hyphens, up to 32 characters.'
    );
  return profile;
}
export function startupEntryName(env = process.env) {
  const profile = agentProfile(env);
  return `TavomintPrintAgent${profile ? `-${profile}` : ''}`;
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
  if (env.KITCHEN_PRINTERS?.trim()) {
    let kitchens;
    try {
      kitchens = JSON.parse(env.KITCHEN_PRINTERS);
    } catch {
      throw new Error(
        'KITCHEN_PRINTERS must be a JSON object mapping each kitchen printer key to {"host":"192.168.x.x","port":9100}.'
      );
    }
    if (
      !kitchens ||
      typeof kitchens !== 'object' ||
      Array.isArray(kitchens) ||
      Object.keys(kitchens).length > 20
    )
      throw new Error(
        'KITCHEN_PRINTERS must be an object with at most 20 kitchens.'
      );
    for (const [key, target] of Object.entries(kitchens)) {
      if (!printerKeyPattern.test(key) || ['kot', 'receipt'].includes(key))
        throw new Error(
          'Kitchen printer keys must start with a lowercase letter, use only lowercase letters, numbers, underscores or hyphens, and be at most 40 characters. The keys kot and receipt are reserved.'
        );
      if (
        !target ||
        typeof target !== 'object' ||
        Array.isArray(target) ||
        Object.keys(target).some((name) => !['host', 'port'].includes(name)) ||
        typeof target.host !== 'string' ||
        !privateIPv4(target.host.trim()) ||
        (target.port !== undefined &&
          (!Number.isInteger(target.port) ||
            target.port < 1 ||
            target.port > 65535))
      )
        throw new Error(
          'Each KITCHEN_PRINTERS entry must contain a private LAN IPv4 host and an optional numeric port from 1 to 65535.'
        );
      printers[key] = { host: target.host.trim(), port: target.port ?? 9100 };
    }
  }
  return {
    api: api.href.replace(/\/$/, ''),
    token,
    printers,
    profile: agentProfile(env),
    stateDir: stateDirectory(env),
    pollMs: 5000,
  };
}

export function validateJob(job) {
  // Missing keys belong to older cloud deployments. An explicit unknown or
  // malformed key must never silently fall back to the general KOT printer.
  const printerKey = job?.printerKey === undefined ? job?.kind : job.printerKey;
  if (
    !job ||
    typeof job.id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(job.id) ||
    !['kot', 'receipt'].includes(job.kind) ||
    typeof printerKey !== 'string' ||
    !printerKeyPattern.test(printerKey) ||
    ![80, 58].includes(job.paperWidth) ||
    typeof job.leaseToken !== 'string' ||
    job.leaseToken.length < 20 ||
    job.leaseToken.length > 512 ||
    typeof job.html !== 'string' ||
    Buffer.byteLength(job.html) > 2 * 1024 * 1024 ||
    typeof job.leaseExpiresAt !== 'string' ||
    !Number.isFinite(Date.parse(job.leaseExpiresAt))
  ) {
    throw new Error(
      'The cloud returned an invalid print job. No printer data was sent.'
    );
  }
  return { ...job, printerKey };
}
