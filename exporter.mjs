import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_PATH = '~/.config/orca-otlp/config.json';
const REQUEST_TIMEOUT_MS = 5_000;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEndpoint(value) {
  // Inspect the raw URL too, since parsing can remove empty queries and user info.
  if (typeof value !== 'string' || /[\s\\?#]/u.test(value)) return null;
  const authority = /^https?:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  return URL.canParse(value) ? new URL(value).href : null;
}

export async function loadConfig() {
  let metadata;
  let source;
  try {
    const path = join(homedir(), '.config', 'orca-otlp', 'config.json');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      // Use the same descriptor for checking the mode and reading the file.
      metadata = await file.stat();
      if (metadata.isFile()) source = await file.readFile('utf8');
    } finally {
      await file.close();
    }
  } catch {
    throw new Error(`Unable to read Orca OTLP configuration at ${CONFIG_PATH}.`);
  }
  if (source === undefined) throw new Error('Orca OTLP configuration must be a regular file.');

  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error('Orca OTLP configuration contains invalid JSON.');
  }
  if (!isObject(parsed)) throw new Error('Orca OTLP configuration must be a JSON object.');

  const endpoint = parseEndpoint(parsed.endpoint);
  if (endpoint === null) {
    throw new Error('Orca OTLP endpoint must be an HTTP or HTTPS base URL without credentials, a query, or a fragment.');
  }

  const { stream = 'orca', authorization } = parsed;
  if (typeof stream !== 'string' || stream.length === 0 || stream !== stream.trim() || /[^\x20-\x7e]/u.test(stream)) {
    throw new Error('Orca OTLP stream must be a nonempty printable ASCII header value without surrounding whitespace.');
  }
  if (authorization === undefined) return { endpoint, stream };

  if (typeof authorization !== 'string' || !/^(?:Basic|Bearer) [A-Za-z0-9._~+/-]+=*$/u.test(authorization)) {
    throw new Error('Orca OTLP authorization must be a Basic or Bearer credential.');
  }
  if ((metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid()) {
    throw new Error('Orca OTLP configuration with authorization must be owned by the current user and private (chmod 600).');
  }
  return { endpoint, stream, authorization };
}

function checkResponse(text) {
  if (text.trim() === '') return;

  const invalidResponse = () => new Error('Orca OTLP endpoint returned an invalid JSON logs response.');
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw invalidResponse();
  }
  if (!isObject(payload)) throw invalidResponse();

  const partialSuccess = payload.partialSuccess ?? payload.partial_success;
  if (partialSuccess == null) return;
  if (!isObject(partialSuccess)) throw invalidResponse();

  const rejected = partialSuccess.rejectedLogRecords ?? partialSuccess.rejected_log_records ?? 0;
  if (typeof rejected === 'string' ? !/^\d+$/u.test(rejected) : !Number.isInteger(rejected) || rejected < 0) {
    throw invalidResponse();
  }
  if (typeof rejected === 'string' ? /[1-9]/u.test(rejected) : rejected > 0) {
    throw new Error('Orca OTLP endpoint rejected log records in a partial success response.');
  }
}

export async function sendLogs(config, records) {
  let body;
  try {
    body = JSON.stringify({
      resourceLogs: [{
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'orca' } }],
        },
        scopeLogs: [{ scope: { name: 'orca-otlp' }, logRecords: records }],
      }],
    });
  } catch {
    throw new Error('Unable to encode Orca OTLP log records as JSON.');
  }

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestError = () => new Error(signal.aborted
    ? 'Orca OTLP logs request timed out.'
    : 'Orca OTLP logs request failed.');

  let response;
  try {
    const headers = { 'content-type': 'application/json', 'stream-name': config.stream };
    if (config.authorization !== undefined) headers.authorization = config.authorization;
    const url = `${config.endpoint.replace(/\/+$/u, '')}/v1/logs`;
    response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'manual' });
  } catch {
    throw requestError();
  }
  if (!response.ok) {
    // Manual redirect handling exposes the HTTP status without following Location.
    void response.body?.cancel().catch(() => {});
    throw new Error(`Orca OTLP logs request returned HTTP ${response.status}.`);
  }

  let text;
  try {
    text = await response.text();
  } catch {
    throw requestError();
  }
  checkResponse(text);
}
