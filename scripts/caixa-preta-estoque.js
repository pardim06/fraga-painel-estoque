// scripts/caixa-preta-estoque.js
//
// CAIXA-PRETA DO ESTOQUE — nenhuma movimentação sem explicação.
//
// A cada execução (junto com o verificador, a cada ~5 min) compara o saldo
// do Bling no depósito "1 - SITE/ML" com a foto anterior. Todo SKU cujo
// saldo mudou precisa de um MOTIVO:
//
//   saída  (-) → pedido de venda (qualquer canal) que contém o SKU
//   entrada(+) → pedido de venda cancelado (nosso cancelamento automático ou
//                manual) ou nota fiscal de entrada (compra/devolução)
//
// Kits são abertos nos componentes (vender 1 kit mexe no saldo de cada
// peça). Cada motivo só explica a quantidade dele UMA vez (fica marcado
// como "usado"), pra um mesmo pedido não justificar duas mudanças.
//
// O que sobra sem motivo vira "movimentação inexplicada". Antes de alertar,
// espera 1 ciclo (o Bling às vezes registra o pedido/nota um pouco depois do
// saldo mudar). Continuou sem motivo → avisa no Telegram. ENTRADA
// inexplicada é o alerta mais importante: é estoque que pode não existir de
// verdade — vira furo assim que alguém comprar aquela peça.
//
// Só LÊ o Bling. Nunca corrige nada.
//
// Roda dentro do processo do verificador-estoque-ml-bling.js, reaproveitando
// o accessToken/estoqueBling (o Bling gira o refresh_token a cada uso).

const { blingGet } = require('../lib/bling-http');
const { enviarNotificacao } = require('../lib/notificar');
const { publicarDados, buscarDadosPublicados } = require('../lib/supabase-publicar');
const { CANAL_POR_LOJA } = require('../lib/lojas-ecommerce');

const API = 'https://api.bling.com.br/Api/v3';
const SITUACAO_CANCELADO = 12;
const FOLGA_JANELA_MIN = 30; // olha pedidos alterados um pouco antes da foto anterior
const DIAS_NOTAS = 3; // nota de entrada pode ser emitida antes de ser lançada
const DIAS_GUARDAR_USADOS = 10;
const MAX_MOVIMENTOS = 600;

const CHAVE_FOTO = 'caixa-preta-foto.json';
const CHAVE_CACHE = 'caixa-preta-cache.json';
const CHAVE_PUBLICA = 'caixa-preta.json';

// Formato que o Bling aceita nos filtros de data/hora (horário de Brasília).
function dataHoraBling(d) {
  const br = new Date(d.getTime() - 3 * 3600000);
  return br.toISOString().slice(0, 19).replace('T', ' ');
}

function cabecalho(token) {
  return { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 };
}

// ---------- leitura do Bling (com cache pra não repetir chamadas) ----------

async function produto(token, id, cache) {
  if (!id) return null;
  if (cache.produtos[id]) return cache.produtos[id];
  const { data } = await blingGet(`${API}/produtos/${id}`, cabecalho(token));
  const p = data.data || {};
  cache.produtos[id] = {
    codigo: p.codigo,
    formato: p.formato,
    componentes: (p.estrutura?.componentes || []).map((c) => ({ id: c.produto?.id, qtd: Number(c.quantidade) || 1 })),
  };
  return cache.produtos[id];
}

// Lista de itens que mexem no estoque: o próprio SKU e, se for kit, cada
// componente multiplicado pela quantidade.
async function abrirItens(token, itensBrutos, cache) {
  const itens = [];
  for (const it of itensBrutos) {
    const qtd = Number(it.quantidade) || 0;
    if (!qtd) continue;
    const sku = it.codigo || it.produto?.codigo;
    if (sku) itens.push({ sku, qtd });
    try {
      const p = await produto(token, it.produto?.id, cache);
      if (p?.formato === 'E') {
        for (const comp of p.componentes) {
          const pc = await produto(token, comp.id, cache);
          if (pc?.codigo) itens.push({ sku: pc.codigo, qtd: qtd * comp.qtd });
        }
      }
    } catch {
      // produto excluído/inacessível — fica só com o SKU do item
    }
  }
  return itens;
}

