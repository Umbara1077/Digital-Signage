/* Copies the DVG Intelligence engine (functions/analytics.js, functions/weather.js)
 * into public/dvg/ as browser scripts, so the Insights dashboard runs the exact
 * same math as the Cloud Functions without a second copy to keep in step.
 *
 * Runs automatically before every `firebase deploy --only hosting` (see the
 * hosting predeploy hook in firebase.json). Run it by hand after editing either
 * engine file:   node scripts/sync-dvg-engine.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const outDir = path.join(root, 'public', 'dvg');
fs.mkdirSync(outDir, { recursive: true });

const files = [
    { src: 'functions/analytics.js', out: 'analytics.js', global: 'DVGAnalytics' },
    { src: 'functions/weather.js', out: 'weather.js', global: 'DVGWeather' }
];

for (const f of files) {
    const body = fs.readFileSync(path.join(root, f.src), 'utf8');
    const wrapped =
        `/* GENERATED from ${f.src} by scripts/sync-dvg-engine.js — do not edit here. */\n` +
        `(function () {\nvar module = { exports: {} };\n${body}\n` +
        `window.${f.global} = module.exports;\n})();\n`;
    fs.writeFileSync(path.join(outDir, f.out), wrapped);
    console.log('synced', f.src, '->', 'public/dvg/' + f.out);
}
