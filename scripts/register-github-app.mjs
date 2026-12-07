import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Single-user development bootstrap. GitHub's registration and installation pages require account-owner consent.
const [name, originInput, hookInput] = process.argv.slice(2);
if (!name || !originInput) throw new Error('Usage: node scripts/register-github-app.mjs APP_NAME LOCAL_SOLDECK_ORIGIN [HTTPS_WEBHOOK_URL]');
const origin = new URL(originInput);
const hook = hookInput ? new URL(hookInput) : null;
if (!['localhost', '127.0.0.1'].includes(origin.hostname) || !['http:', 'https:'].includes(origin.protocol) ||
    (hook && (hook.protocol !== 'https:' || hook.username || hook.password)) || !/^[a-zA-Z0-9 -]{1,34}$/.test(name)) throw new Error('Invalid App name, local origin or HTTPS webhook URL.');
const directory = join(process.env.LOCALAPPDATA || join(homedir(), '.config'), 'Soldeck', 'github-app');
await mkdir(directory, { recursive: true, mode: 0o700 });
const state = randomBytes(32).toString('hex');
let address, exchanging = false;
const escape = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; form-action https://github.com; frame-ancestors 'none'");
  if (req.headers.host !== new URL(address).host || req.method !== 'GET') return res.writeHead(404).end();
  const url = new URL(req.url, address);
  if (url.pathname === '/register' && url.searchParams.get('state') === state) {
    const manifest = { name, url: origin.origin, redirect_url: address + '/registered',
      callback_urls: [origin.origin + '/api/github/app/callback'], setup_url: origin.origin + '/api/github/app/setup',
      hook_attributes: hook ? { url: hook.href, active: true } : { active: false }, public: false, setup_on_update: true,
      default_permissions: { contents:'read', members:'read' }, default_events: hook ? ['push'] : [] };
    res.writeHead(200, {'content-type':'text/html; charset=utf-8'});
    return res.end('<title>Register Soldeck</title><h1>Register your Soldeck GitHub App</h1><p>After registration, choose the repositories this installation can access.</p><form method="post" action="https://github.com/settings/apps/new?state='+state+'"><input type="hidden" name="manifest" value="'+escape(JSON.stringify(manifest))+'"><button>Continue to GitHub</button></form>');
  }
  if (url.pathname !== '/registered' || url.searchParams.get('state') !== state || exchanging) return res.writeHead(404).end();
  const code = url.searchParams.get('code');
  if (!code || !/^[a-zA-Z0-9_-]{8,256}$/.test(code)) return res.writeHead(400).end();
  exchanging = true;
  try {
    const result = await fetch('https://api.github.com/app-manifests/'+code+'/conversions', {method:'POST',redirect:'error',headers:{Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(20000)});
    if (!result.ok) throw new Error('GitHub registration exchange failed (HTTP '+result.status+').');
    const app = await result.json();
    if (!app.slug || !app.client_id || !app.pem || (hook && !app.webhook_secret) || !app.client_secret || !Number.isSafeInteger(app.id)) throw new Error('Incomplete GitHub registration');
    await writeFile(join(directory, app.id+'.json'), JSON.stringify({ id:app.id, slug:app.slug, client_id:app.client_id, client_secret:app.client_secret, pem:app.pem, webhook_secret:app.webhook_secret }), {flag:'wx',mode:0o600});
    console.log('Registered App '+app.slug+' (ID '+app.id+').');
    res.writeHead(200, {'content-type':'text/plain; charset=utf-8'}).end('Registration complete. Return to Soldeck to connect the installation.');
    server.close();
  } catch {
    exchanging=false;
    res.writeHead(502).end('Registration could not be completed. Check the registration and try again.');
  }
});
server.listen(0,'127.0.0.1',()=>{ address='http://127.0.0.1:'+server.address().port; console.log(address+'/register?state='+state); });
setTimeout(()=>server.close(),60*60*1000).unref();
