const test = require('node:test');
const assert = require('node:assert/strict');
const {vtexBrScope} = require('../extension_helpers');
const {classifyTakeoverScope} = require('../takeover_runner');
const config = require('../site_config/www.hopeoficial.com.br.json');

test('VTEX BR scope recognizes beachwear without excluding underwear cuts or demi bras', () => {
  for (const name of [
    'top-biquini-cortininha-preto-hr601470',
    'calcinha-biquini-lacinho-bumbum-duplo-rosa-morango-hr903010',
    'calcinha-biquini-lacinho-estampa-dream-tech-estampa-dream-tech-lhj92510',
  ]) {
    assert.equal(vtexBrScope({name}).category, 'swim');
  }
  for (const name of ['Calcinha Fio Biquíni Renda Florence', 'Sutiã Meia Taça Bojo']) {
    assert.equal(classifyTakeoverScope({name}, config).decision, 'include');
  }
  for (const name of ['kit-extensor-de-sutia-bege', 'sutia-top-biquini']) {
    assert.equal(classifyTakeoverScope({name, category: 'Lingerie'}, config).decision, 'exclude');
  }
  assert.equal(vtexBrScope({name:'regata-em-microfibra-naked-preto'}).decision, 'review');
});
