import type { RouteKit } from '../app.js';
import { ApiError } from '../api.js';
import { actor, status, time, words } from '../format.js';
import { html, type Html } from '../html.js';
import { actionButton, filters, formGuard, nextPage, panel, type PageContext } from '../layout.js';
import type {
  Campaign,
  CreativeAsset,
  CreativeConcept,
  CreativeProject,
  CreativeProjectSummary,
  CreativePromptSet,
  CreativeRevision,
  CreativeScene,
  CreativeSettings,
  CreativeStoryboard,
  JobAccepted,
  Niche,
  Page,
  Product,
} from '../types.js';

/** Largest file the dashboard accepts; the API allows the same. */
export const UPLOAD_LIMIT = 100 * 1024 * 1024;

const STYLES: [string, string][] = [
  ['faceless_showcase', 'Faceless product showcase'],
  ['ugc', 'UGC-style'],
  ['demonstration', 'Product demonstration'],
  ['problem_solution', 'Problem and solution'],
  ['educational', 'Educational'],
  ['storytelling', 'Storytelling'],
  ['comparison', 'Comparison'],
  ['unboxing', 'Unboxing'],
];
const styleLabel = (s: string | null) => STYLES.find(([v]) => v === s)?.[1] ?? 'Writer recommends';
const TONES = ['casual', 'persuasive', 'educational', 'entertaining', 'professional'];
const TOOLS: [CreativePromptSet['target'], string][] = [
  ['google_flow', 'Google Flow'],
  ['gemini_veo', 'Gemini / Veo'],
  ['generic', 'Any video tool'],
];
const ASSET_KINDS: [CreativeAsset['kind'], string][] = [
  ['product_image', 'Product image'],
  ['reference_image', 'Reference image'],
  ['brand_asset', 'Brand asset'],
  ['logo', 'Logo'],
  ['generated_clip', 'Generated clip'],
  ['other', 'Other'],
];
const PROJECT_STATUS: Record<string, string> = {
  draft: 'set up',
  concepts_ready: 'choose a concept',
  concept_selected: 'concept chosen',
  storyboard_ready: 'storyboard ready',
  prompts_ready: 'prompts ready',
  handed_off: 'handed off',
  archived: 'archived',
};
const projectStatus = (s: string) =>
  status(
    s === 'handed_off' || s === 'prompts_ready' ? 'ready' : s === 'archived' ? 'archived' : 'draft',
    PROJECT_STATUS[s] ?? words(s),
  );

