// Warranty page for a brand's own website, served at /api/public/warranty-widget.js.
// The brand adds one line to its page, at the place where the warranty check has to appear:
//
//   <script src="https://<this API>/api/public/warranty-widget.js"></script>
//
// The page then opens with ?id=<serial number> from the QR on the product.
// This file runs in the visitor's browser on a website we do not control: plain JavaScript, its own
// styles inside a shadow root, and every value is added as text, never as HTML.
// The button colour follows the CSS variable --warranty-color when the website sets one.
(() => {
  const script = document.currentScript;
  const api = new URL('warranty/', script.src).href;

  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false && c !== ''));
    return node;
  };

  const date = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const days = (n) => `${n} day${n === 1 ? '' : 's'}`;
  const period = ({ period: n, unit }) => `${n} ${n === 1 ? unit.slice(0, -1) : unit}`;

  const STYLE = `
    :host { display: block; max-width: 30rem; margin: 1.5rem auto; color: #1f2937; font: 400 1rem/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    form, .card { display: grid; gap: .875rem; padding: 1.25rem; background: #fff; border: 1px solid #d1d5db; border-radius: .75rem; }
    .card { margin-top: 1rem; }
    .card form { padding: 1rem 0 0; border: 0; border-top: 1px solid #e5e7eb; border-radius: 0; }
    label { display: grid; gap: .25rem; font-size: .875rem; font-weight: 600; }
    input { width: 100%; min-height: 2.75rem; padding: .5rem .75rem; font: inherit; font-size: 1rem; font-weight: 400; color: inherit; background: #fff; border: 1px solid #9ca3af; border-radius: .5rem; }
    button { min-height: 2.75rem; padding: .5rem 1rem; font: inherit; font-weight: 600; color: #fff; background: var(--warranty-color, #1f2937); border: 0; border-radius: .5rem; cursor: pointer; }
    button:disabled { opacity: .6; cursor: progress; }
    input:focus-visible, button:focus-visible, a:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
    img { max-width: 10rem; max-height: 3rem; object-fit: contain; }
    h2 { margin: 0; font-size: 1.125rem; }
    p { margin: 0; }
    dl { display: grid; grid-template-columns: auto 1fr; gap: .25rem 1rem; margin: 0; }
    dt { color: #4b5563; }
    dd { margin: 0; text-align: right; font-weight: 600; overflow-wrap: anywhere; }
    .status { padding: .625rem .875rem; font-weight: 700; border-radius: .5rem; background: #e5e7eb; }
    .good { color: #065f46; background: #d1fae5; }
    .bad { color: #991b1b; background: #fee2e2; }
    .small { font-size: .875rem; color: #4b5563; white-space: pre-line; }
    .error { padding: .625rem .875rem; color: #991b1b; background: #fee2e2; border-radius: .5rem; }
    a { color: inherit; }`;

  const call = async (path, body) => {
    let res;
    try {
      // FormData (with the invoice file) is sent as it is; the browser sets its content type
      res = await fetch(api + path, body && { method: 'POST', body });
    } catch {
      throw new Error('No connection. Check your internet and try again.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'The warranty service is not available now. Please try again in a minute.');
    return data.data;
  };

  const result = el('div', { ariaLive: 'polite' });
  const fail = (err) => result.replaceChildren(el('div', { className: 'card' }, el('p', { className: 'error' }, err.message)));

  // Runs one request with the button locked, so a second click cannot send it again
  const busy = async (form, work) => {
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await work();
    } finally {
      button.disabled = false;
    }
  };

  const field = (label, props) => el('label', {}, label, el('input', props));

  const startForm = (w) => {
    const error = el('p', { className: 'error', hidden: true, role: 'alert' });
    // A sale date before today needs a photo or PDF of the bill
    const saleDate = el('input', { name: 'saleDate', type: 'date', required: true, max: w.today });
    const invoice = el('input', { name: 'invoice', type: 'file', accept: 'image/jpeg,image/png,image/webp,application/pdf', disabled: true });
    const invoiceField = el('label', { hidden: true }, 'Photo or PDF of the bill', invoice, el('span', { className: 'small' }, 'Needed because the sale date is before today. Up to 5 MB.'));
    saleDate.addEventListener('input', () => {
      const late = Boolean(saleDate.value) && saleDate.value < w.today;
      invoiceField.hidden = !late;
      invoice.disabled = !late;
      invoice.required = late;
    });
    const form = el(
      'form',
      {},
      el('h2', {}, 'Start the warranty'),
      field('Shop name', { name: 'shopName', required: true, minLength: 2, maxLength: 100, autocomplete: 'organization' }),
      el('label', {}, 'Sale date on the bill', saleDate),
      invoiceField,
      field('Customer name (optional)', { name: 'customerName', maxLength: 100, autocomplete: 'name' }),
      field('Customer phone (optional)', { name: 'customerPhone', type: 'tel', maxLength: 20, autocomplete: 'tel' }),
      field('Bill number (optional)', { name: 'invoiceNo', maxLength: 60 }),
      el('p', { className: 'small' }, 'Check the sale date. You cannot change it later.'),
      error,
      el('button', {}, 'Start warranty')
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      busy(form, async () => {
        error.hidden = true;
        try {
          const data = new FormData(form);
          if (!invoice.files.length) data.delete('invoice');
          show(await call(`${w.code}/start`, data));
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
        }
      });
    });
    return form;
  };

  const STATUS = {
    not_started: () => ['', 'The warranty has not started yet'],
    in: (w) => ['good', `In warranty: ${w.daysLeft ? `${days(w.daysLeft)} left` : 'today is the last day'}`],
    out: () => ['bad', 'Out of warranty'],
    replaced: () => ['bad', 'This product was replaced. Its warranty has moved to the new product.'],
    none: () => ['', 'This product is sold without warranty'],
  };

  const show = (w) => {
    const [tone, message] = STATUS[w.status](w);
    const covered = w.status === 'in' || w.status === 'out';
    const rows = [
      ['Product', w.productName],
      ['Serial number', w.code],
      ['not_started', 'in', 'out'].includes(w.status) && ['Warranty', period(w.warranty)],
      covered && ['Sold on', date(w.saleDate)],
      covered && [w.status === 'in' ? 'Valid until' : 'Ended on', date(w.warrantyEnd)],
    ].filter(Boolean);
    const { logoUrl, name, supportPhone, supportEmail } = w.brand || {};
    result.replaceChildren(
      el(
        'div',
        { className: 'card' },
        logoUrl && el('img', { src: logoUrl, alt: name }),
        el('p', { className: `status ${tone}` }, message),
        el('dl', {}, rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
        w.warranty.terms && w.status !== 'none' && el('p', { className: 'small' }, w.warranty.terms),
        (supportPhone || supportEmail) &&
          el(
            'p',
            { className: 'small' },
            'Need help? ',
            supportPhone && el('a', { href: `tel:${supportPhone.replace(/[^+\d]/g, '')}` }, supportPhone),
            supportPhone && supportEmail && ', ',
            supportEmail && el('a', { href: `mailto:${supportEmail}` }, supportEmail)
          ),
        w.status === 'not_started' && startForm(w)
      )
    );
  };

  const code = el('input', { name: 'id', required: true, maxLength: 200, autocomplete: 'off', placeholder: 'PX-7K4M-92QD', value: new URLSearchParams(location.search).get('id') || '' });
  const check = el('form', {}, el('label', {}, 'Serial number on the product', code), el('button', {}, 'Check warranty'));
  const find = () => busy(check, async () => show(await call(encodeURIComponent(code.value.trim())))).catch(fail);
  check.addEventListener('submit', (event) => {
    event.preventDefault();
    find();
  });

  const host = document.createElement('div');
  host.attachShadow({ mode: 'open' }).append(el('style', {}, STYLE), check, result);
  // Where the line was pasted; a script inside <head> shows at the end of the page
  const place = () => (script.closest('body') ? script.after(host) : document.body.append(host));
  if (document.body) place();
  else document.addEventListener('DOMContentLoaded', place);
  if (code.value) find();
})();
