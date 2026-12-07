import assert from 'node:assert/strict';

const cases = ['innerHTML', 'dangerouslySetInnerHTML', 'form-read', 'form-setup', 'form-write'];
const [name, mode] = process.argv.slice(2);
assert(cases.includes(name), `Choose one of: ${cases.join(', ')}`);
assert(mode === undefined || mode === '--check');
const checkOnly = mode === '--check';

const formCase = name.startsWith('form-');
const specifier = formCase ? 'what-core/form' : 'what-core';
const entry = import.meta.resolve(specifier);
const runtime = await import(specifier);

const samples = [];
let batchSize = 1;
let warmups;
let jsdom;
let fixture;

async function measureHTML() {
  const { h, mount, signal, flushSync } = runtime;
  const { JSDOM } = await import('jsdom');
  jsdom = import.meta.resolve('jsdom/package.json');
  const dom = new JSDOM('<!doctype html><div id="app"></div>');
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  const container = document.querySelector('#app');
  const variants = [
    { __html: '<p data-status="ready"><strong>Order ready</strong></p>' },
    { __html: '<p data-status="review"><em>Review address</em></p>' },
  ];
  const html = signal(variants[0]);
  const stop = mount(h('section', { [name]: () => html() }), container);
  const element = container.firstElementChild;
  let child = element.firstElementChild;
  assert.equal(element.innerHTML, variants[0].__html, 'initial HTML');
  warmups = 500;
  const iterations = checkOnly ? 4 : warmups + 2000;

  try {
    for (let step = 1; step <= iterations; step++) {
      const next = variants[step % variants.length];
      const started = performance.now();
      html(next);
      flushSync();
      const duration = performance.now() - started;

      assert.equal(container.firstElementChild, element, 'kept the mounted element');
      assert.equal(element.innerHTML, next.__html, 'post-mount HTML replacement');
      assert.equal(child.parentNode, null, 'detached the previous child');
      child = element.firstElementChild;
      if (!checkOnly && step > warmups) samples.push(duration * 1e6);
    }
  } finally {
    try {
      stop();
      assert.equal(element.isConnected, false, 'unmounted the element');
    } finally {
      dom.window.close();
    }
  }
  fixture = { variants, updates: iterations };
}

const defaults = {
  email: 'ada@example.test',
  phone: '',
  shipping: { name: 'Ada', street: '12 Garden Way', city: 'Boston', region: 'MA', postal: '', country: 'US' },
  billing: { name: 'Ada', street: '12 Garden Way', city: 'Boston', postal: '02110' },
};
const fields = [
  'email', 'phone', 'shipping.name', 'shipping.street', 'shipping.city',
  'shipping.region', 'shipping.postal', 'shipping.country', 'billing.name',
  'billing.street', 'billing.city', 'billing.postal',
];
const errorSets = [
  { email: { type: 'required', message: 'Enter your email' } },
  { email: { type: 'format', message: 'Use a valid email address' }, 'shipping.postal': { type: 'required', message: 'Enter a postal code' } },
  { phone: { type: 'format', message: 'Include the country code' } },
  {},
];
const emailWrites = [
  { type: 'required', message: 'Enter a contact email' },
  { type: 'format', message: 'Provide an email in name@example.com format' },
];

function setupForm() {
  const form = runtime.useForm({ defaultValues: defaults });
  for (const field of fields) form.register(field);
  return form;
}

function snapshotScore(errors) {
  return (errors.email?.message.length ?? 0)
    + 3 * (errors['shipping.postal']?.message.length ?? 0)
    + 7 * (errors.phone?.message.length ?? 0);
}

function measureForm() {
  const operation = {
    'form-read': { size: 32768, run: readBatch },
    'form-setup': { size: 128, run: setupBatch },
    'form-write': { size: 2048, run: writeBatch },
  }[name];
  batchSize = checkOnly ? 8 : operation.size;
  warmups = 20;
  const forms = name === 'form-setup' ? [] : errorSets.map((errors) => {
    const form = setupForm();
    assert.deepEqual(form.formState.errors, {}, 'initial errors');
    for (const [field, error] of Object.entries(errors)) form.setError(field, error);
    assert.deepEqual(form.formState.errors, errors, 'populated errors');
    return form;
  });
  const expectedScore = errorSets.reduce((total, errors) => total + snapshotScore(errors), 0)
    * batchSize / errorSets.length;
  const created = new Array(batchSize);
  let nextWrite = 0;

  function readBatch() {
    let score = 0;
    for (let i = 0; i < batchSize; i++) {
      score += snapshotScore(forms[i % forms.length].formState.errors);
    }
    return score;
  }

  function setupBatch() {
    for (let i = 0; i < batchSize; i++) created[i] = setupForm();
  }

  function writeBatch() {
    for (let i = 0; i < batchSize; i += forms.length) {
      const error = emailWrites[nextWrite];
      for (const form of forms) form.setError('email', error);
      nextWrite ^= 1;
    }
  }

  // Exercise an actual error change before timing. Each timed write cycle
  // starts with the opposite value to the one left behind by the prior cycle.
  if (name === 'form-write') {
    for (const [index, form] of forms.entries()) {
      form.setError('email', emailWrites[1]);
      assert.deepEqual(form.formState.errors, { ...errorSets[index], email: emailWrites[1] }, 'changed email error');
    }
  }

  for (let sample = 0; sample < (checkOnly ? 2 : warmups + 40); sample++) {
    const started = performance.now();
    const score = operation.run();
    const duration = performance.now() - started;

    if (name === 'form-read') {
      assert.equal(score, expectedScore, 'form read checksum');
    } else if (name === 'form-setup') {
      for (const index of [0, batchSize - 1]) {
        assert.equal(created[index].getValue('shipping.street'), defaults.shipping.street, 'registered field value');
        assert.deepEqual(created[index].formState.errors, {}, 'fresh controller errors');
      }
      assert.notEqual(created[0].formState, created[batchSize - 1].formState, 'independent controllers');
      created.fill(null);
    } else {
      for (const [index, form] of forms.entries()) {
        assert.deepEqual(form.formState.errors, { ...errorSets[index], email: emailWrites[nextWrite ^ 1] }, 'written email error');
      }
    }

    if (!checkOnly && sample >= warmups) samples.push(duration * 1e6 / batchSize);
  }

  if (name === 'form-read') {
    for (const [index, form] of forms.entries()) {
      assert.deepEqual(form.formState.errors, errorSets[index], 'errors after repeated reads');
    }
  }
  fixture = { fields, forms: forms.length, errorSets, expectedScore: name === 'form-read' ? expectedScore : undefined };
}

if (formCase) measureForm();
else await measureHTML();
console.log(JSON.stringify({ name, entry, jsdom, warmups, batchSize, fixture, samples }));
