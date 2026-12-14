import { randomId } from "./crypto.ts";

export function previewPage() {
  const nonce = randomId("page");
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Try your agent · camelRun</title>
<style nonce="${nonce}">
body{font:17px/1.55 system-ui;margin:8vh auto;padding:0 20px;max-width:640px;color:#172f33;background:#f6f6f0}
small{color:#476368}article{white-space:pre-wrap;overflow-wrap:anywhere;background:white;border-radius:12px;padding:1em;margin:.6em 0}
.user{background:#d5eae3;margin-left:10%}button,input{font:inherit;border-radius:8px;padding:.6em .9em;border:1px solid #25655a}
button{cursor:pointer;background:#18574b;color:white}button:disabled{opacity:.5}form{display:flex;gap:.5em}input{flex:1;min-width:0}
[hidden]{display:none}
</style><main><small>camelRun &nbsp; / &nbsp; Synthetic preview</small><h1>Try your agent</h1>
<p>Test a conversation with sample data. Replies are simulated. Leave out secrets and personal details.</p>
<section id="thread" aria-live="polite"></section><p id="notice" role="status">Starting your preview…</p>
<form hidden><input aria-label="Follow-up" placeholder="Ask a follow-up" required><button>Send</button></form>
<div id="actions" hidden><p>Keep the agent settings in your workspace. Messages stay here. Future runs use your workspace balance.</p>
<button id="keep">Keep this agent</button></div></main>
<script nonce="${nonce}">
const $ = s => document.querySelector(s);
const notice = $('#notice'), form = $('form'), actions = $('#actions');
let id;
async function call(path, body) {
  const r = await window.fetch(path, {signal:AbortSignal.timeout(35000),method: body ? 'POST' : 'GET', headers: {'X-Agent-Runtime-Console':'1','Content-Type':'application/json'}, body: JSON.stringify(body)});
  if (!r.ok) throw r.status;
  return r.json();
}
function failed(status) {
  notice.textContent = status === 429 ? 'Preview limit reached or another reply is in progress.' :
    status === 413 ? 'Conversation too long. Try a shorter message or keep this agent.' :
    [401,410].includes(status) ? 'This link expired or has already been used. Return to your original preview or open your workspace.' :
    'Unable to continue. Check your workspace access and try again.';
}
const browser = body => call('/v2/previews/browser', body);
async function render() {
  const page = await browser({id});
  id = page.id;
  $('#thread').replaceChildren();
  for (const event of page.data) {
    if (!event.content) continue;
    const line = document.createElement('article');
    if (event.type === 'user.message') line.className = 'user';
    line.textContent = event.content[0].text;
    $('#thread').append(line);
  }
  notice.textContent = '';
  form.hidden = actions.hidden = !page.data.length;
  return page.data.length;
}
async function claim(tenantId, change) {
  if (change) await call('/console/auth/teams/switch', {teamId:tenantId});
  const {agentId} = await call('/console/v2/previews/claim', {tenantId,id});
  location.replace('/console/agents/' + encodeURIComponent(agentId));
}
async function keep() {
  let me;
  try { me = await call('/console/v2/me'); } catch (e) {
    if (e !== 401) throw e;
    sessionStorage.setItem('keepPreview', id);
    location.assign('/console/sign-in?next=%2Fconsole%2Fpreview');
    return;
  }
  const {teams} = await call('/console/auth/teams').catch(e => {
    if (e === 404) return {teams:[]};
    throw e;
  });
  if (teams.length <= 1) return claim(me.tenantId, false);
  actions.textContent = 'Choose your workspace ';
  for (const team of teams) {
    const button = document.createElement('button');
    button.textContent = team.name || team.id;
    button.onclick = () => claim(team.id, team.id !== me.tenantId).catch(failed);
    actions.append(button);
  }
}
$('#keep').onclick = () => keep().catch(failed);
form.onsubmit = async e => {
  e.preventDefault();
  const input = $('input');
  if (input.disabled || !input.value.trim()) return;
  input.disabled = true;
  notice.textContent = 'Replying…';
  try { await browser({id,prompt:input.value,requestId:crypto.randomUUID()}); input.value = ''; await render(); }
  catch (e) { failed(e); }
  finally { input.disabled = false; input.focus(); }
};
async function start() {
  const ticket = location.hash.slice(1);
  history.replaceState(null,'','/console/preview');
  const pending = sessionStorage.getItem('keepPreview');
  sessionStorage.removeItem('keepPreview');
  if (ticket) id = (await browser({ticket})).id;
  if (!await render()) {
    await browser({id,prompt:'Show me a sample order update.'});
    await render();
  }
  if (!ticket && pending === id) await keep();
}
start().catch(failed);
</script></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      },
    },
  );
}