const enc = encodeURIComponent;
const lines = (text: string | undefined) =>
  (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

// ---- small form pieces -----------------------------------------------------------------------

function input(
  id: string,
  name: string,
  label: string,
  value: string | number,
  opts: { max?: number; hint?: string; type?: string; step?: string } = {},
): Html {
  return html`<div class="field">
    <label for="${id}">${label}</label>
    <input id="${id}" name="${name}" type="${opts.type ?? 'text'}" value="${value}" ${opts.max ? html`maxlength="${opts.max}"` : ''} ${opts.step ? html`step="${opts.step}" min="1" max="15"` : ''} />
    ${opts.hint ? html`<span class="hint">${opts.hint}</span>` : ''}
  </div>`;
}

function area(
  id: string,
  name: string,
  label: string,
  value: string,
  opts: { max?: number; hint?: string; rows?: number; prose?: boolean } = {},
): Html {
  return html`<div class="field">
    <label for="${id}">${label}</label>
    <textarea id="${id}" name="${name}" rows="${opts.rows ?? 3}" ${opts.max ? html`maxlength="${opts.max}"` : ''} class="${opts.prose ? 'prose' : ''}">${value}</textarea>
    ${opts.hint ? html`<span class="hint">${opts.hint}</span>` : ''}
  </div>`;
}

function select(
  id: string,
  name: string,
  label: string,
  options: [string, string][],
  current: string,
): Html {
  return html`<div class="field">
    <label for="${id}">${label}</label>
    <select id="${id}" name="${name}">
      ${options.map(([v, l]) => html`<option value="${v}" ${v === current ? html`selected` : ''}>${l}</option>`)}
    </select>
  </div>`;
}

function dl(rows: [string, string | Html | undefined | null][]): Html {
  return html`<dl class="facts">
    ${rows
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => html`<dt>${k}</dt><dd class="script">${v}</dd>`)}
  </dl>`;
}

const revisionNote = (r: CreativeRevision | null | undefined): Html =>
  r
    ? html`Version ${r.revision} · ${r.source === 'ai' ? `written by ${r.generator ?? 'the writer'}` : r.source === 'user' ? html`edited by ${actor(r.createdBy)}` : 'formatted'} ${time(r.createdAt)}`
    : html``;

// ---- sections --------------------------------------------------------------------------------

function steps(p: CreativeProject): Html {
  const sb = p.latest.storyboard;
  const items: [string, string, boolean][] = [
    ['#product', p.kind === 'growth' ? 'Topic' : 'Product', true],
    ['#direction', 'Direction', true],
    ['#concepts', 'Concepts', Boolean(p.selectedConceptId)],
    ['#storyboard', 'Storyboard', Boolean(sb)],
    ['#prompts', 'Prompts', p.latest.prompts.length > 0],
    ['#files', 'Files', p.assets.length > 0],
    ...(p.kind === 'growth'
      ? []
      : ([['#handoff', 'Hand-off', Boolean(p.contentId)]] as [string, string, boolean][])),
  ];
  return html`<nav aria-label="Steps"><ol class="steps">
    ${items.map(([href, label, done], i) => html`<li><a href="${href}">${i + 1}. ${label}</a> <span class="muted">${done ? 'done' : ''}</span></li>`)}
  </ol></nav>`;
}

/** Growth projects: what the videos are about, and the rules the writer follows. */
function topicPanel(ctx: PageContext, p: CreativeProject): Html {
  const g = p.growth;
  return panel(
    'Topic',
    html`<div class="panel-body">
      <p>${g?.niche ? html`<strong>${g.niche.name}</strong> · ` : ''}${p.market}</p>
      <form class="form-grid" method="post" action="/creative/${p.id}/topic">
        ${formGuard(ctx)}
        ${area('t-topic', 'topic', 'Topic (optional)', g?.topic ?? '', { max: 300, rows: 2, prose: true, hint: 'For example: phone battery myths, or cheap desk setup ideas. Leave empty and the writer proposes ideas for the niche.' })}
        <div class="actions"><button class="btn" type="submit" ${p.status === 'archived' ? html`disabled` : ''}>Save topic</button></div>
      </form>
      <ul class="plain">
        <li>These videos sell nothing: no links, prices or brand promotion.</li>
        <li>Every fact is listed under "Check before you film".</li>
        <li>Test results are left as [your result] for you to fill in after filming.</li>
      </ul>
    </div>`,
    {
      id: 'product',
      note: 'A growth video helps the account get followers. It never becomes an affiliate post.',
    },
  );
}

function productPanel(p: CreativeProject): Html {
  if (!p.product) return html``;
  return panel(
    'Product and evidence',
    html`<div class="panel-body">
        <p><a class="untrusted" href="/products/${p.product.id}">${p.product.title}</a>
          <span class="muted">· ${p.market} · ${p.product.currency}</span></p>
      </div>
      <ul class="rows">
        ${
          p.product.facts.length
            ? p.product.facts.map(
                (f) => html`<li><span class="grow">${f.text}</span>
                <span class="prov ${f.source === 'recorded' ? 'prov-fact' : 'prov-est'}">${f.source === 'recorded' ? 'recorded' : 'your input'}</span></li>`,
              )
            : html`<li class="muted">No facts yet.</li>`
        }
      </ul>
      ${
        p.product.missing.length
          ? html`<div class="panel-body"><p><strong>Missing information</strong></p>
            <ul class="plain">${p.product.missing.map((m) => html`<li>${m}</li>`)}</ul></div>`
          : ''
      }`,
    {
      id: 'product',
      note: 'The writer may only state these facts. Facts marked "your input" guide it but are not evidence for compliance.',
    },
  );
}

function directionPanel(ctx: PageContext, p: CreativeProject): Html {
  const s = p.settings;
  const disabled = p.status === 'archived';
  return panel(
    'Creative direction',
    html`<form method="post" action="/creative/${p.id}/settings">
      ${formGuard(ctx)}
      <fieldset class="panel-body form-grid" ${disabled ? html`disabled` : ''}>
        <p class="muted">TikTok · vertical 9:16.</p>
        ${select(
          's-language',
          'language',
          'Language',
          [
            ['id-ID', 'Indonesian'],
            ['en-US', 'English'],
          ],
          s.language,
        )}
        ${select(
          's-duration',
          'durationSeconds',
          'Video length',
          [
            ['15', '15 seconds'],
            ['30', '30 seconds'],
            ['45', '45 seconds'],
            ['60', '60 seconds'],
          ],
          String(s.durationSeconds),
        )}
        ${select('s-style', 'style', 'Content style', [['', 'Let the writer recommend'], ...STYLES], s.style ?? '')}
        ${select(
          's-tone',
          'tone',
          'Tone',
          TONES.map((t) => [t, t[0]?.toUpperCase() + t.slice(1)] as [string, string]),
          s.tone,
        )}
        ${input('s-audience', 'targetAudience', 'Target audience (optional)', s.targetAudience, { max: 300, hint: 'For example: students who commute by train.' })}
        ${input('s-objective', 'objective', 'Main objective (optional)', s.objective, { max: 300, hint: 'For example: get people to tap the product link.' })}
        ${input('s-cta', 'ctaPreference', 'Call to action (optional)', s.ctaPreference, { max: 200 })}
        ${area('s-facts', 'userFacts', 'Your facts (optional, one per line)', s.userFacts.map((f) => f.text).join('\n'), { hint: 'Things you have checked yourself, such as capacity or what is in the box. At most 10.', rows: 4, prose: true })}
        ${area('s-instructions', 'instructions', 'Other instructions (optional)', s.instructions, { max: 2000, rows: 3, prose: true })}
        <div class="actions"><button class="btn btn-primary" type="submit">Save direction</button></div>
      </fieldset>
    </form>`,
    {
      id: 'direction',
      note: 'Changes apply to the next thing you generate; nothing already written changes.',
    },
  );
}

function generateForm(
  ctx: PageContext,
  p: CreativeProject,
  step: 'concepts' | 'storyboard' | 'scene',
  label: string,
  opts: { sceneKey?: string; primary?: boolean; confirm?: string } = {},
): Html {
  const busy = Boolean(p.pendingRunId);
  return html`<form class="row-form" method="post" action="/creative/${p.id}/generate" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>
    ${formGuard(ctx)}<input type="hidden" name="step" value="${step}" />
    ${opts.sceneKey ? html`<input type="hidden" name="sceneKey" value="${opts.sceneKey}" />` : ''}
    <div class="field"><label for="g-${step}-${opts.sceneKey ?? ''}">Direction for this run (optional)</label>
      <input id="g-${step}-${opts.sceneKey ?? ''}" name="note" type="text" maxlength="500" ${busy ? html`disabled` : ''} /></div>
    <button class="btn ${opts.primary ? 'btn-primary' : ''}" type="submit" ${busy || p.status === 'archived' ? html`disabled` : ''}>${label}</button>
  </form>`;
}

function conceptCard(ctx: PageContext, p: CreativeProject, c: CreativeConcept, base: number): Html {
  const selected = p.selectedConceptId === c.id;
  const supported = !c.usp.evidenceRefs.includes('unsupported');
  return html`<article class="card ${selected ? 'card-selected' : ''}" aria-labelledby="concept-${c.id}">
    <header>
      <h3 id="concept-${c.id}">${c.title}</h3>
      <p class="muted">${styleLabel(c.style)} · ${c.durationSeconds} s ${selected ? html` · ${status('selected', 'selected')}` : ''}</p>
    </header>
    <p class="hook">${c.hook}</p>
    ${dl([
      ['What it is', c.description],
      ['Audience', c.targetAudience],
      ['Motivation', c.motivation],
      ['Angle', c.angle],
      ['Core message', c.coreMessage],
      [
        'Selling point',
        html`${c.usp.claim} <span class="prov ${supported ? 'prov-fact' : 'prov-est'}">${supported ? `cites ${c.usp.evidenceRefs.length} fact${c.usp.evidenceRefs.length === 1 ? '' : 's'}` : 'no evidence'}</span>`,
      ],
      ['Structure', html`<ol>${c.structure.map((s) => html`<li>${s}</li>`)}</ol>`],
      ['Call to action', c.cta],
      ['Visual style', c.visualStyle],
      ['Why it fits', c.rationale],
    ])}
    <div class="actions">
      ${selected ? '' : actionButton(ctx, `/creative/${p.id}/concept`, 'Use this concept', { style: 'primary', fields: { conceptId: c.id } })}
    </div>
    <details>
      <summary>Edit this concept</summary>
      <form class="form-grid" method="post" action="/creative/${p.id}/concepts/edit">
        ${formGuard(ctx)}<input type="hidden" name="conceptId" value="${c.id}" /><input type="hidden" name="base" value="${base}" />
        ${input(`c-${c.id}-title`, 'title', 'Title', c.title, { max: 120 })}
        ${select(`c-${c.id}-style`, 'style', 'Style', STYLES, c.style)}
        ${area(`c-${c.id}-hook`, 'hook', 'Hook', c.hook, { max: 300, rows: 2, prose: true })}
        ${area(`c-${c.id}-description`, 'description', 'Description', c.description, { max: 600, prose: true })}
        ${input(`c-${c.id}-audience`, 'targetAudience', 'Audience', c.targetAudience, { max: 300 })}
        ${input(`c-${c.id}-motivation`, 'motivation', 'Motivation', c.motivation, { max: 400 })}
        ${input(`c-${c.id}-angle`, 'angle', 'Angle', c.angle, { max: 300 })}
        ${area(`c-${c.id}-core`, 'coreMessage', 'Core message', c.coreMessage, { max: 400, rows: 2, prose: true })}
        ${area(`c-${c.id}-usp`, 'usp', 'Selling point', c.usp.claim, { max: 500, rows: 2, prose: true, hint: 'Keep it to what the cited facts say.' })}
        ${area(`c-${c.id}-structure`, 'structure', 'Structure (one step per line)', c.structure.join('\n'), { rows: 5, prose: true })}
        ${input(`c-${c.id}-cta`, 'cta', 'Call to action', c.cta, { max: 200 })}
        ${select(
          `c-${c.id}-duration`,
          'durationSeconds',
          'Length',
          [
            ['15', '15 s'],
            ['30', '30 s'],
            ['45', '45 s'],
            ['60', '60 s'],
          ],
          String(c.durationSeconds),
        )}
        ${area(`c-${c.id}-visual`, 'visualStyle', 'Visual style', c.visualStyle, { max: 400, rows: 2, prose: true })}
        ${area(`c-${c.id}-rationale`, 'rationale', 'Why it fits', c.rationale, { max: 600, rows: 2, prose: true })}
        <div class="actions"><button class="btn" type="submit">Save as a new version</button></div>
      </form>
    </details>
  </article>`;
}

function conceptsPanel(ctx: PageContext, p: CreativeProject): Html {
  const rev = p.latest.concepts;
  const concepts = (rev?.data.concepts ?? []) as CreativeConcept[];
  const body = concepts.length
    ? html`<div class="panel-body cards">${concepts.map((c) => conceptCard(ctx, p, c, rev?.revision ?? 1))}</div>
        <div class="panel-body">${generateForm(ctx, p, 'concepts', 'Write new concepts', { confirm: 'Write a new set of concepts? The current set stays in the history, but you will need to choose a concept again.' })}</div>`
    : html`<div class="panel-body">
        <p>${p.kind === 'growth' ? 'The writer proposes three video ideas for your topic and niche, each a different format. You choose one before the script is written.' : 'The writer proposes three concepts from the product facts and your direction. You choose one before the storyboard is written.'}</p>
        ${generateForm(ctx, p, 'concepts', p.kind === 'growth' ? 'Write ideas' : 'Write concepts', { primary: true })}
      </div>`;
  return panel('Concepts', body, { id: 'concepts', note: revisionNote(rev) });
}

function sceneBlock(
  ctx: PageContext,
  p: CreativeProject,
  s: CreativeScene,
  base: number,
  assets: CreativeAsset[],
): Html {
  const attached = assets.filter((a) => a.sceneKey === s.key);
  return html`<div class="scene">
    <span class="n">${s.number}</span>
    <div>
      <p><strong>${s.purpose || 'Scene'}</strong> <span class="muted">${s.startSeconds}–${s.endSeconds} s (${s.durationSeconds} s)</span></p>
      ${dl([
        ['Visual', s.visual],
        ['Subject and action', [s.subject, s.action].filter(Boolean).join(' · ')],
        ['Camera', s.camera],
        ['Setting', s.environment],
        ['Lighting', s.lighting],
        ['Composition', s.composition],
        ['On screen', s.onScreenText],
        ['Voice-over', s.voiceover],
        ['Sound', s.audio],
        ['Transition', s.transition],
        ['Assets needed', s.assetsNeeded],
        ['Attached files', attached.length ? attached.map((a) => a.fileName).join(', ') : ''],
      ])}
      <details>
        <summary>Edit scene ${s.number}</summary>
        <form class="form-grid" method="post" action="/creative/${p.id}/scenes/${s.key}">
          ${formGuard(ctx)}<input type="hidden" name="base" value="${base}" />
          ${input(`sc-${s.key}-duration`, 'durationSeconds', 'Length in seconds', s.durationSeconds, { type: 'number', step: '0.5', hint: 'Other scenes keep their length; the total changes.' })}
          ${input(`sc-${s.key}-purpose`, 'purpose', 'Purpose', s.purpose, { max: 200 })}
          ${area(`sc-${s.key}-visual`, 'visual', 'Visual', s.visual, { max: 1000, prose: true })}
          ${input(`sc-${s.key}-subject`, 'subject', 'Subject', s.subject, { max: 400 })}
          ${input(`sc-${s.key}-action`, 'action', 'Action', s.action, { max: 400 })}
          ${input(`sc-${s.key}-camera`, 'camera', 'Camera angle and movement', s.camera, { max: 300 })}
          ${input(`sc-${s.key}-environment`, 'environment', 'Setting', s.environment, { max: 400 })}
          ${input(`sc-${s.key}-lighting`, 'lighting', 'Lighting', s.lighting, { max: 200 })}
          ${input(`sc-${s.key}-composition`, 'composition', 'Composition', s.composition, { max: 200 })}
          ${input(`sc-${s.key}-onscreen`, 'onScreenText', 'On-screen text', s.onScreenText, { max: 200 })}
          ${area(`sc-${s.key}-voiceover`, 'voiceover', 'Voice-over', s.voiceover, { max: 600, rows: 2, prose: true })}
          ${input(`sc-${s.key}-audio`, 'audio', 'Sound or music', s.audio, { max: 300 })}
          ${input(`sc-${s.key}-transition`, 'transition', 'Transition out', s.transition, { max: 200 })}
          ${input(`sc-${s.key}-assets`, 'assetsNeeded', 'Assets needed', s.assetsNeeded, { max: 400 })}
          <div class="actions"><button class="btn" type="submit">Save as a new version</button></div>
        </form>
      </details>
      <details>
        <summary>Rewrite scene ${s.number} with the writer</summary>
        ${generateForm(ctx, p, 'scene', 'Rewrite this scene', { sceneKey: s.key })}
      </details>
    </div>
  </div>`;
}

function storyboardPanel(ctx: PageContext, p: CreativeProject): Html {
  const rev = p.latest.storyboard;
  if (!p.selectedConceptId && !rev)
    return panel('Script and storyboard', html`<p class="empty">Choose a concept first.</p>`, {
      id: 'storyboard',
    });
  if (!rev)
    return panel(
      'Script and storyboard',
      html`<div class="panel-body">
        <p>The writer turns the chosen concept into a script and scene-by-scene storyboard of ${p.settings.durationSeconds} seconds.</p>
        ${generateForm(ctx, p, 'storyboard', 'Write the storyboard', { primary: true })}
      </div>`,
      { id: 'storyboard' },
    );
  const sb = rev.data as unknown as CreativeStoryboard;
  const total = sb.scenes.at(-1)?.endSeconds ?? 0;
  const differs = Math.abs(total - p.settings.durationSeconds) > 1;
  const concepts = (p.latest.concepts?.data.concepts ?? []) as CreativeConcept[];
  const stale = p.selectedConceptId && sb.conceptId !== p.selectedConceptId;
  return panel(
    'Script and storyboard',
    html`<div class="panel-body">
        ${stale ? html`<p class="flash">This storyboard was written for another concept (${concepts.find((c) => c.id === sb.conceptId)?.title ?? sb.conceptId}). Write it again for the one you chose.</p>` : ''}
        ${differs ? html`<p class="flash">The scenes add up to ${total} s; the direction asks for ${p.settings.durationSeconds} s.</p>` : ''}
        ${dl([
          ['Title', sb.title],
          ['Script', sb.script],
          ['Caption', sb.caption],
          ['Hashtags', sb.hashtags.join(' ')],
          ['Call to action', sb.cta],
          [
            'Keep consistent',
            [
              sb.continuity.subject,
              sb.continuity.product,
              sb.continuity.wardrobe,
              sb.continuity.palette,
              sb.continuity.environment,
            ]
              .filter(Boolean)
              .join('\n'),
          ],
        ])}
        <details>
          <summary>Edit script, caption and continuity</summary>
          <form class="form-grid" method="post" action="/creative/${p.id}/storyboard">
            ${formGuard(ctx)}<input type="hidden" name="base" value="${rev.revision}" />
            ${input('sb-title', 'title', 'Title', sb.title, { max: 120 })}
            ${area('sb-script', 'script', 'Script', sb.script, { max: 4000, rows: 6, prose: true })}
            ${area('sb-caption', 'caption', 'Caption', sb.caption, { max: 1000, rows: 3, prose: true })}
            ${input('sb-hashtags', 'hashtags', 'Hashtags (separated by spaces)', sb.hashtags.join(' '))}
            ${input('sb-cta', 'cta', 'Call to action', sb.cta, { max: 200 })}
            ${input('sb-c-subject', 'c_subject', 'Subject in every scene', sb.continuity.subject, { max: 400 })}
            ${input('sb-c-product', 'c_product', 'Product in every scene', sb.continuity.product, { max: 400 })}
            ${input('sb-c-wardrobe', 'c_wardrobe', 'Wardrobe', sb.continuity.wardrobe, { max: 300 })}
            ${input('sb-c-palette', 'c_palette', 'Colour palette', sb.continuity.palette, { max: 200 })}
            ${input('sb-c-environment', 'c_environment', 'Environment', sb.continuity.environment, { max: 400 })}
            <div class="actions"><button class="btn" type="submit">Save as a new version</button></div>
          </form>
        </details>
      </div>
      <div class="panel-body">${sb.scenes.map((s) => sceneBlock(ctx, p, s, rev.revision, p.assets))}</div>
      <div class="panel-body">
        <p><strong>${p.kind === 'growth' ? 'Check before you film' : 'Claims'}</strong></p>
        ${
          p.kind === 'growth'
            ? sb.claims.length
              ? html`<p class="muted">General facts the script relies on. Check each one; change the script if it isn't true for your device or case.</p>
                <ul class="plain">${sb.claims.map((c) => html`<li>${c.claim}</li>`)}</ul>`
              : html`<p class="muted">The script states no facts.</p>`
            : sb.claims.length
              ? html`<ul class="plain">${sb.claims.map((c) => html`<li>${c.claim} <span class="prov ${c.evidenceRefs.some((r) => r.startsWith('user:')) ? 'prov-est' : 'prov-fact'}">${c.evidenceRefs.some((r) => r.startsWith('user:')) ? 'relies on your input' : 'recorded evidence'}</span></li>`)}</ul>`
              : html`<p class="muted">No factual claims.</p>`
        }
      </div>
      <div class="panel-body">${generateForm(ctx, p, 'storyboard', 'Write the storyboard again', { confirm: 'Write a new storyboard? The current one stays in the history.' })}</div>`,
    { id: 'storyboard', note: html`${revisionNote(rev)} · ${sb.scenes.length} scenes, ${total} s` },
  );
}

function promptsPanel(
  ctx: PageContext,
  p: CreativeProject,
  tool: CreativePromptSet['target'],
): Html {
  const sbRev = p.latest.storyboard;
  const tabs = html`<nav class="filters" aria-label="Video tool">
    ${TOOLS.map(([t, label]) => html`<a href="/creative/${p.id}?tool=${t}#prompts" ${t === tool ? html`aria-current="true"` : ''}>${label}</a>`)}
  </nav>`;
  if (!sbRev)
    return panel(
      'Prompts for AI video tools',
      html`<div class="panel-body">${tabs}<p class="empty">Write the storyboard first.</p></div>`,
      { id: 'prompts' },
    );
  const rev = p.latest.prompts.find((r) => r.target === tool);
  const label = TOOLS.find(([t]) => t === tool)?.[1] ?? tool;
  const build = actionButton(
    ctx,
    `/creative/${p.id}/prompts`,
    rev ? `Rebuild from the latest storyboard` : `Write prompts for ${label}`,
    {
      style: rev ? 'plain' : 'primary',
      fields: { target: tool },
      ...(rev
        ? { confirm: 'Rebuild the prompts from the storyboard? Your edits stay in the history.' }
        : {}),
    },
  );
  if (!rev)
    return panel(
      'Prompts for AI video tools',
      html`<div class="panel-body">${tabs}
        <p>Prompts are written from the storyboard for ${label}: one master prompt for the look of the whole video, one prompt per scene, and how to put the clips together. This step makes no AI call and costs nothing.</p>
        <div class="actions">${build}</div></div>`,
      { id: 'prompts' },
    );
  const set = rev.data as unknown as CreativePromptSet;
  const stale = set.basedOnStoryboard < sbRev.revision;
  return panel(
    'Prompts for AI video tools',
    html`<div class="panel-body">${tabs}
      ${stale ? html`<p class="flash">The storyboard changed after these prompts were written (storyboard version ${sbRev.revision}, prompts from version ${set.basedOnStoryboard}). Rebuild them, or edit them by hand.</p>` : ''}
      <div class="actions">${build}
        <button class="btn" type="button" data-copy="#all-prompts">Copy all prompts</button></div>
      <textarea id="all-prompts" class="visually-hidden" tabindex="-1" aria-hidden="true" readonly>${promptText(set)}</textarea>
    </div>
    <form method="post" action="/creative/${p.id}/prompts/edit">
      ${formGuard(ctx)}<input type="hidden" name="target" value="${tool}" /><input type="hidden" name="base" value="${rev.revision}" />
      <div class="panel-body stack">
        ${promptField('pm-master', 'master', 'Master prompt: style and continuity', set.master, 10)}
        ${set.scenes.map(
          (
            s,
          ) => html`${promptField(`pm-${s.sceneKey}`, `prompt_${s.sceneKey}`, s.label, s.prompt, 9)}
          ${s.references.length ? html`<p class="muted">References: ${s.references.join(' · ')}</p>` : ''}`,
        )}
        ${promptField('pm-assembly', 'assembly', 'Putting the clips together', set.assembly, 8)}
        <div class="actions"><button class="btn" type="submit">Save edits as a new version</button></div>
      </div>
    </form>`,
    { id: 'prompts', note: revisionNote(rev) },
  );
}

function promptField(id: string, name: string, label: string, value: string, rows: number): Html {
  return html`<div class="field">
    <div class="field-head"><label for="${id}">${label}</label>
      <button class="btn btn-small" type="button" data-copy="#${id}">Copy</button></div>
    <textarea id="${id}" name="${name}" rows="${rows}" maxlength="6000">${value}</textarea>
  </div>`;
}

function promptText(set: CreativePromptSet): string {
  return [
    set.master,
    ...set.scenes.map(
      (s) =>
        `--- ${s.label} ---\n${s.prompt}${s.references.length ? `\nReferences:\n${s.references.map((r) => `- ${r}`).join('\n')}` : ''}`,
    ),
    `--- Assembly ---\n${set.assembly}`,
  ].join('\n\n');
}

function filesPanel(ctx: PageContext, p: CreativeProject): Html {
  const sb = p.latest.storyboard?.data as unknown as CreativeStoryboard | undefined;
  const sceneOptions: [string, string][] = [
    ['', 'Whole project'],
    ...(sb?.scenes ?? []).map((s): [string, string] => [
      s.key,
      `Scene ${s.number}: ${s.purpose || 'scene'}`,
    ]),
  ];
  const preview = (a: CreativeAsset) =>
    a.mimeType.startsWith('image/')
      ? html`<img class="thumb" src="/media/creative/${a.id}" alt="${a.fileName}" loading="lazy" />`
      : a.mimeType.startsWith('video/')
        ? html`<video class="thumb" controls preload="metadata" src="/media/creative/${a.id}"><a href="/media/creative/${a.id}">Download</a></video>`
        : html`<a href="/media/creative/${a.id}">Download ${a.fileName}</a>`;
  return panel(
    'Files',
    html`<form class="panel-body form-grid" method="post" action="/creative/${p.id}/assets" enctype="multipart/form-data">
        ${formGuard(ctx)}
        <div class="field"><label for="f-file">File</label>
          <input id="f-file" name="file" type="file" required accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm,application/pdf" />
          <span class="hint">JPEG, PNG, WebP, MP4, MOV, WebM or PDF, up to 100 MB. Files stay private on the server.</span></div>
        ${select('f-kind', 'kind', 'What it is', ASSET_KINDS, 'product_image')}
        ${select('f-scene', 'sceneKey', 'Attach to', sceneOptions, '')}
        ${input('f-notes', 'notes', 'Notes (optional)', '', { max: 500 })}
        <div class="actions"><button class="btn" type="submit" ${p.status === 'archived' ? html`disabled` : ''}>Upload</button></div>
      </form>
      ${
        p.assets.length
          ? html`<ul class="rows assets">${p.assets.map(
              (a) => html`<li>
              ${preview(a)}
              <div class="grow">
                <strong class="untrusted">${a.fileName}</strong><br />
                <span class="muted">${ASSET_KINDS.find(([k]) => k === a.kind)?.[1] ?? a.kind} · ${(a.sizeBytes / 1_048_576).toFixed(1)} MB · ${actor(a.createdBy)} ${time(a.createdAt)}</span>
                ${a.notes ? html`<br /><span class="untrusted">${a.notes}</span>` : ''}
                <form class="row-form" method="post" action="/creative/${p.id}/assets/${a.id}">
                  ${formGuard(ctx)}
                  ${select(`a-${a.id}-scene`, 'sceneKey', 'Attach to', sceneOptions, a.sceneKey ?? '')}
                  ${select(`a-${a.id}-kind`, 'kind', 'Kind', ASSET_KINDS, a.kind)}
                  <button class="btn btn-small" type="submit">Save</button>
                </form>
                ${actionButton(ctx, `/creative/${p.id}/assets/${a.id}/remove`, 'Remove', { small: true, style: 'danger', confirm: `Remove ${a.fileName} from this project?` })}
              </div>
            </li>`,
            )}</ul>`
          : html`<p class="empty">No files yet. Product photos help AI video tools keep the product looking the same in every clip.</p>`
      }`,
    { id: 'files', note: 'Product photos, references, logos and the clips you generate.' },
  );
}

function handoffPanel(ctx: PageContext, p: CreativeProject): Html {
  const clips = p.assets.filter((a) => a.kind === 'generated_clip');
  if (p.contentId)
    return panel(
      'Hand-off',
      html`<div class="panel-body">
        <p>This project is a <a href="/content/${p.contentId}">content package</a> in the review pipeline: compliance check, approval, then the video.</p>
        ${
          clips.length
            ? html`<form class="row-form" method="post" action="/creative/${p.id}/clip">
              ${formGuard(ctx)}
              ${select(
                'h-clip',
                'clipAssetId',
                'Use a generated clip as the video',
                clips.map((c): [string, string] => [c.id, c.fileName]),
                clips[0]?.id ?? '',
              )}
              <button class="btn btn-primary" type="submit">Use this clip</button>
            </form>
            <p class="muted">Works once the package is approved. The clip is checked (portrait, playable) and the post must carry an AI-generated label.</p>`
            : html`<p class="muted">Upload the finished clip under Files as a "Generated clip" to use it as the video, or render the storyboard as text cards from the content page.</p>`
        }
      </div>`,
      { id: 'handoff' },
    );
  return panel(
    'Hand-off',
    html`<div class="panel-body">
      <p>Creates a content package from the latest storyboard, with the affiliate disclosure and an AI label. It then goes through the usual compliance check and your approval before any video is made or posted.</p>
      ${
        p.latest.storyboard
          ? actionButton(ctx, `/creative/${p.id}/handoff`, 'Create content package', {
              style: 'primary',
              confirm:
                'Create the content package from the latest storyboard? You can keep editing here, but the package will not change.',
            })
          : html`<p class="empty">Write the storyboard first.</p>`
      }
    </div>`,
    { id: 'handoff' },
  );
}

function historyPanel(p: CreativeProject, revisions: CreativeRevision[]): Html {
  return panel(
    'History',
    revisions.length
      ? html`<ul class="rows">${revisions.slice(0, 30).map(
          (
            r,
          ) => html`<li><span class="grow"><a href="/creative/${p.id}/revisions/${r.id}">${words(r.kind)}${r.target ? ` · ${TOOLS.find(([t]) => t === r.target)?.[1] ?? r.target}` : ''} version ${r.revision}</a>
            ${r.note ? html`<br /><span class="muted">${r.note}</span>` : ''}</span>
            <span class="muted">${r.source === 'ai' ? 'writer' : r.source === 'user' ? actor(r.createdBy) : 'formatter'} · ${time(r.createdAt)}</span></li>`,
        )}</ul>`
      : html`<p class="empty">Nothing generated yet.</p>`,
    { note: 'Every version is kept. Open one to read or restore it.' },
  );
}

// ---- routes ----------------------------------------------------------------------------------

/** Reads the latest revision of a kind, to edit from it (the API refuses stale bases). */
function latestData<T>(
  p: CreativeProject,
  kind: 'concepts' | 'storyboard',
): { base: number; data: T } {
  const rev = kind === 'concepts' ? p.latest.concepts : p.latest.storyboard;
  if (!rev) throw new ApiError(409, { message: 'There is nothing to edit yet.' });
  return { base: rev.revision, data: rev.data as unknown as T };
}

export function creativeRoutes(routes: RouteKit): void {
  routes.get('/creative', async (ctx) => {
    const market =
      ctx.query.market === 'ID' || ctx.query.market === 'US' ? ctx.query.market : undefined;
    const [list, products, campaigns, niches] = await Promise.all([
      ctx.api.get<Page<CreativeProjectSummary>>('/creative/projects', {
        market,
        limit: 50,
        cursor: ctx.query.cursor,
      }),
      ctx.api.get<Page<Product>>('/products', { market, limit: 100 }),
      ctx.api.get<Page<Campaign>>('/campaigns', { market, status: 'active', limit: 50 }),
      ctx.api.get<Page<Niche>>('/niches', { limit: 100 }),
    ]);
    const preselect = ctx.query.product;
    return ctx.render(
      { title: 'Creative Studio', nav: 'creative' },
      html`<div class="page-head"><div>
          <h1>Creative Studio</h1>
          <p>Plan videos: for a product you promote, or growth videos that earn followers for a new account. Each gets concepts, a storyboard, and prompts for Google Flow, Gemini or another AI video tool.</p>
        </div></div>
        ${filters(
          '/creative',
          ctx.query,
          'market',
          [
            { value: undefined, label: 'All markets' },
            { value: 'ID', label: 'ID' },
            { value: 'US', label: 'US' },
          ],
          'Market',
        )}
        <div class="grid-2">
          ${panel(
            'Projects',
            list.items.length
              ? html`<div class="scroll"><table>
                  <thead><tr><th scope="col">Project</th><th scope="col">Market</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead>
                  <tbody>${list.items.map(
                    (p) => html`<tr>
                    <td><a class="title" href="/creative/${p.id}">${p.title}</a><br /><span class="muted untrusted">${p.kind === 'growth' ? `Growth video${p.topic ? `: ${p.topic}` : ''}` : (p.productTitle ?? '')}</span></td>
                    <td class="market">${p.market}</td><td>${projectStatus(p.status)}</td><td>${time(p.updatedAt)}</td></tr>`,
                  )}</tbody>
                </table></div>${nextPage('/creative', ctx.query, list.nextCursor)}`
              : html`<p class="empty">No projects yet. Start a growth video to build your following, or one for a product from your catalog.</p>`,
          )}
          <div class="stack">
          <form class="panel" method="post" action="/creative/growth">
            <header><h2>New growth video</h2><p>Useful or entertaining videos that sell nothing, to grow a new account.</p></header>
            ${formGuard(ctx)}
            <div class="panel-body form-grid">
              ${select(
                'g-market',
                'market',
                'Market',
                [
                  ['ID', 'Indonesia (Indonesian)'],
                  ['US', 'United States (English)'],
                ],
                market ?? 'ID',
              )}
              ${select('g-niche', 'nicheId', 'Niche', [['', 'No niche'], ...niches.items.map((n): [string, string] => [n.id, n.name])], niches.items.find((n) => /gadget/i.test(n.name))?.id ?? '')}
              ${area('g-topic', 'topic', 'Topic (optional)', '', { max: 300, rows: 2, prose: true, hint: 'For example: phone battery myths. Leave empty for ideas.' })}
              <div class="actions"><button class="btn btn-primary" type="submit">Start growth video</button></div>
            </div>
          </form>
          <form class="panel" method="post" action="/creative">
            <header><h2>New product video</h2></header>
            ${formGuard(ctx)}
            <div class="panel-body form-grid">
              ${
                products.items.length
                  ? html`<div class="field"><label for="n-product">Product</label>
                    <select id="n-product" name="productId" required>
                      ${products.items.map((pr) => html`<option value="${pr.id}" ${pr.id === preselect ? html`selected` : ''}>${pr.market} · ${pr.title}</option>`)}
                    </select></div>
                  <div class="field"><label for="n-campaign">Campaign (optional)</label>
                    <select id="n-campaign" name="campaignId"><option value="">None</option>
                      ${campaigns.items.map((c) => html`<option value="${c.id}">${c.market} · ${c.name}</option>`)}
                    </select><span class="hint">Only campaigns in the product's market can be linked.</span></div>
                  ${input('n-title', 'title', 'Project name (optional)', '', { max: 120, hint: 'Defaults to the product name.' })}
                  <div class="actions"><button class="btn btn-primary" type="submit">Start project</button></div>`
                  : html`<p class="empty">Import products first (Products, then Import).</p>`
              }
            </div>
          </form>
          </div>
        </div>`,
    );
  });

  routes.post('/creative', async (ctx) => {
    const p = await ctx.api.send<CreativeProject>(
      'POST',
      '/creative/projects',
      {
        productId: ctx.form.productId,
        ...(ctx.form.campaignId ? { campaignId: ctx.form.campaignId } : {}),
        ...(ctx.form.title?.trim() ? { title: ctx.form.title.trim() } : {}),
      },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/creative/${p.id}`, {
      kind: 'ok',
      text: 'Project started. Check the direction, then write concepts.',
    });
  });

  routes.post('/creative/growth', async (ctx) => {
    const p = await ctx.api.send<CreativeProject>(
      'POST',
      '/creative/projects',
      {
        kind: 'growth',
        market: ctx.form.market === 'US' ? 'US' : 'ID',
        ...(ctx.form.nicheId ? { nicheId: ctx.form.nicheId } : {}),
        ...(ctx.form.topic?.trim() ? { topic: ctx.form.topic.trim() } : {}),
      },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/creative/${p.id}`, {
      kind: 'ok',
      text: 'Growth project started. It is set up for hands and voice, filmed on a phone; change that under Creative direction, then write ideas.',
    });
  });

  routes.post('/creative/:id/topic', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send(
      'PATCH',
      `/creative/projects/${enc(id)}`,
      { topic: ctx.form.topic ?? '' },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/creative/${id}#product`, {
      kind: 'ok',
      text: 'Topic saved. It applies to the next thing you write.',
    });
  });

  routes.get('/creative/:id', async (ctx) => {
    const id = enc(ctx.params.id ?? '');
    const [p, history] = await Promise.all([
      ctx.api.get<CreativeProject>(`/creative/projects/${id}`),
      ctx.api.get<Page<CreativeRevision>>(`/creative/projects/${id}/revisions`),
    ]);
    const tool = TOOLS.some(([t]) => t === ctx.query.tool)
      ? (ctx.query.tool as CreativePromptSet['target'])
      : 'google_flow';
    const busy = Boolean(p.pendingRunId);
    return ctx.render(
      { title: p.title, nav: 'creative', ...(busy ? { refreshSeconds: 5 } : {}) },
      html`<div class="page-head"><div>
          <h1>${p.title}</h1>
          <p>${projectStatus(p.status)} <span class="muted">· ${p.market} · ${p.settings.durationSeconds} s · ${styleLabel(p.settings.style)}</span></p>
        </div>
        <div class="actions">${actionButton(ctx, `/creative/${p.id}/archive`, p.status === 'archived' ? 'Restore project' : 'Archive project', { small: true, fields: { archived: p.status === 'archived' ? 'false' : 'true' } })}</div>
        </div>
        ${busy ? html`<p class="flash" role="status">The writer is working on this project. This page refreshes every 5 seconds; it usually takes under a minute.</p>` : ''}
        ${steps(p)}
        <div class="grid-2">
          <div class="stack">${p.kind === 'growth' ? topicPanel(ctx, p) : productPanel(p)} ${directionPanel(ctx, p)}</div>
          <div class="stack">${conceptsPanel(ctx, p)}</div>
        </div>
        <div class="stack">
          ${storyboardPanel(ctx, p)} ${promptsPanel(ctx, p, tool)}
          <div class="grid-2"><div class="stack">${filesPanel(ctx, p)}</div><div class="stack">${p.kind === 'growth' ? '' : handoffPanel(ctx, p)} ${historyPanel(p, history.items)}</div></div>
        </div>`,
    );
  });

  const back = (id: string, anchor = '') => `/creative/${id}${anchor}`;

  routes.post('/creative/:id/settings', async (ctx) => {
    const id = ctx.params.id ?? '';
    const f = ctx.form;
    const settings: Partial<CreativeSettings> = {
      language: f.language === 'en-US' ? 'en-US' : 'id-ID',
      durationSeconds: Number(f.durationSeconds) as CreativeSettings['durationSeconds'],
      style: (f.style || null) as CreativeSettings['style'],
      tone: f.tone as CreativeSettings['tone'],
      targetAudience: f.targetAudience ?? '',
      objective: f.objective ?? '',
      ctaPreference: f.ctaPreference ?? '',
      instructions: f.instructions ?? '',
      userFacts: lines(f.userFacts)
        .slice(0, 10)
        .map((text) => ({ text: text.slice(0, 300) })),
    };
    await ctx.api.send(
      'PATCH',
      `/creative/projects/${enc(id)}`,
      { settings },
      { idempotencyKey: f._idem },
    );
    return ctx.back(back(id, '#direction'), { kind: 'ok', text: 'Direction saved.' });
  });

  routes.post('/creative/:id/archive', async (ctx) => {
    const id = ctx.params.id ?? '';
    const archived = ctx.form.archived === 'true';
    await ctx.api.send(
      'PATCH',
      `/creative/projects/${enc(id)}`,
      { archived },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(back(id), {
      kind: 'ok',
      text: archived ? 'Project archived.' : 'Project restored.',
    });
  });

  routes.post('/creative/:id/generate', async (ctx) => {
    const id = ctx.params.id ?? '';
    const step =
      ctx.form.step === 'storyboard' || ctx.form.step === 'scene' ? ctx.form.step : 'concepts';
    await ctx.api.send<JobAccepted>(
      'POST',
      `/creative/projects/${enc(id)}/generate`,
      {
        step,
        ...(step === 'scene' ? { sceneKey: ctx.form.sceneKey } : {}),
        ...(ctx.form.note?.trim() ? { note: ctx.form.note.trim() } : {}),
      },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(back(id, step === 'concepts' ? '#concepts' : '#storyboard'), {
      kind: 'ok',
      text: 'The writer has started.',
    });
  });

  routes.post('/creative/:id/concept', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/concept`,
      { conceptId: ctx.form.conceptId },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(back(id, '#storyboard'), {
      kind: 'ok',
      text: 'Concept chosen. Write the storyboard next.',
    });
  });

  routes.post('/creative/:id/concepts/edit', async (ctx) => {
    const id = ctx.params.id ?? '';
    const p = await ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`);
    const f = ctx.form;
    const { data } = latestData<{ concepts: CreativeConcept[] }>(p, 'concepts');
    const concepts = data.concepts.map((c) =>
      c.id !== f.conceptId
        ? c
        : {
            ...c,
            title: f.title ?? c.title,
            style: (f.style ?? c.style) as CreativeConcept['style'],
            hook: f.hook ?? c.hook,
            description: f.description ?? c.description,
            targetAudience: f.targetAudience ?? c.targetAudience,
            motivation: f.motivation ?? c.motivation,
            angle: f.angle ?? c.angle,
            coreMessage: f.coreMessage ?? c.coreMessage,
            usp: { ...c.usp, claim: f.usp ?? c.usp.claim },
            structure: lines(f.structure).length ? lines(f.structure) : c.structure,
            cta: f.cta ?? c.cta,
            durationSeconds: Number(
              f.durationSeconds ?? c.durationSeconds,
            ) as CreativeConcept['durationSeconds'],
            visualStyle: f.visualStyle ?? c.visualStyle,
            rationale: f.rationale ?? c.rationale,
          },
    );
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/revisions`,
      {
        kind: 'concepts',
        baseRevision: Number(f.base),
        note: `Edited ${f.conceptId}`,
        data: { concepts },
      },
      { idempotencyKey: f._idem },
    );
    return ctx.back(back(id, '#concepts'), { kind: 'ok', text: 'Concept saved as a new version.' });
  });

  routes.post('/creative/:id/storyboard', async (ctx) => {
    const id = ctx.params.id ?? '';
    const p = await ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`);
    const f = ctx.form;
    const { data } = latestData<CreativeStoryboard>(p, 'storyboard');
    const storyboard: CreativeStoryboard = {
      ...data,
      title: f.title ?? data.title,
      script: f.script ?? data.script,
      caption: f.caption ?? data.caption,
      hashtags: (f.hashtags ?? '').split(/\s+/).filter(Boolean).slice(0, 10),
      cta: f.cta ?? data.cta,
      continuity: {
        subject: f.c_subject ?? data.continuity.subject,
        product: f.c_product ?? data.continuity.product,
        wardrobe: f.c_wardrobe ?? data.continuity.wardrobe,
        palette: f.c_palette ?? data.continuity.palette,
        environment: f.c_environment ?? data.continuity.environment,
      },
    };
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/revisions`,
      {
        kind: 'storyboard',
        baseRevision: Number(f.base),
        note: 'Edited script and continuity',
        data: storyboard,
      },
      { idempotencyKey: f._idem },
    );
    return ctx.back(back(id, '#storyboard'), {
      kind: 'ok',
      text: 'Storyboard saved as a new version.',
    });
  });

  routes.post('/creative/:id/scenes/:key', async (ctx) => {
    const id = ctx.params.id ?? '';
    const key = ctx.params.key ?? '';
    const p = await ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`);
    const f = ctx.form;
    const { data } = latestData<CreativeStoryboard>(p, 'storyboard');
    const duration = Number(f.durationSeconds);
    const scenes = data.scenes.map((s) =>
      s.key !== key
        ? s
        : {
            ...s,
            durationSeconds:
              Number.isFinite(duration) && duration >= 1 && duration <= 15
                ? Math.round(duration * 2) / 2
                : s.durationSeconds,
            purpose: f.purpose ?? s.purpose,
            visual: f.visual?.trim() ? f.visual : s.visual,
            subject: f.subject ?? s.subject,
            action: f.action ?? s.action,
            camera: f.camera ?? s.camera,
            environment: f.environment ?? s.environment,
            lighting: f.lighting ?? s.lighting,
            composition: f.composition ?? s.composition,
            onScreenText: f.onScreenText ?? s.onScreenText,
            voiceover: f.voiceover ?? s.voiceover,
            audio: f.audio ?? s.audio,
            transition: f.transition ?? s.transition,
            assetsNeeded: f.assetsNeeded ?? s.assetsNeeded,
          },
    );
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/revisions`,
      {
        kind: 'storyboard',
        baseRevision: Number(f.base),
        note: `Edited ${key}`,
        data: { ...data, scenes },
      },
      { idempotencyKey: f._idem },
    );
    return ctx.back(back(id, '#storyboard'), {
      kind: 'ok',
      text: 'Scene saved as a new storyboard version.',
    });
  });

  routes.post('/creative/:id/prompts', async (ctx) => {
    const id = ctx.params.id ?? '';
    const target = TOOLS.some(([t]) => t === ctx.form.target) ? ctx.form.target : 'generic';
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/prompts`,
      { target },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/creative/${id}?tool=${target}#prompts`, {
      kind: 'ok',
      text: 'Prompts written.',
    });
  });

  routes.post('/creative/:id/prompts/edit', async (ctx) => {
    const id = ctx.params.id ?? '';
    const f = ctx.form;
    const target = TOOLS.some(([t]) => t === f.target)
      ? (f.target as CreativePromptSet['target'])
      : 'generic';
    const p = await ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`);
    const rev = p.latest.prompts.find((r) => r.target === target);
    if (!rev) throw new ApiError(409, { message: 'There are no prompts to edit for this tool.' });
    const set = rev.data as unknown as CreativePromptSet;
    const edited: CreativePromptSet = {
      ...set,
      master: f.master?.trim() ? f.master : set.master,
      assembly: f.assembly ?? set.assembly,
      scenes: set.scenes.map((s) => ({
        ...s,
        prompt: f[`prompt_${s.sceneKey}`]?.trim()
          ? (f[`prompt_${s.sceneKey}`] as string)
          : s.prompt,
      })),
    };
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/revisions`,
      {
        kind: 'prompts',
        target,
        baseRevision: Number(f.base),
        note: 'Edited prompts',
        data: edited,
      },
      { idempotencyKey: f._idem },
    );
    return ctx.back(`/creative/${id}?tool=${target}#prompts`, {
      kind: 'ok',
      text: 'Prompts saved as a new version.',
    });
  });

  routes.post(
    '/creative/:id/assets',
    async (ctx) => {
      const id = ctx.params.id ?? '';
      if (!ctx.upload)
        return ctx.back(back(id, '#files'), { kind: 'error', text: 'Choose a file to upload.' });
      const kind = ASSET_KINDS.some(([k]) => k === ctx.form.kind) ? ctx.form.kind : 'other';
      await ctx.api.upload(
        `/creative/projects/${enc(id)}/assets`,
        {
          kind,
          fileName: ctx.upload.filename.slice(0, 255),
          sceneKey: ctx.form.sceneKey || undefined,
          notes: ctx.form.notes?.trim() || undefined,
        },
        ctx.upload.data,
        { idempotencyKey: ctx.form._idem },
      );
      return ctx.back(back(id, '#files'), { kind: 'ok', text: 'File uploaded.' });
    },
    { bodyLimit: UPLOAD_LIMIT + 1024 * 1024 },
  );

  routes.post('/creative/:id/assets/:assetId', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send(
      'PATCH',
      `/creative/projects/${enc(id)}/assets/${enc(ctx.params.assetId ?? '')}`,
      { sceneKey: ctx.form.sceneKey || null, kind: ctx.form.kind },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(back(id, '#files'), { kind: 'ok', text: 'File updated.' });
  });

  routes.post('/creative/:id/assets/:assetId/remove', async (ctx) => {
    const id = ctx.params.id ?? '';
    await ctx.api.send(
      'DELETE',
      `/creative/projects/${enc(id)}/assets/${enc(ctx.params.assetId ?? '')}`,
      undefined,
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(back(id, '#files'), { kind: 'ok', text: 'File removed from the project.' });
  });

  routes.post('/creative/:id/handoff', async (ctx) => {
    const id = ctx.params.id ?? '';
    const content = await ctx.api.send<{ id: string }>(
      'POST',
      `/creative/projects/${enc(id)}/handoff`,
      undefined,
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/content/${content.id}`, {
      kind: 'ok',
      text: 'Content package created. Run the compliance check, then approve it.',
    });
  });

  routes.post('/creative/:id/clip', async (ctx) => {
    const id = ctx.params.id ?? '';
    const p = await ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`);
    if (!p.contentId) throw new ApiError(409, { message: 'Create the content package first.' });
    await ctx.api.send<JobAccepted>(
      'POST',
      `/content/${enc(p.contentId)}/render`,
      { clipAssetId: ctx.form.clipAssetId },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(`/content/${p.contentId}`, {
      kind: 'ok',
      text: 'The clip is being checked. Reload in a few seconds to see it.',
    });
  });

  routes.get('/creative/:id/revisions/:revisionId', async (ctx) => {
    const id = enc(ctx.params.id ?? '');
    const [p, r] = await Promise.all([
      ctx.api.get<CreativeProject>(`/creative/projects/${id}`),
      ctx.api.get<CreativeRevision>(
        `/creative/projects/${id}/revisions/${enc(ctx.params.revisionId ?? '')}`,
      ),
    ]);
    const latest =
      r.kind === 'concepts'
        ? p.latest.concepts
        : r.kind === 'storyboard'
          ? p.latest.storyboard
          : p.latest.prompts.find((x) => x.target === r.target);
    const isLatest = latest?.id === r.id;
    const title = `${words(r.kind)} version ${r.revision}`;
    return ctx.render(
      { title, nav: 'creative' },
      html`<div class="page-head"><div>
          <h1>${title[0]?.toUpperCase()}${title.slice(1)}</h1>
          <p><a href="/creative/${p.id}">${p.title}</a> · ${revisionNote(r)}${r.note ? html` · ${r.note}` : ''}</p>
        </div>
        <div class="actions">
          ${isLatest ? html`<span class="muted">This is the current version.</span>` : actionButton(ctx, `/creative/${p.id}/revisions/${r.id}/restore`, 'Restore this version', { style: 'primary', confirm: 'Make this the current version? It is saved as a new version; nothing is deleted.' })}
        </div></div>
        ${panel('Content', html`<pre class="panel-body json">${JSON.stringify(r.data, null, 2)}</pre>`)}`,
    );
  });

  routes.post('/creative/:id/revisions/:revisionId/restore', async (ctx) => {
    const id = ctx.params.id ?? '';
    const [p, r] = await Promise.all([
      ctx.api.get<CreativeProject>(`/creative/projects/${enc(id)}`),
      ctx.api.get<CreativeRevision>(
        `/creative/projects/${enc(id)}/revisions/${enc(ctx.params.revisionId ?? '')}`,
      ),
    ]);
    const latest =
      r.kind === 'concepts'
        ? p.latest.concepts
        : r.kind === 'storyboard'
          ? p.latest.storyboard
          : p.latest.prompts.find((x) => x.target === r.target);
    if (!latest) throw new ApiError(409, { message: 'Nothing to restore over.' });
    await ctx.api.send(
      'POST',
      `/creative/projects/${enc(id)}/revisions`,
      {
        kind: r.kind,
        ...(r.target ? { target: r.target } : {}),
        baseRevision: latest.revision,
        note: `Restored version ${r.revision}`,
        data: r.data,
      },
      { idempotencyKey: ctx.form._idem },
    );
    return ctx.back(
      `/creative/${id}${r.target ? `?tool=${r.target}` : ''}#${r.kind === 'prompts' ? 'prompts' : r.kind}`,
      { kind: 'ok', text: `Version ${r.revision} restored as a new version.` },
    );
  });

  /** Project files, relayed from the API (byte ranges for video). */
  routes.get('/media/creative/:assetId', async (ctx) => {
    const range = ctx.headers.range;
    const res = await ctx.api.raw(`/creative/assets/${enc(ctx.params.assetId ?? '')}/file`, {
      headers: range ? { range } : {},
    });
    return ctx.relay(res);
  });
}
