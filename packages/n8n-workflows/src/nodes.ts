import { createHash } from 'node:crypto';

/** One node of an n8n workflow export. */
export interface N8nNode {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown>;
  credentials?: Record<string, { id: string; name: string }>;
  onError?: 'continueRegularOutput';
  notes?: string;
}

export interface N8nWorkflow {
  id: string;
  name: string;
  active: false;
  nodes: N8nNode[];
  connections: Record<string, { main: { node: string; type: 'main'; index: 0 }[][] }>;
  settings: {
    executionOrder: 'v1';
    timezone: string;
    errorWorkflow?: string;
    saveManualExecutions: true;
  };
  pinData: Record<string, never>;
  meta: { templateCredsSetupCompleted: false };
  tags: { name: string }[];
}

/**
 * Credentials are referenced by name and placeholder id. n8n stores secrets itself; the exports
 * never contain one. After import, each node is linked to the credential of the same name.
 */
export const API_CREDENTIAL = {
  httpHeaderAuth: { id: 'autopilot-api-key', name: 'Autopilot API (automation key)' },
};
export const TELEGRAM_CREDENTIAL = {
  telegramApi: { id: 'autopilot-telegram', name: 'Autopilot Telegram bot' },
};

/** Base URL of the API (without /v1), from the n8n environment. */
export const API = '{{ $env.AUTOPILOT_API_BASE_URL }}/v1';

/** A stable UUID-shaped id, so regenerating an export does not churn its node ids. */
export function stableId(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Builds a workflow: nodes are laid out left to right in the order added. */
export class Flow {
  readonly nodes: N8nNode[] = [];
  readonly connections: N8nWorkflow['connections'] = {};
  private column = 0;
  private readonly workflowId: string;

  constructor(workflowId: string) {
    this.workflowId = workflowId;
  }

  add(node: Omit<N8nNode, 'id' | 'position'>, row = 0): string {
    if (this.nodes.some((n) => n.name === node.name))
      throw new Error(`duplicate node name: ${node.name}`);
    this.nodes.push({
      ...node,
      id: stableId(this.workflowId, node.name),
      position: [240 + this.column * 240, 300 + row * 200],
    });
    this.column += 1;
    return node.name;
  }

  /** Connects `from` (output `output`) to `to`. */
  link(from: string, to: string, output = 0): void {
    const outputs = (this.connections[from] ??= { main: [] }).main;
    while (outputs.length <= output) outputs.push([]);
    outputs[output]?.push({ node: to, type: 'main', index: 0 });
  }

  /** Adds nodes in sequence, each connected to the previous. */
  chain(...names: string[]): void {
    for (let i = 1; i < names.length; i++) this.link(names[i - 1] as string, names[i] as string);
  }
}

// ---- node builders -----------------------------------------------------------------------

export function schedule(name: string, cron: string): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.scheduleTrigger',
    typeVersion: 1.2,
    parameters: { rule: { interval: [{ field: 'cronExpression', expression: cron }] } },
  };
}

export function code(name: string, jsCode: string): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    parameters: { jsCode: jsCode.trim() },
  };
}

interface ApiCall {
  method: 'GET' | 'POST';
  /** Path below /v1, may contain n8n expressions, e.g. `/reports/{{ $json.reportId }}`. */
  path: string;
  /** n8n expression (without `={{ }}`) producing the JSON body. */
  body?: string;
  /** n8n expression (without `={{ }}`) producing the Idempotency-Key; required for writes. */
  idempotencyKey?: string;
  /** Keep going if the call fails (used only where a failure must not stop a notification). */
  continueOnFail?: boolean;
}

/** An authenticated API call. Writes always send an Idempotency-Key derived from the slot. */
export function api(name: string, call: ApiCall): Omit<N8nNode, 'id' | 'position'> {
  if (call.method !== 'GET' && !call.idempotencyKey)
    throw new Error(`${name}: writes need an idempotency key`);
  return {
    name,
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    parameters: {
      method: call.method,
      url: `=${API}${call.path}`,
      authentication: 'genericCredentialType',
      genericAuthType: 'httpHeaderAuth',
      ...(call.idempotencyKey
        ? {
            sendHeaders: true,
            headerParameters: {
              parameters: [{ name: 'Idempotency-Key', value: `={{ ${call.idempotencyKey} }}` }],
            },
          }
        : {}),
      ...(call.body
        ? { sendBody: true, specifyBody: 'json', jsonBody: `={{ JSON.stringify(${call.body}) }}` }
        : {}),
      options: {},
    },
    credentials: API_CREDENTIAL,
    ...(call.continueOnFail ? { onError: 'continueRegularOutput' as const } : {}),
  };
}

export function wait(name: string, seconds: number): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.wait',
    typeVersion: 1.1,
    parameters: { resume: 'timeInterval', amount: seconds, unit: 'seconds' },
  };
}

/** Routes items with a true boolean `field` to output 0, others to output 1. */
export function ifTrue(name: string, field: string): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [
          {
            id: stableId(name, field),
            leftValue: `={{ $json.${field} }}`,
            rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
  };
}

/** Sends `$json.text` to the owner's Telegram chat. Plain text: no parse mode to escape for. */
export function telegram(name: string): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.telegram',
    typeVersion: 1.2,
    parameters: {
      chatId: '={{ $env.AUTOPILOT_TELEGRAM_CHAT_ID }}',
      text: '={{ $json.text }}',
      additionalFields: { appendAttribution: false, disable_web_page_preview: true },
    },
    credentials: TELEGRAM_CREDENTIAL,
  };
}

export function note(name: string, content: string): Omit<N8nNode, 'id' | 'position'> {
  return {
    name,
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    parameters: { content, height: 240, width: 420 },
  };
}
