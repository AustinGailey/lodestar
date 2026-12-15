/* Harbor Bikes page code. Conventions the static wiring check relies on:
   every control is an element with data-a="<action>", every action is `actions.<name> = ...`,
   and every server call goes through api(METHOD, "/path/with/{params}", {params}). */
'use strict';
const $ = s => document.querySelector(s);
const say = (t, err) => { const m = $('#msg'); m.textContent = t; m.className = err ? 'err' : ''; };

async function api(method, path, params, body) {
  const url = path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(params[k]));
  const qs = method === 'GET' && params && params.query ? '?' + new URLSearchParams(params.query) : '';
  const r = await fetch(url + qs, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || r.status);
  return data;
}

const actions = {};

actions.search = async function () {
  const date = $('#date').value;
  if (!date) return say('Pick a day first.', true);
  const bikes = await api('GET', '/api/bikes', { query: { date } });
  $('#bikes').innerHTML = bikes.map(b => `<li class="${b.available ? '' : 'off'}">${b.name} · $${(b.day_rate_cents / 100).toFixed(2)} ` +
    (b.available ? `<button data-a="book" data-v="${b.id}">Book</button>` : '(booked)') + '</li>').join('');
};

actions.book = async function (el) {
  const booking = await api('POST', '/api/bookings', null, { bike: el.dataset.v, date: $('#date').value, name: $('#name').value, email: $('#email').value });
  say(`Booked: ${booking.id}. A confirmation is on its way to ${booking.email}.`);
  await actions.search();
  await actions['my-bookings']();
};

actions['my-bookings'] = async function () {
  const email = $('#email').value;
  if (!email) return say('Enter your email first.', true);
  const rows = await api('GET', '/api/bookings', { query: { email } });
  $('#mine').innerHTML = rows.map(b => `<li class="${b.status === 'cancelled' ? 'off' : ''}">${b.id} · ${b.bike} · ${b.date} · ${b.status} ` +
    (b.status === 'confirmed' ? `<button data-a="cancel" data-v="${b.id}">Cancel</button>` : '') + '</li>').join('') || '<li class="off">No bookings yet.</li>';
};

actions.cancel = async function (el) {
  const booking = await api('POST', '/api/bookings/{id}/cancel', { id: el.dataset.v });
  say(`Cancelled ${booking.id}.`);
  await actions['my-bookings']();
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if (!el) return;
  const fn = actions[el.dataset.a];
  if (!fn) return say('Nothing is wired to "' + el.dataset.a + '".', true);
  fn(el).catch(x => say(x.message, true));
});
$('#date').value = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
