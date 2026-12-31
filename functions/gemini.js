/* ===========================================================================
 * Gemini client — plain REST, no SDK.
 *
 * Kept dependency-free on purpose: the model name and API version move faster
 * than a pinned SDK, and both are read from Firestore
 * (gelatoSettings/intelligence.geminiModel) so the model can be changed
 * without redeploying.
 * ========================================================================= */
'use strict';

const DEFAULT_MODEL = 'gemini-3.5-flash';   // confirmed on Vertex AI for this project, 2026-11-16
const FALLBACK_MODELS = ['gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-3-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-001'];
/* "global" serves every current Gemini model and picks the nearest capacity. */
const LOCATION = 'global';

/* Project id from the metadata server — on 2nd-gen functions the usual env
 * vars can be unset, which silently turned the URL into projects/undefined. */
let cachedProject = null;
async function projectId() {
    if (cachedProject) return cachedProject;
    const env = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT
        || (process.env.FIREBASE_CONFIG && JSON.parse(process.env.FIREBASE_CONFIG).projectId);
    if (env) return (cachedProject = env);
    const res = await fetch('http://metadata.google.internal/computeMetadata/v1/project/project-id',
        { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new Error('metadata project-id ' + res.status);
    return (cachedProject = (await res.text()).trim());
}

/* Asks Vertex which Google models exist and returns the text-chat Flash
 * models, newest first — so a retired or renamed model never takes the chat
 * down. Cached per instance. */
let discovered = null;
async function discoverFlashModels(token, project) {
    if (discovered) return discovered;
    const names = [];
    let page = '';
    for (let i = 0; i < 5; i++) {
        const res = await fetch('https://aiplatform.googleapis.com/v1beta1/publishers/google/models?pageSize=100'
            + (page ? '&pageToken=' + encodeURIComponent(page) : ''),
            { headers: { Authorization: 'Bearer ' + token, 'x-goog-user-project': project } });
        if (!res.ok) { console.warn('model list', res.status, (await res.text()).slice(0, 200)); break; }
        const j = await res.json();
        for (const m of j.publisherModels || []) names.push(String(m.name || '').split('/').pop());
        page = j.nextPageToken;
        if (!page) break;
    }
    const verOf = n => { const v = n.match(/gemini-(d+(?:.d+)?)/); return v ? parseFloat(v[1]) : 0; };
    discovered = names
        .filter(n => /^gemini-.*flash/.test(n) && !/(image|tts|audio|live|embedding|vision|thinking-exp)/.test(n))
        .sort((a, b) => (verOf(b) - verOf(a)) || (/lite/.test(a) - /lite/.test(b)) || (/preview/.test(a) - /preview/.test(b)));
    console.log('discovered flash models', discovered.join(', ') || '(none)');
    return discovered;
}

/* The function's own service-account token, from the metadata server. */
async function accessToken() {
    const res = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        { headers: { 'Metadata-Flavor': 'Google' } });
    if (!res.ok) throw new Error('metadata token ' + res.status);
    return (await res.json()).access_token;
}

/* The whole point of this prompt is to stop the model inventing analysis.
 * It gets pre-computed numbers and is told, explicitly, which of them are
 * trustworthy — the weather block carries its own reliability flag. */
function systemPrompt(briefing) {
    return [
        'You are DVG Intelligence, the analyst for Dolce Vita Gelateria in Sewell, New Jersey.',
        'You advise the owners on what to make, what to stop making, and what to expect.',
        '',
        'HOW TO ANSWER',
        '- Be short and concrete. Lead with the answer. Two or three sentences unless asked for more.',
        '- Speak in pans, flavors, days and dollars — the units the shop uses.',
        '- You are talking to the owners. No preamble, no restating the question.',
        '',
        'RULES ABOUT THE DATA — these matter more than being helpful:',
        '- Every number you state must come from the BRIEFING below. Never estimate, extrapolate',
        '  or invent a figure. If the briefing does not contain it, say so plainly.',
        '- "Moving well" means pans leaving the case. There is NO sales or revenue data, so never',
        '  talk about sales, customers, transactions or revenue as if measured. Dollar figures in',
        '  the briefing are inventory COST at the shop\'s price per gram, not income.',
        '- The weather block has a "reliable" flag. When it is false you must not claim a weather',
        '  effect on demand; say the shop is still building history and give the reason shown.',
        '- Waste means gelato binned instead of served. A high waste rate on a flavor is a reason',
        '  to make less of it, not more.',
        '- Days with no events are days nothing was logged — they are not proven closed days.',
        '',
        'BRIEFING (JSON, generated ' + (briefing.generatedAt || 'just now') + '):',
        JSON.stringify(briefing)
    ].join('\n');
}

async function ask(model, briefing, history, message) {
    const contents = [];
    for (const turn of (history || []).slice(-8)) {
        contents.push({
            role: turn.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(turn.text || '') }]
        });
    }
    contents.push({ role: 'user', parts: [{ text: String(message || '') }] });

    const body = JSON.stringify({
        contents,
        systemInstruction: { parts: [{ text: systemPrompt(briefing) }] },
        /* Room for the model's internal reasoning as well as the short reply. */
        generationConfig: { temperature: 0.4, maxOutputTokens: 2048 }
    });
    const token = await accessToken();
    const project = await projectId();
    const host = LOCATION === 'global' ? 'aiplatform.googleapis.com' : `${LOCATION}-aiplatform.googleapis.com`;
    const tried = [];
    let first404 = '';

    async function attempt(m) {
        const url = `https://${host}/v1/projects/${project}/locations/${LOCATION}/publishers/google/models/${encodeURIComponent(m)}:generateContent`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body
        });
        if (res.status === 404) {                      // model not offered — try the next
            tried.push(m);
            if (!first404) first404 = (await res.text().catch(() => '')).slice(0, 300);
            return null;
        }
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Gemini ${m} ${res.status}: ${detail.slice(0, 300)}`);
        }
        const data = await res.json();
        const parts = data && data.candidates && data.candidates[0]
            && data.candidates[0].content && data.candidates[0].content.parts;
        const text = (parts || []).map(p => (p.thought ? '' : p.text || '')).join('').trim();
        if (!text) throw new Error(`Gemini ${m} returned no text`);
        return { text, model: m };
    }

    for (const m of [...new Set([model || DEFAULT_MODEL, ...FALLBACK_MODELS])]) {
        const out = await attempt(m);
        if (out) return out;
    }
    /* None of the known names exist any more — ask Vertex what does. */
    for (const m of await discoverFlashModels(token, project)) {
        if (tried.includes(m)) continue;
        const out = await attempt(m);
        if (out) return out;
    }
    throw new Error(`No Gemini model available on Vertex AI (project ${project}); tried ${tried.join(', ')}. First 404: ${first404}`);
}

module.exports = { ask, systemPrompt, DEFAULT_MODEL, FALLBACK_MODELS };
