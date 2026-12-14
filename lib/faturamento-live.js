// lib/faturamento-live.js
//
// Dado "ao vivo" do painel comercial — faturamento do mês, pedidos, ticket
// médio, por canal, série diária, comparação com o mês passado, projeção e
// últimas vendas. Chamado de dentro do verificador de estoque (a cada 5min)
// pra reaproveitar o blingToken que já foi buscado ali, sem gastar uma
// rotação de token extra só pra isso.
//
// "Top produtos do mês" e "desempenho por categoria" NÃO estão aqui —
// precisam do detalhe de cada pedido (itens), que é uma chamada por pedido;
// rodar isso a cada 5min pro mês inteiro ficaria caro demais. Isso fica no
// job diário (scripts/produtos-mes.js).

const { blingGet } = require('./bling-http');
const { publicarDados } = require('./supabase-publicar');
const { LOJAS_ECOMMERCE, CANAL_POR_LOJA } = require('./lojas-ecommerce');

const SITUACAO_CANCELADO = 12;
const SITUACAO_EM_ABERTO = 6; // pedido ainda não confirmado/pago — não é venda
const QTD_ULTIMAS_VENDAS = 12;

// Data "de hoje" no fuso de Brasília — o runner do GitHub roda em UTC, e
// entre 21h e 0h o dia UTC já virou, o que jogaria venda da noite no dia errado.
function hojeBrasilia() {
  return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function somarDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function ultimoDiaDoMes(mes) {
  const d = new Date(mes + '-01T12:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return d.toISOString().slice(0, 10);
}

function nomeCanal(p) {
  return CANAL_POR_LOJA[p.loja?.id] || `Loja ${p.loja?.id}`;
}

async function buscarPedidos(blingToken, dataInicial, dataFinal) {
  const pedidos = [];
  let pagina = 1;

  while (true) {
    const resp = await blingGet('https://api.bling.com.br/Api/v3/pedidos/vendas', {
      headers: { Authorization: `Bearer ${blingToken}` },
      params: { pagina, limite: 100, dataInicial, dataFinal },
    });

    const dados = resp.data.data || [];
    if (dados.length === 0) break;

    for (const p of dados) {
      if (p.situacao?.id === SITUACAO_CANCELADO || p.situacao?.id === SITUACAO_EM_ABERTO) continue;
      if (!LOJAS_ECOMMERCE.has(String(p.loja?.id))) continue;
      pedidos.push(p);
    }

    if (dados.length < 100) break;
    pagina++;
  }

  return pedidos;
}

// Mês anterior inteiro — base da comparação "vs mesmo período do mês
// passado" e da linha tracejada no gráfico. Falha aqui não derruba o
// painel: só some a comparação.
async function buscarMesAnterior(blingToken, mesAtual) {
  const ultimoDia = somarDias(mesAtual + '-01', -1);
  const mes = ultimoDia.slice(0, 7);
  try {
    const pedidos = await buscarPedidos(blingToken, mes + '-01', ultimoDia);
    const porDia = {};
    const porCanal = {};
    for (const p of pedidos) {
      const dia = Number(String(p.data).slice(8, 10));
      if (!porDia[dia]) porDia[dia] = { total: 0, quantidade: 0 };
      porDia[dia].total += p.total || 0;
      porDia[dia].quantidade++;
      const canal = nomeCanal(p);
      porCanal[canal] = (porCanal[canal] || 0) + (p.total || 0);
    }
    const total = pedidos.reduce((s, p) => s + (p.total || 0), 0);
    return {
      mes,
      total: Math.round(total * 100) / 100,
      pedidos: pedidos.length,
      diasNoMes: Number(ultimoDia.slice(8, 10)),
      porDia,
      porCanal,
    };
  } catch (err) {
    console.log('Painel comercial: não deu pra buscar o mês anterior:', err.message);
    return null;
  }
}

function agregarPorCanalEDia(pedidos, hoje) {
  const porCanal = {};
  const porDia = {};

  for (const p of pedidos) {
    const canal = nomeCanal(p);
    const dia = p.data; // já vem "YYYY-MM-DD"
    const valor = p.total || 0;

    if (!porCanal[canal]) porCanal[canal] = { total: 0, quantidade: 0, hoje: 0 };
    porCanal[canal].total += valor;
    porCanal[canal].quantidade++;
    if (dia === hoje) porCanal[canal].hoje += valor;

    if (!porDia[dia]) porDia[dia] = { total: 0, quantidade: 0 };
    porDia[dia].total += valor;
    porDia[dia].quantidade++;
  }

  return { porCanal, porDia };
}

// Só os N pedidos mais recentes — pra mostrar o nome do produto no feed
// "últimas vendas" precisa do detalhe (a listagem não traz itens), mas
// isso é barato por ser um número fixo e pequeno, não o mês inteiro.
async function buscarUltimasVendas(blingToken, pedidos) {
  const recentes = [...pedidos]
    .sort((a, b) => (b.id || 0) - (a.id || 0))
    .slice(0, QTD_ULTIMAS_VENDAS);

  const resultado = [];
  for (const p of recentes) {
    let produto = null;
    try {
      const resp = await blingGet(`https://api.bling.com.br/Api/v3/pedidos/vendas/${p.id}`, {
        headers: { Authorization: `Bearer ${blingToken}` },
      });
      const itens = resp.data.data?.itens || [];
      const maisItens = itens.length > 1 ? ` (+${itens.length - 1} item(ns))` : '';
      produto = itens[0]?.descricao ? itens[0].descricao + maisItens : null;
    } catch {
      // sem detalhe, mostra só canal e valor
    }
    resultado.push({ pedidoId: p.id, canal: nomeCanal(p), produto, valor: p.total || 0, data: p.data });
  }

  return resultado;
}

async function publicarFaturamentoLive(blingToken, estoqueBling) {
  const hoje = hojeBrasilia();
  const mesAtual = hoje.slice(0, 7);
  const pedidos = await buscarPedidos(blingToken, mesAtual + '-01', hoje);
  const { porCanal, porDia } = agregarPorCanalEDia(pedidos, hoje);
  const ultimasVendas = await buscarUltimasVendas(blingToken, pedidos);
  const mesAnterior = await buscarMesAnterior(blingToken, mesAtual);

  const total = pedidos.reduce((s, p) => s + (p.total || 0), 0);
  const quantidade = pedidos.length;
  const estoqueDisponivel = Object.values(estoqueBling).reduce((s, i) => s + (i.saldo || 0), 0);

  const diaHoje = Number(hoje.slice(8, 10));
  const diasNoMes = Number(ultimoDiaDoMes(mesAtual).slice(8, 10));
  const ontem = somarDias(hoje, -1);

  // Mesmo período do mês passado (dia 1 até o dia de hoje) — compara laranja
  // com laranja; comparar o mês parcial com o mês passado inteiro sempre
  // pareceria queda.
  let mesmoPeriodo = null;
  if (mesAnterior) {
    mesmoPeriodo = { total: 0, pedidos: 0 };
    for (let d = 1; d <= diaHoje; d++) {
      const v = mesAnterior.porDia[d];
      if (v) { mesmoPeriodo.total += v.total; mesmoPeriodo.pedidos += v.quantidade; }
    }
    mesmoPeriodo.total = Math.round(mesmoPeriodo.total * 100) / 100;
  }

  // Projeção: ritmo dos dias já fechados (até ontem) vezes os dias do mês.
  // Hoje ainda está pela metade e puxaria a projeção pra baixo.
  const totalAteOntem = total - (porDia[hoje]?.total || 0);
  const diasFechados = diaHoje - 1;
  const projecao = diasFechados > 0 ? Math.round((totalAteOntem / diasFechados) * diasNoMes) : null;

  let vendasOntem = porDia[ontem] || null;
  if (!vendasOntem && mesAnterior && ontem.startsWith(mesAnterior.mes)) {
    vendasOntem = mesAnterior.porDia[Number(ontem.slice(8, 10))] || null;
  }

  const resultado = {
    atualizadoEm: new Date().toISOString(),
    mesAtual,
    hoje,
    diaHoje,
    diasNoMes,
    faturamentoTotal: Math.round(total * 100) / 100,
    pedidos: quantidade,
    ticketMedio: quantidade > 0 ? Math.round((total / quantidade) * 100) / 100 : 0,
    projecao,
    vendasHoje: porDia[hoje] || { total: 0, quantidade: 0 },
    vendasOntem: vendasOntem || { total: 0, quantidade: 0 },
    mesmoPeriodoMesAnterior: mesmoPeriodo,
    mesAnterior,
    estoqueDisponivel,
    porCanal,
    porDia,
    ultimasVendas,
  };

  await publicarDados('painel-comercial.json', resultado);
  console.log(`Painel comercial: R$ ${total.toFixed(2)} em ${quantidade} pedido(s) no mês.`);
}

module.exports = { publicarFaturamentoLive };
