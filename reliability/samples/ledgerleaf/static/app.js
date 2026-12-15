/* Ledgerleaf page code. Same conventions as the other sample: data-a controls, actions.<name>, api(METHOD, "/path/{param}", {param}). */
'use strict';
const $ = s => document.querySelector(s);
const say = (t, err) => { const m = $('#msg'); m.textContent = t; m.className = err ? 'err' : ''; };
const money = c => '$' + (c / 100).toFixed(2);
let current = null;

async function api(method, path, params, body) {
  const url = path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(params[k]));
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.status);
  return data;
}

function show(inv) {
  current = inv;
  $('#inv').hidden = false;
  $('#invTitle').textContent = `${inv.id} · ${inv.status}`;
  $('#invBody').innerHTML = inv.lines.map(l => `<div>${l.qty} × ${l.desc} @ ${money(l.unit_cents)}</div>`).join('') + `<div><b>Total ${money(inv.total_cents)}</b></div>`;
}

const actions = {};

actions.create = async function () {
  const line = { desc: $('#desc').value, qty: parseInt($('#qty').value, 10), unit_cents: Math.round(parseFloat($('#unit').value) * 100) };
  show(await api('POST', '/api/invoices', null, { customer: $('#customer').value, email: $('#email').value, lines: [line] }));
  say('Invoice created.');
};

actions.send = async function () {
  show(await api('POST', '/api/invoices/{id}/send', { id: current.id }));
  say('Sent to ' + (current.email || 'the customer') + '.');
};

actions.export = async function () {
  let job = await api('POST', '/api/invoices/{id}/export', { id: current.id });
  say('Export queued…');
  for (let i = 0; i < 40 && job.status !== 'done'; i++) {
    await new Promise(r => setTimeout(r, 250));
    job = await api('GET', '/api/jobs/{id}', { id: job.id });
  }
  if (job.status !== 'done') return say('The export is still queued. Nothing picked it up.', true);
  $('#dl').innerHTML = `<a href="/api/exports/${job.file}" download>Download ${job.file}</a>`;
  say('Export ready.');
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if (!el) return;
  const fn = actions[el.dataset.a];
  if (!fn) return say('Nothing is wired to "' + el.dataset.a + '".', true);
  fn(el).catch(x => say(x.message, true));
});