async function pedidosAlterados(token, desde, cache) {
  const pedidos = [];
  for (let pagina = 1; pagina <= 20; pagina++) {
    const { data } = await blingGet(`${API}/pedidos/vendas`, {
      ...cabecalho(token),
      params: { pagina, limite: 100, dataAlteracaoInicial: dataHoraBling(desde), dataAlteracaoFinal: dataHoraBling(new Date(Date.now() + 3600000)) },
    });
    const lista = data.data || [];
    for (const p of lista) {
      const situacao = p.situacao?.id;
      const emCache = cache.pedidos[p.id];
      if (!emCache) {
        const det = await blingGet(`${API}/pedidos/vendas/${p.id}`, cabecalho(token));
        const d = det.data.data || {};
        cache.pedidos[p.id] = {
          numero: d.numero,
          numeroLoja: d.numeroLoja,
          loja: d.loja?.id,
          vendedorId: d.vendedor?.id || 0,
          itens: await abrirItens(token, d.itens || [], cache),
          visto: new Date().toISOString(),
        };
      }
      pedidos.push({ id: p.id, situacao, ...cache.pedidos[p.id] });
    }
    if (lista.length < 100) break;
  }
  return pedidos;
}

async function notasEntrada(token, cache) {
  const notas = [];
  const desde = new Date(Date.now() - DIAS_NOTAS * 86400000);
  for (let pagina = 1; pagina <= 5; pagina++) {
    const { data } = await blingGet(`${API}/nfe`, {
      ...cabecalho(token),
      params: { pagina, limite: 100, tipo: 0, dataEmissaoInicial: dataHoraBling(desde) },
    });
    const lista = data.data || [];
    for (const n of lista) {
      if (!cache.notas[n.id]) {
        const det = await blingGet(`${API}/nfe/${n.id}`, cabecalho(token));
        const d = det.data.data || {};
        cache.notas[n.id] = {
          numero: d.numero,
          fornecedor: d.contato?.nome,
          itens: await abrirItens(token, d.itens || [], cache),
          visto: new Date().toISOString(),
        };
      }
      notas.push({ id: n.id, ...cache.notas[n.id] });
    }
    if (lista.length < 100) break;
  }
  return notas;
}

// Nome do vendedor (quem lançou a venda no Bling — na loja física é o
// funcionário). Pedido de canal online normalmente vem sem vendedor.
async function nomesVendedores(token, pedidos, cache) {
  cache.vendedores ||= {};
  for (const p of pedidos) {
    const id = p.vendedorId;
    if (!id || cache.vendedores[id]) continue;
    try {
      const { data } = await blingGet(`${API}/vendedores/${id}`, cabecalho(token));
      cache.vendedores[id] = data.data?.contato?.nome || `vendedor #${id}`;
    } catch {
      cache.vendedores[id] = `vendedor #${id}`;
    }
  }
}

function quemFez(p, cache) {
  const canal = CANAL_POR_LOJA[p.loja] || (!p.loja ? 'venda manual no Bling' : `loja ${p.loja}`);
  const vendedor = p.vendedorId ? cache.vendedores?.[p.vendedorId] : null;
  return vendedor ? `${canal} — vendedor: ${vendedor}` : canal;
}

// ---------- casamento: mudança de saldo × motivo ----------

// Consome quantidade dos motivos disponíveis pra um SKU. Retorna o que
// explicou e quanto sobrou sem explicação.
function explicar(sku, quantidade, motivos, usados) {
  const explicacoes = [];
  let resta = quantidade;
  for (const m of motivos) {
    if (resta <= 0) break;
    for (const it of m.itens) {
      if (it.sku !== sku || resta <= 0) continue;
      const chave = `${m.tipo}:${m.id}:${sku}`;
      const jaUsado = usados[chave]?.qtd || 0;
      const disponivel = it.qtd - jaUsado;
      if (disponivel <= 0) continue;
      const usa = Math.min(disponivel, resta);
      usados[chave] = { qtd: jaUsado + usa, em: new Date().toISOString() };
      resta -= usa;
      explicacoes.push({ tipo: m.tipo, ref: m.ref, qtd: usa, origem: m.origem, quem: m.quem });
    }
  }
  return { explicacoes, resta };
}

