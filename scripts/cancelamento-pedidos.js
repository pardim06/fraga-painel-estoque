// scripts/cancelamento-pedidos.js
//
// Cancela automaticamente no Bling os pedidos "Em aberto" da loja do site
// (idLoja 206340947) que não foram pagos, usando a Nuvemshop como fonte da
// verdade do pagamento (SOMENTE LEITURA — nunca escreve nada lá). Cancelar
// libera a reserva de estoque desses pedidos.
//
// Modos de execução (env ACAO, vindo do workflow_dispatch ou do cron):
//   auto          - execução agendada normal; só faz algo se config.ativo=true,
//                    respeita config.modoSimulacao.
//   simular       - força modo simulação (nunca chama PATCH no Bling),
//                    independente de ativo/pausado — pra testar.
//   rodar_real    - força modo real (CANCELA de verdade), independente de
//                    ativo/pausado — usado pelo botão do painel após confirmação.
//   salvar_config - só grava a configuração nova no Supabase, não lê nem
//                    cancela nenhum pedido.
//   reverter      - recoloca UM pedido (env PEDIDO_ID) em "Em aberto" de novo.
//
// IMPORTANTE: chama getBlingAccessToken() só uma vez por execução (gira o
// refresh_token) — por isso o workflow desse script usa o MESMO grupo de
// concorrência (ml-bling-token) de todo o resto que mexe com Bling/ML. Isso
// também é o que garante que duas execuções nunca rodam ao mesmo tempo.

require('dotenv').config();
const { getBlingAccessToken } = require('../lib/tokens');
const { listarPedidosEmAberto, cancelarPedido, reverterPedido, buscarQuantidadeItens } = require('../lib/bling-pedidos');
const { listarPedidosNuvemshop } = require('../lib/nuvemshop-pedidos');
const { decidirAcao } = require('../lib/cancelamento-decisao');
const { enviarNotificacao } = require('../lib/notificar');
const { publicarDados, buscarDadosPublicados } = require('../lib/supabase-publicar');

const ID_LOJA_SITE = 206340947;
const HISTORICO_MAX = 1000;

const CONFIG_PADRAO = {
  ativo: false,
  modoSimulacao: true,
  prazoPixMin: 60,
  prazoCartaoMin: 300,
  prazoBoletoMin: 7200,
  janelaBuscaDias: 14,
  limiteDisjuntor: 30,
};

async function lerConfig() {
  const salva = await buscarDadosPublicados('cancelamento-config.json');
  return { ...CONFIG_PADRAO, ...(salva || {}) };
}

async function salvarConfig(novaConfig) {
  const atual = await lerConfig();
  const atualizada = { ...atual, ...novaConfig };
  await publicarDados('cancelamento-config.json', atualizada);
  return atualizada;
}

// Reentrância dentro do MESMO processo (defesa extra — a proteção de verdade
// contra duas execuções simultâneas é o grupo de concorrência do GitHub
// Actions, igual a todo script que mexe com o token do Bling).
let emExecucao = false;

