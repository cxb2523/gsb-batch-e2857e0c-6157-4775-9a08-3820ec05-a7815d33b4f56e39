// One-shot runner for the browser E2E harness.
//   node validation/run-e2e.mjs
// Starts the local static server, opens validation/e2e.html in headless
// Chrome, waits for the harness' POST /report, prints the result and stops the
// two processes it started (identified by PID, never by image name).
// Requires a local Chrome; override with CHROME=/path/to/chrome.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const port = Number(process.env.PORT || 8757);
const chromePath = process.env.CHROME
    || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

if (!fs.existsSync(chromePath)) {
    console.error(`Chrome not found at ${chromePath}; set CHROME to override.`);
    process.exit(2);
}

const userDataDir = path.join(here, '.chrome-profile');
fs.rmSync(userDataDir, { recursive: true, force: true });

const server = spawn(process.execPath, [path.join(here, 'serve.mjs')], {
    cwd: repoRoot,
    env: { ...process.env, PORT: String(port) }
});

let report = null;
let reportBuf = '';
server.stdout.on('data', (chunk) => {
    reportBuf += chunk.toString();
    process.stdout.write(chunk);
});
server.stderr.on('data', (chunk) => process.stderr.write(chunk));

const chrome = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--autoplay-policy=no-user-gesture-required',
    `--user-data-dir=${userDataDir}`,
    `http://127.0.0.1:${port}/validation/e2e.html`
], { stdio: ['ignore', 'ignore', 'ignore'] });

const cleanup = () => {
    try { chrome.kill(); } catch (e) { }
    try { server.kill(); } catch (e) { }
};
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// The server prints the body between REPORT_BEGIN / REPORT_END and then exits.
const deadline = Date.now() + 30000;
const poll = setInterval(() => {
    const match = reportBuf.match(/REPORT_BEGIN\n([^\n]*)\nREPORT_END/);
    if (match) {
        clearInterval(poll);
        report = match[1];
        finish();
    } else if (Date.now() > deadline) {
        clearInterval(poll);
        console.error('Timed out waiting for E2E report.');
        cleanup();
        process.exit(1);
    }
}, 100);

async function finish() {
    let parsed = null;
    try { parsed = JSON.parse(report); } catch (e) { }
    const failed = parsed ? parsed.failed : 1;
    if (parsed && Array.isArray(parsed.results)) {
        for (const r of parsed.results) {
            console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' :: ' + r.detail : ''}`);
        }
    }
    console.log(failed === 0 ? 'All E2E checks passed.' : `${failed} E2E check(s) FAILED`);
    cleanup();
    // Give the children a moment to terminate before removing the profile.
    setTimeout(() => {
        fs.rmSync(userDataDir, { recursive: true, force: true });
        process.exit(failed === 0 ? 0 : 1);
    }, 800);
}
