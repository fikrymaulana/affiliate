import { AI_PROVIDERS, knownPrice, type AiProvider } from '@autopilot/contracts';
import type { RouteKit } from '../app.js';
import { actor, status, time } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, formGuard, panel, type PageContext } from '../layout.js';
import type { AiCredential, AiCredentialList, AiCredentialTest } from '../types.js';

const PROVIDERS = Object.entries(AI_PROVIDERS) as [AiProvider, (typeof AI_PROVIDERS)[AiProvider]][];
const providerLabel = (p: AiProvider) => AI_PROVIDERS[p].label;
const enc = encodeURIComponent;

/** One datalist per provider: suggested model IDs, any other ID may still be typed. */
const datalists = html`${PROVIDERS.map(
  ([p, info]) =>
    html`<datalist id="models-${p}">${info.models.map((m) => html`<option value="${m.id}"></option>`)}</datalist>`,
)}`;

function price(c: AiCredential): string {
  if (c.inputPricePerMTok !== null && c.outputPricePerMTok !== null)
    return `$${c.inputPricePerMTok} / $${c.outputPricePerMTok} per M tokens (entered)`;
  const known = knownPrice(c.provider, c.model);
  return known ? `$${known.input} / $${known.output} per M tokens (list price)` : 'price unknown';
}

function testState(c: AiCredential): Html {
  if (c.lastTestOk === null) return html`<span class="muted">not tested</span>`;
  return html`${status(c.lastTestOk ? 'pass' : 'fail', c.lastTestOk ? 'works' : 'failed')} <span class="muted">${time(c.lastTestedAt)}</span>`;
}

function pricesFields(id: string, c?: AiCredential): Html {
  return html`<div class="row-form">
    <div class="field"><label for="${id}-in">Input price (USD per million tokens)</label>
      <input id="${id}-in" name="inputPrice" type="number" min="0" max="1000" step="0.0001" inputmode="decimal" value="${c?.inputPricePerMTok ?? ''}" /></div>
    <div class="field"><label for="${id}-out">Output price (USD per million tokens)</label>
      <input id="${id}-out" name="outputPrice" type="number" min="0" max="1000" step="0.0001" inputmode="decimal" value="${c?.outputPricePerMTok ?? ''}" /></div>
  </div>`;
}

const MODES: [string, string][] = [
  ['json_schema', 'JSON schema (strict), when the service supports it'],
  ['json_object', 'JSON mode, schema written into the prompt'],
];

const host = (url: string | null) => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return url ?? '';
  }
};

/** Base URL and output mode, used only by OpenAI-compatible entries. */
function endpointFields(id: string, c?: AiCredential): Html {
  return html`<div class="field"><label for="${id}-base">Base URL</label>
      <input id="${id}-base" name="baseUrl" type="url" maxlength="300" placeholder="https://openrouter.ai/api/v1" value="${c?.baseUrl ?? ''}" spellcheck="false" autocapitalize="none" />
      <span class="hint">The part before /chat/completions. The key is sent only here; redirects are refused.${c ? ' Changing it needs the key entered again.' : ' Use https; plain http only for a server on your own network.'}</span></div>
    <div class="field"><label for="${id}-mode">How to ask for JSON</label>
      <select id="${id}-mode" name="structuredOutput">${MODES.map(([v, l]) => html`<option value="${v}" ${v === (c?.structuredOutput ?? 'json_schema') ? html`selected` : ''}>${l}</option>`)}</select>
      <span class="hint">If runs fail with "did not match the expected shape", try JSON mode.</span></div>`;
}

function chooser(ctx: PageContext, list: AiCredentialList): Html {
  const none = !list.items.some((c) => c.active);
  const fallback = list.fallback
    ? `Use the server key (${providerLabel(list.fallback.provider)}, ${list.fallback.model}).`
    : 'The writer is off.';
  return html`<form method="post" action="/settings/ai/active" data-autosubmit>
    ${formGuard(ctx)}
    <fieldset class="choices">
      <legend class="visually-hidden">Active AI key</legend>
      ${list.items.map(
        (c) => html`<label class="choice ${c.active ? 'choice-on' : ''}">
          <input type="radio" name="credentialId" value="${c.id}" ${c.active ? html`checked` : ''} />
          <span class="grow"><strong>${c.label}</strong> ${c.active ? status('active', 'active') : ''}<br />
            <span class="muted">${providerLabel(c.provider)}${c.baseUrl ? ` (${host(c.baseUrl)})` : ''} · <code>${c.model}</code> · key ${c.keyHint} · ${price(c)}</span></span>
          <span>${testState(c)}</span>
        </label>`,
      )}
      <label class="choice ${none ? 'choice-on' : ''}">
        <input type="radio" name="credentialId" value="" ${none ? html`checked` : ''} />
        <span class="grow"><strong>None</strong><br /><span class="muted">${fallback}</span></span>
      </label>
    </fieldset>
    <div class="actions"><button class="btn btn-primary" type="submit">Use the selected key</button></div>
  </form>`;
}