// deps é injetável pra teste (veja test/cancelamento-pedidos.test.js) — em
// produção usa sempre os clientes reais importados no topo do arquivo.
async function executarCancelamento({ blingToken, config, acao, agora = new Date(), deps = {} }) {
  const {
    listarPedidosEmAberto: _listarBling = listarPedidosEmAberto,
    listarPedidosNuvemshop: _listarNuvemshop = listarPedidosNuvemshop,
    cancelarPedido: _cancelar = cancelarPedido,
    buscarQuantidadeItens: _buscarQuantidade = buscarQuantidadeItens,
    enviarNotificacao: _notificar = enviarNotificacao,
  } = deps;

  if (emExecucao) {
    return { abortado: true, motivo: 'Já existe uma execução em andamento neste processo.' };
  }
  emExecucao = true;

  try {
    const modoSimulacaoEfetivo = acao === 'rodar_real' ? false : acao === 'simular' ? true : config.modoSimulacao;

    const pedidosBling = await _listarBling(blingToken, { idLoja: ID_LOJA_SITE, janelaDias: config.janelaBuscaDias });

    let pedidosNuvemshop;
    try {
      pedidosNuvemshop = await _listarNuvemshop(config.janelaBuscaDias);
    } catch (err) {
      const erro = err.response?.data?.message || err.message;
      await _notificar(
        `*CANCELAMENTO DE PEDIDOS - ABORTADO*\n\nFalha ao ler pedidos da Nuvemshop (${erro}). Nenhum pedido foi cancelado.`,
        'Cancelamento de pedidos abortado (falha na Nuvemshop)'
      );
      return { abortado: true, motivo: `Falha ao ler Nuvemshop: ${erro}` };
    }

    // Proteção contra leitura incompleta/suspeita da Nuvemshop (ex.: API
    // devolvendo vazio) — se o Bling tem pedidos em aberto na janela mas a
    // Nuvemshop não devolveu NENHUM pedido, algo está errado: aborta sem
    // cancelar nada em vez de arriscar tratar tudo como "não encontrado".
    if (pedidosBling.length > 0 && Object.keys(pedidosNuvemshop).length === 0) {
      await _notificar(
        '*CANCELAMENTO DE PEDIDOS - ABORTADO*\n\nA Nuvemshop devolveu 0 pedidos na janela de busca, mas o Bling tem pedidos em aberto. Leitura da Nuvemshop parece incompleta — nenhum pedido foi cancelado.',
        'Cancelamento de pedidos abortado (leitura suspeita da Nuvemshop)'
      );
      return { abortado: true, motivo: 'Leitura da Nuvemshop veio vazia com pedidos em aberto no Bling — suspeito de falha parcial.' };
    }

    const linhas = pedidosBling.map((pedido) => {
      const pedidoNuvemshop = pedidosNuvemshop[String(pedido.numeroLoja)] || null;
      const decisao = decidirAcao(
        pedidoNuvemshop,
        { pixMin: config.prazoPixMin, cartaoMin: config.prazoCartaoMin, boletoMin: config.prazoBoletoMin },
        agora
      );
      return {
        pedidoId: pedido.id,
        numero: pedido.numero,
        numeroLoja: pedido.numeroLoja,
        data: pedido.data,
        total: pedido.total,
        contato: pedido.contato,
        statusNuvemshop: pedidoNuvemshop?.paymentStatus || null,
        metodoPagamento: pedidoNuvemshop?.paymentMethod || null,
        acao: decisao.acao,
        motivo: decisao.motivo,
      };
    });

    const paraCancelar = linhas.filter((l) => l.acao === 'cancelar');
    const disjuntorAcionado = paraCancelar.length > config.limiteDisjuntor;

    if (disjuntorAcionado) {
      await _notificar(
        `*CANCELAMENTO DE PEDIDOS - DISJUNTOR ACIONADO*\n\n${paraCancelar.length} pedido(s) seriam cancelados numa única execução (limite: ${config.limiteDisjuntor}). Nada foi cancelado — aprovação manual necessária.`,
        'Cancelamento de pedidos: disjuntor de segurança acionado'
      );
    } else {
      // Quantidade de itens — só vale a pena buscar pra quem de fato vai ser
      // (ou seria) cancelado, em qualquer modo (simulação mostra a estimativa).
      for (const linha of paraCancelar) {
        try {
          linha.unidades = await _buscarQuantidade(blingToken, linha.pedidoId);
        } catch {
          linha.unidades = null;
        }
      }
      if (!modoSimulacaoEfetivo) {
        for (const linha of paraCancelar) {
          try {
            await _cancelar(blingToken, linha.pedidoId);
            linha.resultado = 'cancelado';
          } catch (err) {
            linha.resultado = 'falha';
            linha.erro = err.response?.data?.message || err.message;
          }
        }
      }
    }

    const totalUnidadesLiberadas = paraCancelar.reduce((soma, l) => {
      if (modoSimulacaoEfetivo || l.resultado === 'cancelado') return soma + (l.unidades || 0);
      return soma;
    }, 0);

    const resultado = {
      executadoEm: agora.toISOString(),
      acao,
      modoSimulacao: modoSimulacaoEfetivo,
      disjuntorAcionado,
      totalEmAberto: linhas.length,
      totalCancelar: paraCancelar.length,
      totalAguardar: linhas.filter((l) => l.acao === 'aguardar').length,
      totalIgnorar: linhas.filter((l) => l.acao === 'ignorar').length,
      totalUnidadesLiberadas,
      linhas,
    };

    await publicarDados('cancelamento-resultado.json', resultado);

    if (!modoSimulacaoEfetivo && !disjuntorAcionado) {
      await registrarHistorico(paraCancelar, agora);
    }

    return resultado;
  } finally {
    emExecucao = false;
  }
}