function montarMotivos(pedidos, notas, canceladosPeloSistema, cache = {}) {
  const saidas = [];
  const entradas = [];
  for (const p of pedidos) {
    const ref = `Pedido ${p.numero}${p.numeroLoja ? ` (loja ${p.numeroLoja})` : ''}`;
    const quem = quemFez(p, cache);
    if (p.situacao === SITUACAO_CANCELADO) {
      const nosso = canceladosPeloSistema.has(String(p.id));
      entradas.push({ tipo: 'cancelamento', id: p.id, ref, itens: p.itens, origem: nosso ? 'cancelamento automático (nosso sistema)' : 'cancelamento manual/canal', quem: nosso ? 'nosso sistema' : quem });
    }
    // Todo pedido (mesmo cancelado depois) baixou o saldo quando entrou.
    saidas.push({ tipo: 'venda', id: p.id, ref, itens: p.itens, origem: 'venda', quem });
  }
  for (const n of notas) {
    entradas.push({ tipo: 'nota-entrada', id: n.id, ref: `NF ${n.numero}${n.fornecedor ? ` — ${n.fornecedor}` : ''}`, itens: n.itens, origem: 'nota de entrada', quem: n.fornecedor ? `fornecedor: ${n.fornecedor}` : null });
  }
  return { saidas, entradas };
}

function limparAntigos(obj, campo, dias) {
  const limite = Date.now() - dias * 86400000;
  for (const k of Object.keys(obj)) {
    if (new Date(obj[k][campo] || 0).getTime() < limite) delete obj[k];
  }
}

function formatarAlerta(confirmados) {
  const entradas = confirmados.filter((m) => m.delta > 0);
  const saidas = confirmados.filter((m) => m.delta < 0);
  let msg = '*CAIXA-PRETA: movimentacao sem explicacao*\n';
  if (entradas.length) {
    msg += `\n*ENTRADAS sem motivo (risco de furo)*: ${entradas.length}\n`;
    for (const m of entradas.slice(0, 12)) {
      msg += `\n• SKU ${m.sku} — ${m.nome || ''}\n  ${m.antes} → ${m.depois} (+${m.inexplicado} sem pedido cancelado nem nota)\n`;
    }
    msg += '\nConfira se a peça existe mesmo no depósito SITE/ML. Se não existir, zere no Bling.\n';
  }
  if (saidas.length) {
    msg += `\n*Saídas sem pedido*: ${saidas.length}\n`;
    for (const m of saidas.slice(0, 8)) {
      msg += `\n• SKU ${m.sku} — ${m.nome || ''}\n  ${m.antes} → ${m.depois} (-${m.inexplicado} sem pedido)\n`;
    }
  }
  return msg;
}

// ---------- principal ----------