function entryPanel(ctx: PageContext, c: AiCredential): Html {
  return html`<li>
    <div class="grow">
      <strong>${c.label}</strong> <span class="muted">${providerLabel(c.provider)}${c.baseUrl ? html` · <code>${c.baseUrl}</code>` : ''} · <code>${c.model}</code> · key ${c.keyHint}</span><br />
      <span class="muted">Added by ${actor(c.createdBy)} ${time(c.createdAt)}.</span>
      ${c.lastTestMessage ? html`<br /><span class="${c.lastTestOk ? 'muted' : ''}">Last test: ${c.lastTestMessage}</span>` : ''}
      <div class="actions">
        ${actionButton(ctx, `/settings/ai/${c.id}/test`, 'Test', { small: true })}
        ${actionButton(ctx, `/settings/ai/${c.id}/remove`, 'Remove', { small: true, style: 'danger', confirm: `Remove "${c.label}"? Its stored key is destroyed.` })}
      </div>
      <details>
        <summary>Edit, or change the model</summary>
        <form class="form-grid" method="post" action="/settings/ai/${c.id}">
          ${formGuard(ctx)}
          <div class="field"><label for="e-${c.id}-label">Name</label><input id="e-${c.id}-label" name="label" type="text" maxlength="80" required value="${c.label}" /></div>
          <div class="field"><label for="e-${c.id}-model">Model</label><input id="e-${c.id}-model" name="model" type="text" maxlength="120" required list="models-${c.provider}" value="${c.model}" spellcheck="false" autocapitalize="none" /></div>
          ${c.provider === 'openai_compatible' ? endpointFields(`e-${c.id}`, c) : ''}
          ${pricesFields(`e-${c.id}`, c)}
          <div class="field"><label for="e-${c.id}-key">Replace the key (optional)</label><input id="e-${c.id}-key" name="apiKey" type="password" autocomplete="off" spellcheck="false" /><span class="hint">Leave empty to keep the current key.</span></div>
          <div class="actions"><button class="btn" type="submit">Save</button></div>
        </form>
      </details>
      <details>
        <summary>Add another model with this key</summary>
        <form class="row-form" method="post" action="/settings/ai">
          ${formGuard(ctx)}<input type="hidden" name="provider" value="${c.provider}" /><input type="hidden" name="copyKeyFrom" value="${c.id}" />${c.baseUrl ? html`<input type="hidden" name="baseUrl" value="${c.baseUrl}" /><input type="hidden" name="structuredOutput" value="${c.structuredOutput ?? 'json_schema'}" />` : ''}
          <div class="field"><label for="c-${c.id}-model">Model</label><input id="c-${c.id}-model" name="model" type="text" maxlength="120" required list="models-${c.provider}" spellcheck="false" autocapitalize="none" /></div>
          <div class="field"><label for="c-${c.id}-label">Name</label><input id="c-${c.id}-label" name="label" type="text" maxlength="80" placeholder="${c.label} (other model)" /></div>
          <button class="btn" type="submit">Add</button>
        </form>
      </details>
    </div>
  </li>`;
}

function addForm(ctx: PageContext, disabled: boolean): Html {
  return html`<form class="panel" method="post" action="/settings/ai">
    <header><h2>Add a key</h2><p>The key is encrypted on the server and never shown again; only its last four characters are.</p></header>
    ${formGuard(ctx)}
    <fieldset class="panel-body form-grid" ${disabled ? html`disabled` : ''}>
      <div class="field"><label for="a-provider">Provider</label>
        <select id="a-provider" name="provider" data-model-list="a-model">${PROVIDERS.map(([p, info]) => html`<option value="${p}">${info.label}</option>`)}</select>
        <span class="hint">${PROVIDERS.map(([, info]) => html`<span>${info.label}: ${info.keyHint}</span><br />`)}</span></div>
      <div class="field"><label for="a-label">Name</label><input id="a-label" name="label" type="text" maxlength="80" required placeholder="For example: Claude, main account" /></div>
      <div class="field"><label for="a-key">API key</label><input id="a-key" name="apiKey" type="password" required autocomplete="off" spellcheck="false" /></div>
      <div class="field"><label for="a-model">Model</label><input id="a-model" name="model" type="text" maxlength="120" required list="models-anthropic" spellcheck="false" autocapitalize="none" />
        <span class="hint">Pick a suggestion or type the model ID exactly as the provider lists it.</span></div>
      <fieldset class="form-grid sub" data-for-provider="openai_compatible">
        <legend>OpenAI-compatible endpoint only</legend>
        ${endpointFields('a')}
      </fieldset>
      ${pricesFields('a')}
      <p class="hint">Prices are needed for models the app has no list price for (all OpenAI, Gemini and other endpoints), so spending counts toward the monthly AI budget. Enter 0 and 0 for a free self-hosted model. Leave them empty for the suggested Claude models.</p>
      <label class="check"><input type="checkbox" name="activate" value="true" /> Make it the active key</label>
      <div class="actions"><button class="btn btn-primary" type="submit">Add key</button></div>
    </fieldset>
  </form>`;
}

const num = (v: string | undefined) => (v && v.trim() !== '' ? Number(v) : undefined);

