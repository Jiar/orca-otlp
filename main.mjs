import { createHash } from 'node:crypto';
import { loadConfig, sendLogs } from './exporter.mjs';

const MAX_PENDING = 256;
const BATCH_SIZE = 32;
const MAX_TIMESTAMP_MILLIS = 18_446_744_073_709;
let stopWorker;

export default function activate(orca) {
  const pending = [];
  let accepting = true;
  let configUnavailable = false;
  let reportedFull = false;
  let draining;

  function log(message) {
    try {
      orca.log(message);
    } catch {
      // Logging cannot block delivery or shutdown if the host disconnects.
    }
  }

  const configReady = loadConfig().catch((error) => {
    configUnavailable = true;
    log(`Orca OTLP disabled. Check ~/.config/orca-otlp/config.json and restart the worker. ${error.message}`);
    return null;
  });

  async function drain() {
    try {
      const config = await configReady;
      if (!config) {
        pending.length = 0;
        return;
      }

      while (pending.length > 0) {
        const batch = pending.splice(0, BATCH_SIZE);
        reportedFull = false;
        try {
          await sendLogs(config, batch);
          log(`Orca OTLP sent ${batch.length} log record(s).`);
        } catch (error) {
          log(`Orca OTLP dropped ${batch.length} log record(s) after an export failure. ${error.message}`);
        }
      }
    } finally {
      draining = undefined;
    }
  }

  function subscribe(event, project) {
    return orca.events.on(event, (payload) => {
      if (!accepting || configUnavailable) return;
      if (pending.length >= MAX_PENDING) {
        if (!reportedFull) {
          reportedFull = true;
          log(`Orca OTLP queue full (${MAX_PENDING} pending records). Dropping new events.`);
        }
        return;
      }

      const attributes = [];
      project(payload, attributes);
      const timestamp = event === 'agent.status.changed' ? payload.receivedAt : undefined;
      const millis = Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= MAX_TIMESTAMP_MILLIS
        ? timestamp
        : Date.now();
      pending.push({
        timeUnixNano: (BigInt(millis) * 1_000_000n).toString(),
        eventName: event,
        severityNumber: 9,
        severityText: 'INFO',
        body: { stringValue: event },
        attributes,
      });
      draining ??= drain();
    });
  }

  const subscriptions = [
    subscribe('workspace.created', (payload, attributes) => {
      addWorkspaceIds(attributes, payload);
      addString(attributes, 'orca.workspace.kind', payload.kind);
      addString(attributes, 'orca.workspace.branch', payload.branch);
    }),
    subscribe('workspace.removed', (payload, attributes) => {
      addWorkspaceIds(attributes, payload);
      addString(attributes, 'orca.workspace.kind', payload.kind);
    }),
    subscribe('agent.status.changed', (payload, attributes) => {
      addWorkspaceIds(attributes, payload);
      addIdentifier(attributes, 'orca.agent.pane_key', payload.paneKey);
      addIdentifier(attributes, 'orca.agent.terminal_id', payload.terminalId);
      addIdentifier(attributes, 'orca.agent.session_id', payload.sessionId);
      addString(attributes, 'orca.agent.state', payload.state);
      addString(attributes, 'orca.agent.main_state', payload.mainAgent?.state);
      addString(attributes, 'orca.agent.outcome', payload.mainAgent?.outcome);
    }),
  ];

  stopWorker = async () => {
    accepting = false;
    for (const subscription of subscriptions) subscription.dispose();
    await draining;
  };
}

export async function deactivate() {
  const stop = stopWorker;
  stopWorker = undefined;
  await stop?.();
}

function addWorkspaceIds(attributes, { workspaceId, workspaceListId }) {
  addIdentifier(attributes, 'orca.workspace.id', workspaceId);
  addIdentifier(attributes, 'orca.workspace.list_id', workspaceListId);
}

function addIdentifier(attributes, key, value) {
  if (typeof value !== 'string') return;
  // Orca can embed filesystem paths in workspace and terminal handles.
  if (/[\\/]/.test(value)) {
    value = `sha256:${createHash('sha256').update(value).digest('hex')}`;
  }
  addString(attributes, key, value);
}

function addString(attributes, key, value) {
  if (typeof value === 'string') attributes.push({ key, value: { stringValue: value } });
}
