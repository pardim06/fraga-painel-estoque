// Variações no ML: cada variação vira uma entrada com o SKU e o estoque dela,
// e a correção de variação usa o endpoint da variação individual, só pra baixo.
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { skusDoItem, compararEstoques, corrigirEstoqueML } = require('../verificador-estoque-ml-bling');

test('anúncio simples usa o SKU do anúncio', () => {
  const r = skusDoItem({ id: 'MLB1', available_quantity: 3, attributes: [{ id: 'SELLER_SKU', value_name: '6889' }] });
  assert.deepEqual(r.entradas, [{ sku: '6889', qtd: 3, variationId: null }]);
});

test('anúncio com variação: uma entrada por variação, ignora o SKU do pai', () => {
  const r = skusDoItem({
    id: 'MLB2', available_quantity: 5, seller_custom_field: 'PAI',
    variations: [
      { id: 11, available_quantity: 2, attributes: [{ id: 'SELLER_SKU', value_name: '1297' }] },
      { id: 12, available_quantity: 3, seller_custom_field: '1299' },
      { id: 13, available_quantity: 1, attributes: [] },
    ],
  });
  assert.deepEqual(r.entradas, [
    { sku: '1297', qtd: 2, variationId: 11 },
    { sku: '1299', qtd: 3, variationId: 12 },
  ]);
  assert.equal(r.variacoesSemSku, 1);
});

test('compara variação contra o saldo do Bling', () => {
  const ml = { '1297': { qtd: 2, nome: 'X', itens: [{ itemId: 'MLB2', variationId: 11, qtd: 2 }] } };
  const { divergencias } = compararEstoques({ '1297': { saldo: 0 } }, ml, {});
  assert.equal(divergencias.length, 1);
  assert.equal(divergencias[0].diferenca, -2);
});

test('correção: variação desce pelo endpoint da variação; não sobe', async () => {
  const chamadas = [];
  const original = axios.put;
  axios.put = async (url, body) => { chamadas.push({ url, body }); return { data: {} }; };
  try {
    const desce = { sku: '1297', diferenca: -2, qtdML: 2, qtdAlvoML: 0, itens: [{ itemId: 'MLB2', variationId: 11, qtd: 2 }] };
    const sobe = { sku: '1299', diferenca: 2, qtdML: 1, qtdAlvoML: 3, itens: [{ itemId: 'MLB2', variationId: 12, qtd: 1 }] };
    const simples = { sku: '6889', diferenca: -1, qtdML: 1, qtdAlvoML: 0, itens: [{ itemId: 'MLB1', variationId: null, qtd: 1 }] };
    await corrigirEstoqueML('t', [desce, sobe, simples], new Set());
    assert.deepEqual(chamadas.map((c) => c.url), [
      'https://api.mercadolibre.com/items/MLB2/variations/11',
      'https://api.mercadolibre.com/items/MLB1',
    ]);
    assert.deepEqual(chamadas[0].body, { available_quantity: 0 });
    assert.equal(desce.corrigido, true);
    assert.equal(sobe.corrigido, false);
    assert.equal(simples.corrigido, true);
  } finally {
    axios.put = original;
  }
});