// skusAnunciados: SKUs com anúncio ativo nos canais. Só eles geram alerta
// no Telegram (bike, por exemplo, não é anunciada online — mexer no saldo
// dela não causa furo). O painel continua registrando tudo.
async function rodarCaixaPreta(token, estoqueBling, skusAnunciados = null) {
  const anunciado = (sku) => !skusAnunciados || skusAnunciados.has(sku);
  const agora = new Date();
  const saldosAgora = {};
  for (const sku in estoqueBling) saldosAgora[sku] = estoqueBling[sku].saldo;

  const foto = await buscarDadosPublicados(CHAVE_FOTO);
  if (!foto?.saldos) {
    await publicarDados(CHAVE_FOTO, { em: agora.toISOString(), saldos: saldosAgora, pendentes: [] });
    console.log('Caixa-preta: primeira foto do estoque salva (comparação começa no próximo ciclo).');
    return;
  }

  // Mudanças deste ciclo + pendentes do ciclo anterior (2ª chance de achar motivo).
  const mudancas = [];
  for (const sku in saldosAgora) {
    const antes = foto.saldos[sku];
    if (antes === undefined || antes === saldosAgora[sku]) continue;
    mudancas.push({ sku, nome: estoqueBling[sku].nome, antes, depois: saldosAgora[sku], delta: saldosAgora[sku] - antes, em: agora.toISOString() });
  }
  const pendentesAnteriores = foto.pendentes || [];

  if (mudancas.length === 0 && pendentesAnteriores.length === 0) {
    await publicarDados(CHAVE_FOTO, { em: agora.toISOString(), saldos: saldosAgora, pendentes: [] });
    console.log('Caixa-preta: nenhuma mudança de saldo.');
    return;
  }

  const cache = (await buscarDadosPublicados(CHAVE_CACHE)) || {};
  cache.pedidos ||= {};
  cache.notas ||= {};
  cache.produtos ||= {};
  cache.usados ||= {};

  const desde = new Date(new Date(foto.em).getTime() - FOLGA_JANELA_MIN * 60000 - (pendentesAnteriores.length ? 10 * 60000 : 0));
  const pedidos = await pedidosAlterados(token, desde, cache);
  const temEntrada = mudancas.some((m) => m.delta > 0) || pendentesAnteriores.some((m) => m.delta > 0);
  // Ler NF exige o escopo de Notas Fiscais no app do Bling. Sem ele, segue
  // sem notas (entrada de compra vai aparecer como sem explicação) em vez
  // de derrubar a caixa-preta inteira.
  let notas = [];
  if (temEntrada) {
    try {
      notas = await notasEntrada(token, cache);
    } catch (err) {
      const tipo = err.response?.data?.error?.type || err.response?.status || err.message;
      console.log(`Caixa-preta: não deu pra ler notas de entrada (${tipo}) — seguindo sem elas.`);
    }
  }

  const historicoCancel = (await buscarDadosPublicados('cancelamento-historico.json')) || [];
  const canceladosPeloSistema = new Set(historicoCancel.filter((h) => h.resultado === 'cancelado').map((h) => String(h.pedidoId)));
  await nomesVendedores(token, pedidos, cache);
  const motivos = montarMotivos(pedidos, notas, canceladosPeloSistema, cache);

  const publico = (await buscarDadosPublicados(CHAVE_PUBLICA)) || {};
  let movimentos = publico.movimentos || [];

  const novosPendentes = [];
  const confirmados = [];

  // Pendentes: só tenta explicar o que faltou.
  for (const p of pendentesAnteriores) {
    const lista = p.delta > 0 ? motivos.entradas : motivos.saidas;
    const { explicacoes, resta } = explicar(p.sku, p.inexplicado, lista, cache.usados);
    const mov = movimentos.find((m) => m.id === p.id);
    if (mov) {
      mov.explicacoes.push(...explicacoes);
      mov.inexplicado = resta;
      mov.status = resta > 0 ? 'inexplicado' : 'explicado';
    }
    if (resta > 0 && anunciado(p.sku)) confirmados.push({ ...p, inexplicado: resta });
  }

  for (const m of mudancas) {
    const lista = m.delta > 0 ? motivos.entradas : motivos.saidas;
    const { explicacoes, resta } = explicar(m.sku, Math.abs(m.delta), lista, cache.usados);
    const id = `${m.em}:${m.sku}`;
    const mov = { id, ...m, anunciado: anunciado(m.sku), explicacoes, inexplicado: resta, status: resta > 0 ? 'aguardando' : 'explicado' };
    movimentos.unshift(mov);
    if (resta > 0) novosPendentes.push({ id, sku: m.sku, nome: m.nome, antes: m.antes, depois: m.depois, delta: m.delta, inexplicado: resta });
  }

  movimentos = movimentos.slice(0, MAX_MOVIMENTOS);

  if (confirmados.length) {
    await enviarNotificacao(formatarAlerta(confirmados), 'Caixa-preta: movimentação de estoque sem explicação');
  }

  limparAntigos(cache.usados, 'em', DIAS_GUARDAR_USADOS);
  limparAntigos(cache.pedidos, 'visto', DIAS_GUARDAR_USADOS);
  limparAntigos(cache.notas, 'visto', DIAS_GUARDAR_USADOS);

  const seteDias = Date.now() - 7 * 86400000;
  const recentes = movimentos.filter((m) => new Date(m.em).getTime() >= seteDias);
  const resumo = {
    movimentos7d: recentes.length,
    explicados7d: recentes.filter((m) => m.status === 'explicado').length,
    entradasInexplicadas7d: recentes.filter((m) => m.status === 'inexplicado' && m.delta > 0).length,
    saidasInexplicadas7d: recentes.filter((m) => m.status === 'inexplicado' && m.delta < 0).length,
    porOrigem: {},
  };
  for (const m of recentes) {
    for (const e of m.explicacoes) resumo.porOrigem[e.origem] = (resumo.porOrigem[e.origem] || 0) + e.qtd;
  }

  await publicarDados(CHAVE_CACHE, cache);
  await publicarDados(CHAVE_PUBLICA, { atualizadoEm: agora.toISOString(), resumo, movimentos });
  await publicarDados(CHAVE_FOTO, { em: agora.toISOString(), saldos: saldosAgora, pendentes: novosPendentes });

  console.log(
    `Caixa-preta: ${mudancas.length} mudança(s), ${mudancas.length - novosPendentes.length} explicada(s) na hora, ` +
      `${novosPendentes.length} aguardando, ${confirmados.length} confirmada(s) sem explicação.`
  );
}

module.exports = { rodarCaixaPreta, explicar, montarMotivos };
