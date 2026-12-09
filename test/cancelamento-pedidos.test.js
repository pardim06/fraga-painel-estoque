// test/cancelamento-pedidos.test.js
//
// Testes de integração com Bling e Nuvemshop SIMULADOS (fakes injetados via
// `deps` — sem mock de HTTP, sem token real, sem rede). Cobre exatamente os
// cenários pedidos: simulação nunca chama PATCH, modo real só cancela os
// pedidos certos, disjuntor trava acima do limite, falha da Nuvemshop aborta
// tudo, duas execuções não rodam ao mesmo tempo.
//
// publicarDados/buscarDadosPublicados tocam o Supabase de verdade se
// SUPABASE_URL/SUPABASE_SERVICE_KEY estiverem no ambiente — nos testes eles
// não estão (não carregamos .env aqui), então lib/supabase-publicar.js cai
// no modo "não configurado" (só loga um aviso e não falha), o que é
// exatamente o comportamento querido: testes não tocam em dado nenhum.

const test = require('node:test');
const assert = require('node:assert/strict');
const { executarCancelamento } = require('../scripts/cancelamento-pedidos');

const CONFIG_BASE = {
  ativo: true,
  modoSimulacao: true,
  prazoPixMin: 60,
  prazoCartaoMin: 300,
  prazoBoletoMin: 7200,
  janelaBuscaDias: 14,
  limiteDisjuntor: 30,
};

const AGORA = new Date('2026-12-09T10:00:00Z');

function pedidoBling(numeroLoja, overrides = {}) {
  return { id: 1000 + Number(numeroLoja), numero: 9000 + Number(numeroLoja), numeroLoja, data: '2026-12-09', total: 100, contato: 'Fulano', ...overrides };
}

// Pedido "1503" criado 2h atrás (10:00 - 2h), pix pendente -> deveria cancelar (prazo 60min).
const NUVEMSHOP_PADRAO = {
  1503: { paymentStatus: 'pending', orderStatus: 'open', paymentMethod: 'pix', createdAtISO: '2026-12-09T08:00:00Z' },
  1502: { paymentStatus: 'paid', orderStatus: 'open', paymentMethod: 'pix', createdAtISO: '2026-12-09T09:00:00Z' },
};

function fakeDeps({ bling = [pedidoBling('1503'), pedidoBling('1502')], nuvemshop = NUVEMSHOP_PADRAO, falharNuvemshop = false } = {}) {
  const chamadasCancelar = [];
  const chamadasNotificar = [];
  return {
    chamadasCancelar,
    chamadasNotificar,
    deps: {
      listarPedidosEmAberto: async () => bling,
      listarPedidosNuvemshop: async () => {
        if (falharNuvemshop) throw new Error('Nuvemshop fora do ar (simulado)');
        return nuvemshop;
      },
      cancelarPedido: async (token, pedidoId) => {
        chamadasCancelar.push(pedidoId);
      },
      buscarQuantidadeItens: async () => 1,
      // Nunca deve bater na API real do CallMeBot/Z-API/Gmail durante os testes.
      enviarNotificacao: async (corpo, titulo) => {
        chamadasNotificar.push({ corpo, titulo });
        return true;
      },
    },
  };
}

test('modo simulação: nenhum PATCH é chamado, mesmo com pedido a cancelar', async () => {
  const { deps, chamadasCancelar } = fakeDeps();
  const resultado = await executarCancelamento({
    blingToken: 'fake-token',
    config: { ...CONFIG_BASE, modoSimulacao: true },
    acao: 'simular',
    agora: AGORA,
    deps,
  });

  assert.equal(resultado.modoSimulacao, true);
  assert.equal(resultado.totalCancelar, 1); // só o 1503 (pix pendente há 2h)
  assert.equal(chamadasCancelar.length, 0, 'não deveria ter chamado cancelarPedido em simulação');
});