async function registrarHistorico(paraCancelar, agora) {
  const cancelados = paraCancelar.filter((l) => l.resultado === 'cancelado' || l.resultado === 'falha');
  if (cancelados.length === 0) return;

  let historico = (await buscarDadosPublicados('cancelamento-historico.json')) || [];
  const novasEntradas = cancelados.map((l) => ({
    dataHora: agora.toISOString(),
    pedidoId: l.pedidoId,
    numero: l.numero,
    numeroLoja: l.numeroLoja,
    motivo: l.motivo,
    resultado: l.resultado,
    erro: l.erro || null,
    acaoManual: null, // preenchido como 'revertido' se alguém usar o botão Reverter
  }));

  historico = [...novasEntradas, ...historico].slice(0, HISTORICO_MAX);
  await publicarDados('cancelamento-historico.json', historico);
}

async function executarReversao(blingToken, pedidoId, agora = new Date()) {
  let historico = (await buscarDadosPublicados('cancelamento-historico.json')) || [];
  const entrada = historico.find((h) => String(h.pedidoId) === String(pedidoId));

  try {
    await reverterPedido(blingToken, pedidoId);
    if (entrada) entrada.acaoManual = `revertido em ${agora.toISOString()}`;
    await publicarDados('cancelamento-historico.json', historico);
    return { ok: true };
  } catch (err) {
    return { ok: false, erro: err.response?.data?.message || err.message };
  }
}

async function main() {
  const acao = process.env.ACAO || 'auto';

  if (acao === 'salvar_config') {
    const camposNumericos = ['prazoPixMin', 'prazoCartaoMin', 'prazoBoletoMin', 'janelaBuscaDias', 'limiteDisjuntor'];
    const novaConfig = {};
    if (process.env.ATIVO !== undefined && process.env.ATIVO !== '') novaConfig.ativo = process.env.ATIVO === 'true';
    if (process.env.MODO_SIMULACAO !== undefined && process.env.MODO_SIMULACAO !== '') {
      novaConfig.modoSimulacao = process.env.MODO_SIMULACAO === 'true';
    }
    for (const campo of camposNumericos) {
      const envVar = campo.replace(/([A-Z])/g, '_$1').toUpperCase(); // prazoPixMin -> PRAZO_PIX_MIN
      if (process.env[envVar] !== undefined && process.env[envVar] !== '') novaConfig[campo] = Number(process.env[envVar]);
    }
    const config = await salvarConfig(novaConfig);
    console.log('Configuração salva:', JSON.stringify(config));
    return;
  }

  // Lê a config (não precisa de token do Bling) ANTES de decidir se vale a
  // pena girar o refresh_token — rodando a cada 10min, não faz sentido gastar
  // uma rotação de token à toa enquanto está pausado.
  if (acao === 'auto') {
    const config = await lerConfig();
    if (!config.ativo) {
      console.log('Cancelamento automático está PAUSADO — nada a fazer.');
      return;
    }
  }

  const blingToken = await getBlingAccessToken();

  if (acao === 'reverter') {
    const pedidoId = process.env.PEDIDO_ID;
    if (!pedidoId) throw new Error('ACAO=reverter precisa de PEDIDO_ID.');
    const resultado = await executarReversao(blingToken, pedidoId);
    console.log(resultado.ok ? `Pedido ${pedidoId} revertido para "Em aberto".` : `Falha ao reverter: ${resultado.erro}`);
    return;
  }

  const config = await lerConfig();
  const resultado = await executarCancelamento({ blingToken, config, acao });

  if (resultado.abortado) {
    console.log(`Execução abortada: ${resultado.motivo}`);
    return;
  }

  console.log(
    `Cancelamento (${resultado.modoSimulacao ? 'SIMULAÇÃO' : 'REAL'}): ${resultado.totalEmAberto} pedido(s) em aberto, ` +
    `${resultado.totalCancelar} a cancelar, ${resultado.totalAguardar} aguardando prazo, ${resultado.totalIgnorar} ignorado(s).` +
    (resultado.disjuntorAcionado ? ' DISJUNTOR ACIONADO — nada foi cancelado.' : '')
  );
}

module.exports = { executarCancelamento, executarReversao, lerConfig, salvarConfig, CONFIG_PADRAO, ID_LOJA_SITE };

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro no cancelamento de pedidos:', err.response?.data || err.message);
    process.exit(1);
  });
}
