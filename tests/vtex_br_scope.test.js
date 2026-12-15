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

test('Brazilian queues and take-over keep lingerie-style sleepwear', () => {
  const loungerie = require('../site_config/www.loungerie.com.br.json');
  const cases = [
    ['include', [
      'camisola-alcas-finas-em-renda-e-microfibra-love-stories-bege-ballet-00l11550',
      'camisola-alcas-finas-em-microfibra-e-love-stories-pijama-vermelho-cherry-00l11550',
      'baby-doll-alcas-finas-em-cetim-com-renda-love-stories-glow-pink-volupia-0lcs1870',
      'kit-camisola-e-robe-cetim-bella-luna-preto-con-35-05-0131-316',
      'Lace Gown', 'Lace chemise', 'Satin slip', 'Nightgown', 'Nightdress', 'Négligée', 'Peignoir set',
    ]],
    ['exclude', [
      'pijama-longo-em-viscose-dreams-preto-com-poa-off-white-00mcl010',
      'short-doll-alcas-finas-em-renda-e-microfibra-love-stories-bege-ballet-00lcs550',
      'shortdoll-cetim-renda-angelina-nude-35-17-0066-96',
      'robe-curto-manga-longa-cetim-bella-luna-preto-35-07-0044-002',
      'kit-de-dormir-pepi-rosa-pale-lilac-40-06-0016-1009',
      'Roupão em cetim', 'Camisa de dormir', 'Camiseta de dormir', 'Pajama set', 'Short pajamas',
      'Dressing gown', 'Evening Gown', 'Wedding Gown', 'Ball Gown', 'Bridal Gown', 'Plain sleep shirt', 'Sleep tee', 'Camisola de praia', 'Pijama com camisola',
    ]],
  ];
  for (const [decision, names] of cases) {
    for (const name of names) {
      assert.equal(vtexBrScope({name}).decision, decision, name);
      for (const site of [config, loungerie]) {
        assert.equal(classifyTakeoverScope({name, category: 'Pijamas e Camisolas'}, site).decision, decision, name);
      }
    }
  }
});

test('Brazilian scope recognizes garter belts in accessory categories and excludes hosiery', () => {
  for (const name of ['Cinta Liga em Renda Cherry', 'Cinta Liga At Night', 'Lace Garter Belt', 'Lace Suspender Belt'])
    assert.equal(vtexBrScope({name, category: 'Acessórios'}).category, 'garter belts', name);
  for (const name of ['Liga de Perna Avulsa', 'Meia-Calça', 'Lace Stockings', 'Opaque Tights'])
    assert.equal(vtexBrScope({name, category: 'Lingerie'}).decision, 'exclude', name);
});