test('modo real: cancela só os pedidos certos (não mexe no pago)', async () => {
  const { deps, chamadasCancelar } = fakeDeps();
  const resultado = await executarCancelamento({
    blingToken: 'fake-token',
    config: { ...CONFIG_BASE, modoSimulacao: false },
    acao: 'rodar_real',
    agora: AGORA,
    deps,
  });

  assert.equal(resultado.modoSimulacao, false);
  assert.deepEqual(chamadasCancelar, [2503], 'deveria cancelar só o pedido Bling id 2503 (numeroLoja 1503, pix pendente vencido)');
  const linhaPago = resultado.linhas.find((l) => l.numeroLoja === '1502');
  assert.equal(linhaPago.acao, 'ignorar');
  assert.equal(resultado.totalUnidadesLiberadas, 1, 'deveria contar as unidades do pedido cancelado');
});

test('disjuntor: acima do limite, não cancela nada e marca disjuntorAcionado', async () => {
  // 3 pedidos "a cancelar" com limite configurado em 2.
  const bling = ['1', '2', '3'].map((n) => pedidoBling(n));
  const nuvemshop = {
    1: { paymentStatus: 'voided', orderStatus: 'open', paymentMethod: 'pix', createdAtISO: '2026-12-09T08:00:00Z' },
    2: { paymentStatus: 'voided', orderStatus: 'open', paymentMethod: 'pix', createdAtISO: '2026-12-09T08:00:00Z' },
    3: { paymentStatus: 'voided', orderStatus: 'open', paymentMethod: 'pix', createdAtISO: '2026-12-09T08:00:00Z' },
  };
  const { deps, chamadasCancelar, chamadasNotificar } = fakeDeps({ bling, nuvemshop });

  const resultado = await executarCancelamento({
    blingToken: 'fake-token',
    config: { ...CONFIG_BASE, modoSimulacao: false, limiteDisjuntor: 2 },
    acao: 'rodar_real',
    agora: AGORA,
    deps,
  });

  assert.equal(resultado.disjuntorAcionado, true);
  assert.equal(resultado.totalCancelar, 3);
  assert.equal(chamadasCancelar.length, 0, 'disjuntor deveria impedir qualquer cancelamento');
  assert.equal(chamadasNotificar.length, 1, 'deveria alertar sobre o disjuntor acionado');
});

test('falha ao ler Nuvemshop aborta tudo, sem cancelar nada', async () => {
  const { deps, chamadasCancelar } = fakeDeps({ falharNuvemshop: true });

  const resultado = await executarCancelamento({
    blingToken: 'fake-token',
    config: { ...CONFIG_BASE, modoSimulacao: false },
    acao: 'rodar_real',
    agora: AGORA,
    deps,
  });

  assert.equal(resultado.abortado, true);
  assert.equal(chamadasCancelar.length, 0);
});

test('Nuvemshop devolve vazio mas Bling tem pedido em aberto: aborta por leitura suspeita', async () => {
  const { deps, chamadasCancelar } = fakeDeps({ bling: [pedidoBling('1503')], nuvemshop: {} });

  const resultado = await executarCancelamento({
    blingToken: 'fake-token',
    config: { ...CONFIG_BASE, modoSimulacao: false },
    acao: 'rodar_real',
    agora: AGORA,
    deps,
  });

  assert.equal(resultado.abortado, true);
  assert.match(resultado.motivo, /suspeito/i);
  assert.equal(chamadasCancelar.length, 0);
});

test('duas execuções não rodam ao mesmo tempo (reentrância no mesmo processo)', async () => {
  const { deps } = fakeDeps();
  const [r1, r2] = await Promise.all([
    executarCancelamento({ blingToken: 'fake-token', config: CONFIG_BASE, acao: 'simular', agora: AGORA, deps }),
    executarCancelamento({ blingToken: 'fake-token', config: CONFIG_BASE, acao: 'simular', agora: AGORA, deps }),
  ]);

  const abortados = [r1, r2].filter((r) => r.abortado && /em andamento/.test(r.motivo || ''));
  assert.equal(abortados.length, 1, 'uma das duas execuções concorrentes deveria ser rejeitada');
});