export function aiRoutes(routes: RouteKit): void {
  routes.get(
    '/settings/ai',
    async (ctx) => {
      const list = await ctx.api.get<AiCredentialList>('/ai/credentials');
      return ctx.render(
        { title: 'AI keys', nav: 'ai' },
        html`<div class="page-head"><div>
            <h1>AI keys</h1>
            <p>The Creative Studio writes with the active key and model. Switching takes effect on the next run.</p>
          </div></div>
          ${list.storageReady ? '' : html`<p class="flash flash-error" role="alert">Keys can't be stored: the server has no SECRETS_ENCRYPTION_KEY. Set it in .env and restart.</p>`}
          ${datalists}
          <div class="grid-2">
            <div class="stack">
              ${panel(
                'Active key',
                list.items.length || list.fallback
                  ? html`<div class="panel-body">${chooser(ctx, list)}</div>`
                  : html`<p class="empty">No keys yet. Add one to let the Creative Studio write.</p>`,
                { note: 'Pick one; the writer uses it from its next run.' },
              )}
              ${list.items.length ? panel('Keys', html`<ul class="rows">${list.items.map((c) => entryPanel(ctx, c))}</ul>`) : ''}
            </div>
            <div class="stack">${addForm(ctx, !list.storageReady)}</div>
          </div>`,
      );
    },
    { role: 'owner' },
  );

  routes.post(
    '/settings/ai',
    async (ctx) => {
      const f = ctx.form;
      const provider = (f.provider ?? '') as AiProvider;
      const model = (f.model ?? '').trim();
      await ctx.api.send(
        'POST',
        '/ai/credentials',
        {
          provider,
          model,
          label: f.label?.trim() || `${AI_PROVIDERS[provider]?.label ?? provider} · ${model}`,
          ...(f.copyKeyFrom ? { copyKeyFrom: f.copyKeyFrom } : { apiKey: f.apiKey ?? '' }),
          ...(provider === 'openai_compatible'
            ? {
                baseUrl: f.baseUrl ?? '',
                structuredOutput:
                  f.structuredOutput === 'json_object' ? 'json_object' : 'json_schema',
              }
            : {}),
          ...(num(f.inputPrice) !== undefined ? { inputPricePerMTok: num(f.inputPrice) } : {}),
          ...(num(f.outputPrice) !== undefined ? { outputPricePerMTok: num(f.outputPrice) } : {}),
          ...(f.activate === 'true' ? { activate: true } : {}),
        },
        { idempotencyKey: f._idem },
      );
      return ctx.back('/settings/ai', { kind: 'ok', text: 'Key added. Use Test to check it.' });
    },
    { role: 'owner' },
  );

  routes.post(
    '/settings/ai/active',
    async (ctx) => {
      const id = ctx.form.credentialId || null;
      const list = await ctx.api.send<AiCredentialList>(
        'PUT',
        '/ai/active-credential',
        { credentialId: id },
        { idempotencyKey: ctx.form._idem },
      );
      const active = list.items.find((c) => c.active);
      return ctx.back('/settings/ai', {
        kind: 'ok',
        text: active
          ? `Now writing with ${active.label} (${active.model}).`
          : 'No key is active; the server key applies, if set.',
      });
    },
    { role: 'owner' },
  );

  routes.post(
    '/settings/ai/:id',
    async (ctx) => {
      const f = ctx.form;
      await ctx.api.send(
        'PATCH',
        `/ai/credentials/${enc(ctx.params.id ?? '')}`,
        {
          label: f.label,
          model: f.model?.trim(),
          inputPricePerMTok: num(f.inputPrice) ?? null,
          outputPricePerMTok: num(f.outputPrice) ?? null,
          ...(f.apiKey?.trim() ? { apiKey: f.apiKey.trim() } : {}),
          ...(f.baseUrl?.trim() ? { baseUrl: f.baseUrl.trim() } : {}),
          ...(f.structuredOutput === 'json_object' || f.structuredOutput === 'json_schema'
            ? { structuredOutput: f.structuredOutput }
            : {}),
        },
        { idempotencyKey: f._idem },
      );
      return ctx.back('/settings/ai', { kind: 'ok', text: 'Saved.' });
    },
    { role: 'owner' },
  );

  routes.post(
    '/settings/ai/:id/test',
    async (ctx) => {
      const r = await ctx.api.send<AiCredentialTest>(
        'POST',
        `/ai/credentials/${enc(ctx.params.id ?? '')}/test`,
        undefined,
        { idempotencyKey: ctx.form._idem },
      );
      return ctx.back('/settings/ai', {
        kind: r.ok ? 'ok' : 'error',
        text: r.ok ? r.message : `Test failed: ${r.message}`,
      });
    },
    { role: 'owner' },
  );

  routes.post(
    '/settings/ai/:id/remove',
    async (ctx) => {
      await ctx.api.send('DELETE', `/ai/credentials/${enc(ctx.params.id ?? '')}`, undefined, {
        idempotencyKey: ctx.form._idem,
      });
      return ctx.back('/settings/ai', { kind: 'ok', text: 'Key removed and destroyed.' });
    },
    { role: 'owner' },
  );
}
