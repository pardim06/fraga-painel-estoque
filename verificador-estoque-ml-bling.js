// verificador-estoque-ml-bling.js
//
// Verifica divergência entre o estoque do Bling e o estoque publicado no
// Mercado Livre, e (opcionalmente) avisa via WhatsApp (Z-API) quando encontrar
// diferença. Roda via GitHub Actions, disparado por um gatilho externo
// (cron-job.org) a cada poucos minutos — veja .github/workflows/estoque.yml.
//
// IMPORTANTE: os nomes de campos do Bling (produto.codigo, saldoFisicoTotal)
// e do ML (seller_custom_field) podem variar conforme sua configuração de
// catálogo. Confirme contra o retorno real da sua conta antes de colocar em
// produção — a Bling e o ML atualizam a API de vez em quando.

require('dotenv').config(); // no-op em produção: GitHub Actions já injeta as env vars diretamente
const axios = require('axios');
const { getBlingAccessToken, getMLAccessToken } = require('./lib/tokens');
const { aguardar } = require('./lib/bling-http');
const { getEstoqueBling } = require('./lib/bling-estoque');
const { enviarNotificacao } = require('./lib/notificar');
const { rodarVerificacaoNuvemshop } = require('./scripts/verificador-estoque-nuvemshop-bling');
const { rodarVigiaFuro } = require('./scripts/vigia-furo-estoque');
const { rodarCaixaPreta } = require('./scripts/caixa-preta-estoque');
const { publicarDados, buscarDadosPublicados, incrementarHistoricoMensal } = require('./lib/supabase-publicar');
const { publicarFaturamentoLive } = require('./lib/faturamento-live');

const HISTORICO_MAX = 300; // mantém só as correções mais recentes, pra não crescer sem limite

const ML_SELLER_ID = process.env.ML_SELLER_ID;

const TOLERANCIA = 0; // diferença mínima pra considerar divergência (0 = qualquer diferença já dispara)

// Margem de segurança só pro ML (Nuvemshop/Bagy não têm o mesmo risco de
// corrida entre canais na mesma intensidade — ML é o canal de maior volume).
const MARGEM_ESTOQUE_BAIXO = 2; // só segura margem quando o saldo do Bling tá nesse nível ou abaixo (e positivo)
const MARGEM_UNIDADES = 1; // quantas unidades segura de "colchão" quando o produto tá quente
const MARGEM_DIAS_PARADO = 3; // sem vender há esse tanto de dias, solta a margem inteira

// Variações (tamanho, cor...) só corrigem pra BAIXO por enquanto (o sentido
// que evita furo). Subir variação fica com a integração nativa do Bling até
// a correção pra baixo estar comprovada em produção.
const CORRIGIR_VARIACAO_PRA_CIMA = false;

// SKU de um anúncio ou de uma variação: seller_custom_field (legado) ou o
// atributo SELLER_SKU (padrão atual do ML).
function skuDe(obj) {
  const v = obj?.seller_custom_field || obj?.attributes?.find((a) => a.id === 'SELLER_SKU')?.value_name;
  return v ? String(v).trim() : null;
}

// Quebra um anúncio do ML nas unidades de estoque que ele vende de verdade:
// - anúncio simples: 1 entrada com o SKU do anúncio;
// - anúncio com variações: 1 entrada POR VARIAÇÃO, com o SKU e o estoque
//   dela. O available_quantity do anúncio é a SOMA das variações, e o SKU do
//   "pai" (quando existe) não tem saldo próprio no Bling — comparar por ele
//   deixava esses anúncios fora da verificação (caíam em "sem SKU no Bling").
// Retorna { entradas: [{ sku, qtd, variationId|null }], variacoesSemSku }.
function skusDoItem(item) {
  const variacoes = item.variations || [];
  if (variacoes.length === 0) {
    const sku = skuDe(item);
    return { entradas: sku ? [{ sku, qtd: item.available_quantity, variationId: null }] : [], variacoesSemSku: 0 };
  }
  const entradas = [];
  let variacoesSemSku = 0;
  for (const v of variacoes) {
    const sku = skuDe(v);
    if (sku) entradas.push({ sku, qtd: v.available_quantity, variationId: v.id });
    else variacoesSemSku++;
  }
  return { entradas, variacoesSemSku };
}

// ===== 4. ESTOQUE PUBLICADO NO ML =====
// Retorna um mapa { sku: { qtd, nome, itens: [{ itemId, variationId, qtd }] } }
async function getEstoqueML(accessToken) {
  const estoques = {};
  const limit = 100;
  let totalIdsLidos = 0;
  let anunciosComVariacao = 0;
  let totalVariacoesSemSku = 0;
  let falhasLeitura = 0;
  let scrollId;
  let primeiraPagina = true;

  while (true) {
    // A ML passou a bloquear a paginação antiga por offset nesse endpoint
    // ("ResourceDeprecated" em 2026-11) — search_type=scan com scroll_id é
    // o jeito atual de varrer a lista inteira sem limite de offset.
    const params = { search_type: 'scan', limit, status: 'active' };
    if (scrollId) params.scroll_id = scrollId;

    const resp = await axios.get(`https://api.mercadolibre.com/users/${ML_SELLER_ID}/items/search`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      params,
    });

    if (primeiraPagina) {
      console.log(`Paginação ML: paging.total=${resp.data.paging?.total}`);
      primeiraPagina = false;
    }

    const ids = resp.data.results || [];
    totalIdsLidos += ids.length;
    if (ids.length === 0) {
      console.log(`Paginação ML: parou, total de IDs lidos=${totalIdsLidos}`);
      break;
    }
    scrollId = resp.data.scroll_id;

    // A ML também bloqueou ('ResourceDeprecated') o multiget /items?ids=...
    // em 2026-11, no meio de um rollout — confirmado batendo direto nela.
    // Busca item por item (/items/{id}), endpoint mais básico e estável,
    // com uma folga pequena entre chamadas.
    for (const id of ids) {
      let item;
      try {
        // include_attributes=all: sem isso o /items não devolve os
        // atributos das variações (onde mora o SELLER_SKU de cada uma).
        const resp = await axios.get(`https://api.mercadolibre.com/items/${id}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          params: { include_attributes: 'all' },
        });
        item = resp.data;
      } catch (err) {
        falhasLeitura++;
        console.error(`Falha ao buscar item ${id}:`, JSON.stringify(err.response?.data));
        continue;
      }

      const { entradas, variacoesSemSku } = skusDoItem(item);
      if ((item.variations || []).length > 0) anunciosComVariacao++;
      if (variacoesSemSku > 0) {
        totalVariacoesSemSku += variacoesSemSku;
        console.log(`Aviso: anúncio ${item.id} tem ${variacoesSemSku} variação(ões) sem SKU (não dá pra verificar): ${item.title}`);
      }

      for (const e of entradas) {
        // Um mesmo SKU pode ter mais de um anúncio ativo (ex: clássico + premium,
        // ou republicação sem pausar o anterior). Guarda todos os item_id — a
        // correção automática precisa atualizar TODOS eles, não só um. Pra
        // comparação usa o maior valor entre os anúncios (o mais otimista =
        // o de maior risco de furo).
        const ref = { itemId: item.id, variationId: e.variationId, qtd: e.qtd };
        if (estoques[e.sku]) {
          estoques[e.sku].qtd = Math.max(estoques[e.sku].qtd, e.qtd);
          estoques[e.sku].itens.push(ref);
        } else {
          estoques[e.sku] = { qtd: e.qtd, nome: item.title, itens: [ref] };
        }
      }

      await aguardar(120);
    }
  }

  console.log(`Anúncios ML: ${totalIdsLidos} lidos, ${anunciosComVariacao} com variação, ${totalVariacoesSemSku} variação(ões) sem SKU, ${falhasLeitura} falha(s) de leitura.`);
  return estoques;
}

// ===== 4b. MOVIMENTO (pra saber se um produto tá "quente" ou "parado") =====
// Compara o saldo do Bling de agora contra o da execução anterior: mudou =
// "mexeu" (vendeu ou repôs), agora de novo. Não mudou = mantém a data da
// última vez que mudou. Isso alimenta a margem de segurança (calcularAlvoML
// logo abaixo) — produto parado há muito tempo não precisa de colchão.
function calcularMovimento(estoqueBling, estadoAnterior) {
  const agora = new Date().toISOString();
  const novoEstado = {};

  for (const sku in estoqueBling) {
    const saldoAtual = estoqueBling[sku].saldo;
    const anterior = estadoAnterior[sku];
    const mudou = !anterior || anterior.saldo !== saldoAtual;
    novoEstado[sku] = {
      saldo: saldoAtual,
      ultimaMovimentacao: mudou ? agora : anterior.ultimaMovimentacao || agora,
    };
  }

  return novoEstado;
}

// ===== 4c. MARGEM DE SEGURANÇA (só ML) =====
// Quando o saldo do Bling pra um SKU está em 2 (nunca em 1 — ver abaixo) e o
// produto ainda está "quente" (vendeu recentemente), segura 1 unidade de
// colchão no ML em vez de anunciar o saldo cheio — amortece a corrida entre
// canais na brecha de até alguns minutos entre uma checagem e outra (o
// Bling só sabe que vendeu em outro canal na próxima execução; se o ML
// também vender nesse meio-tempo, dá furo). Produto "parado" (sem
// vender/repor há MARGEM_DIAS_PARADO dias) não tem colchão: solta tudo, não
// faz sentido perder venda de um item que não está disputado.
//
// BUG CORRIGIDO (produção, 2026-12-10): a margem também entrava com saldo=1,
// o que zerava o anúncio inteiro (segurar 1 de 1 = anunciar 0) — pra um item
// de unidade única isso não é "colchão de segurança", é tirar o produto de
// venda. Com saldo=1 a margem NUNCA entra: anuncia o 1 que existe.
// DESLIGADA em 14/12/2026 a pedido do dono: a integração nativa do Bling
// com o ML regrava o saldo cheio minutos depois (ex.: SKUs 3972/5329 foram
// pra 1 às 15h11 e estavam em 2 de novo às 15h15), então a margem não
// protegia e só fazia perder venda. Pra religar: MARGEM_ATIVA = true.
const MARGEM_ATIVA = false;

function calcularAlvoML(sku, saldoBling, estadoMovimento) {
  const base = Math.max(0, saldoBling);
  if (!MARGEM_ATIVA) return base;
  if (base <= 1 || base > MARGEM_ESTOQUE_BAIXO) return base;

  const mov = estadoMovimento[sku];
  const diasParado = mov?.ultimaMovimentacao
    ? (Date.now() - new Date(mov.ultimaMovimentacao).getTime()) / 86400000
    : 0;
  if (diasParado >= MARGEM_DIAS_PARADO) return base;

  return Math.max(0, base - MARGEM_UNIDADES);
}

// ===== 4d. VENDAS RECENTES NO ML =====
// Item que vendeu no ML nas últimas JANELA_VENDA_RECENTE_H horas pode estar
// com o Bling ainda "atrasado" (o pedido não foi importado e o saldo não
// baixou). Se a correção empurrasse o ML pra CIMA nesse momento, devolveria
// ao anúncio a unidade que acabou de ser vendida — e outro comprador podia
// levar a mesma peça (furo). Pra esses itens só se corrige pra BAIXO.
const JANELA_VENDA_RECENTE_H = 6;

async function getItensVendidosRecentesML(accessToken) {
  const de = new Date(Date.now() - JANELA_VENDA_RECENTE_H * 3600000).toISOString();
  const itens = new Set();
  let offset = 0;
  while (offset < 1000) {
    const resp = await axios.get('https://api.mercadolibre.com/orders/search', {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: { seller: ML_SELLER_ID, 'order.date_created.from': de, sort: 'date_desc', limit: 50, offset },
      timeout: 20000,
    });
    const pedidos = resp.data.results || [];
    for (const pedido of pedidos) {
      for (const oi of pedido.order_items || []) if (oi.item?.id) itens.add(oi.item.id);
    }
    if (pedidos.length < 50) break;
    offset += 50;
  }
  return itens;
}

// ===== 5. COMPARAÇÃO =====
function compararEstoques(estoqueBling, estoqueML, estadoMovimento) {
  const divergencias = [];
  const semSkuNoBling = [];

  for (const sku in estoqueML) {
    const bling = estoqueBling[sku];
    const ml = estoqueML[sku];

    if (bling === undefined) {
      semSkuNoBling.push(sku);
      continue;
    }

    // Sinal importa: positivo = alvo (Bling, com margem já aplicada) tem
    // mais que o ML (só perde exposição de venda); negativo = alvo tem
    // menos que o ML publicado (risco real de vender sem estoque).
    //
    // Usa o saldo do Bling já "zerado por baixo" (nunca abaixo de 0) e com a
    // margem de segurança aplicada — é o mesmo valor que de fato vai pro ML
    // quando corrige (corrigirEstoqueML usa d.qtdAlvoML). Sem o floor em 0,
    // um produto com saldo negativo no Bling (ex: -1, vendido sem ter de
    // verdade num depósito) NUNCA bate com o ML já corrigido pra 0 (a
    // diferença continua -1 pra sempre) e o script fica "corrigindo" o
    // mesmo produto pra 0 a cada execução, pra sempre, sem necessidade.
    const alvoML = calcularAlvoML(sku, bling.saldo, estadoMovimento);
    const diferenca = alvoML - ml.qtd;
    if (Math.abs(diferenca) > TOLERANCIA) {
      console.log(`Divergência SKU ${sku}: Bling=${bling.saldo} alvo=${alvoML} ML=${ml.qtd} (anúncios: ${ml.itens.map((it) => `${it.itemId}${it.variationId ? '/var ' + it.variationId : ''}=${it.qtd}`).join(', ')})`);
      divergencias.push({
        sku,
        nome: bling.nome || ml.nome,
        qtdBling: bling.saldo,
        qtdAlvoML: alvoML,
        qtdML: ml.qtd,
        diferenca,
        itens: ml.itens, // uso interno (corrigirEstoqueML) — removido antes de salvar o JSON
      });
    }
  }

  return { divergencias, semSkuNoBling };
}

// ===== 5b. CORREÇÃO AUTOMÁTICA NO ML =====
// Corrige nos dois sentidos pra bater com o alvo calculado (qtdAlvoML), que
// já é sempre seguro (nunca passa do saldo real do Bling — ver
// calcularAlvoML). Precisa corrigir pra CIMA também por causa da margem de
// segurança: quando ela é liberada (produto parou de vender, ou saldo subiu
// de 1 pra 2+), o anúncio no ML tem que voltar a mostrar a quantidade certa
// sozinho — sem isso, um produto que foi reduzido pela margem ficaria preso
// embaixo do que podia vender pra sempre, mesmo depois de corrigido o alvo.
async function corrigirEstoqueML(accessToken, divergencias, vendidosRecentes) {
  for (const d of divergencias) {
    if (d.diferenca === 0) continue; // já bate com o alvo, nada a fazer

    // Pra cima só se nenhum anúncio do SKU vendeu nas últimas horas (ver
    // getItensVendidosRecentesML). Se não deu pra consultar os pedidos
    // (vendidosRecentes = null), não arrisca: não sobe nada nesse ciclo.
    if (d.diferenca > 0) {
      const vendeuAgora = !vendidosRecentes || d.itens.some((it) => vendidosRecentes.has(it.itemId));
      if (vendeuAgora) {
        d.corrigido = false;
        d.corrigidoDetalhe = 'Aumento adiado: venda recente no ML (aguardando o Bling baixar o pedido)';
        console.log(`SKU ${d.sku}: aumento ${d.qtdML}→${d.qtdAlvoML} adiado (venda recente no ML)`);
        continue;
      }
    }

    // Variação só desce (CORRIGIR_VARIACAO_PRA_CIMA). Se a divergência é pra
    // cima, as entradas de variação ficam de fora (anúncio simples do mesmo
    // SKU, se houver, segue normal).
    const alvos = d.diferenca > 0 && !CORRIGIR_VARIACAO_PRA_CIMA
      ? d.itens.filter((it) => !it.variationId)
      : d.itens;
    if (alvos.length === 0) {
      d.corrigido = false;
      d.corrigidoDetalhe = 'Aumento em variação não é automático (só redução) — a integração do Bling sobe sozinha';
      console.log(`SKU ${d.sku}: aumento ${d.qtdML}→${d.qtdAlvoML} em variação, não corrigido (só redução é automática)`);
      continue;
    }

    const resultadosPorItem = [];
    for (const item of alvos) {
      try {
        // Variação: endpoint da variação individual. NÃO usar PUT /items
        // com a lista "variations" — o ML apaga as variações que não vierem
        // na lista.
        if (item.variationId) {
          await axios.put(
            `https://api.mercadolibre.com/items/${item.itemId}/variations/${item.variationId}`,
            { available_quantity: d.qtdAlvoML },
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
        } else {
          await axios.put(
            `https://api.mercadolibre.com/items/${item.itemId}`,
            { available_quantity: d.qtdAlvoML },
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
        }
        resultadosPorItem.push({ itemId: item.itemId, ok: true });
      } catch (err) {
        resultadosPorItem.push({
          itemId: item.itemId,
          ok: false,
          erro: err.response?.data?.message || err.message,
        });
        // Log completo (inclui "cause", que costuma apontar a política exata
        // que bloqueou) — o resumo acima não é suficiente pra diagnosticar.
        console.error(`Detalhe do erro ao corrigir item ${item.itemId}:`, JSON.stringify(err.response?.data));
      }
      await aguardar(250); // folga entre chamadas de escrita no ML
    }

    const falhas = resultadosPorItem.filter((r) => !r.ok);
    d.corrigido = falhas.length === 0;
    d.corrigidoDetalhe = d.corrigido
      ? `${resultadosPorItem.length} anúncio(s) atualizado(s) para ${d.qtdAlvoML}`
      : `Falha em ${falhas.length}/${resultadosPorItem.length} anúncio(s): ${falhas[0].erro}`;

    console.log(
      `SKU ${d.sku}: ${d.corrigido ? 'corrigido' : 'FALHA ao corrigir'} — ${d.corrigidoDetalhe}`
    );
  }
}

// ===== 6. ALERTA DE RISCO (WhatsApp via CallMeBot/Z-API, ou e-mail via Gmail) =====
// Só avisa dos casos que a correção automática NÃO conseguiu resolver sozinha
// (ex: anúncio pausado, erro da API do ML) — o que corrigiu não precisa
// acordar ninguém, já está resolvido.
async function enviarAlertaRisco(divergencias) {
  const risco = divergencias.filter((d) => d.diferenca < 0 && !d.corrigido);
  if (risco.length === 0) return;

  const LIMITE_ITENS = 15;
  const separador = '----------------------------';

  let corpo = `*RISCO DE FURO - CORRECAO AUTOMATICA FALHOU*\n${risco.length} produto(s) precisam de atencao manual\n`;

  for (const d of risco.slice(0, LIMITE_ITENS)) {
    corpo +=
      `\n${separador}\n` +
      `*SKU ${d.sku}*\n` +
      `${d.nome || 'sem nome'}\n` +
      `Bling: ${d.qtdBling}  |  ML: ${d.qtdML}\n` +
      `Faltam *${Math.abs(d.diferenca)}* unidade(s)\n` +
      `Motivo: ${d.corrigidoDetalhe || 'nao corrigido'}\n`;
  }

  if (risco.length > LIMITE_ITENS) {
    corpo += `\n${separador}\n... e mais ${risco.length - LIMITE_ITENS} produto(s) em risco. Veja todos no painel.\n`;
  }

  const enviado = await enviarNotificacao(corpo, `Risco de furo de estoque - ${risco.length} SKU(s)`);
  if (enviado) {
    console.log(`Alerta enviado (${risco.length} SKU(s) em risco).`);
  } else {
    console.log(`${risco.length} SKU(s) em risco de furo, mas nenhum canal de alerta configurado.`);
  }
}

// ===== 7. PUBLICAR RESULTADO PRO PAINEL (Supabase, não repo público) =====
async function salvarResultadoLocal({ totalSkusML, divergencias, semSkuNoBling }) {
  // "sem SKU no Bling" é majoritariamente produto pai (sem estoque próprio,
  // não é um SKU de fato comparável) — não conta como "verificado" no total,
  // senão infla o denominador e derruba o % em dia artificialmente.
  const totalComparavel = totalSkusML - semSkuNoBling.length;
  const corretos = totalComparavel - divergencias.length;

  const resultado = {
    atualizadoEm: new Date().toISOString(),
    totalSkus: totalComparavel,
    corretos,
    totalDivergentes: divergencias.length,
    // [{ sku, qtdBling, qtdML, diferenca, corrigido?, corrigidoDetalhe? }] —
    // "itens" (item_id do ML) é só uso interno, não vai pro painel.
    divergencias: divergencias.map(({ itens, ...resto }) => resto),
    semSkuNoBling, // skus do ML não encontrados no Bling
  };

  await publicarDados('resultado-verificacao.json', resultado);
}

// ===== 7b. HISTÓRICO DE CORREÇÕES (persiste entre execuções) =====
// Depois que um item é corrigido, ele bate com o Bling e some da lista de
// divergências no próximo ciclo — sem isso, não sobraria registro de que a
// correção aconteceu. Guarda um log à parte, mais recente primeiro, e some
// sozinho do histórico depois de alguns dias (não precisa acumular pra
// sempre — o que importa é o que aconteceu recentemente).
const HISTORICO_DIAS = 3;

async function registrarHistoricoCorrecoes(divergencias) {
  const corrigidosAgora = divergencias.filter((d) => d.corrigido);

  let historico = (await buscarDadosPublicados('historico-correcoes.json')) || [];

  const agora = new Date();
  const limiteData = agora.getTime() - HISTORICO_DIAS * 24 * 60 * 60 * 1000;

  const novasEntradas = corrigidosAgora.map((d) => ({
    sku: d.sku,
    nome: d.nome,
    qtdAnteriorML: d.qtdML,
    qtdNova: d.qtdAlvoML,
    dataHora: agora.toISOString(),
  }));

  historico = [...novasEntradas, ...historico]
    .filter((h) => new Date(h.dataHora).getTime() >= limiteData)
    .slice(0, HISTORICO_MAX);

  await publicarDados('historico-correcoes.json', historico);
  if (novasEntradas.length > 0) {
    console.log(`Histórico atualizado: +${novasEntradas.length} correção(ões) registrada(s).`);
  }
}

// ===== EXECUÇÃO =====
async function main() {
  const blingToken = await getBlingAccessToken();
  const estoqueBling = await getEstoqueBling(blingToken);

  const mlToken = await getMLAccessToken();
  const estoqueML = await getEstoqueML(mlToken);

  // Estado de movimento (pra margem de segurança) — mesmo risco de giro de
  // refresh_token não existe aqui, é só leitura/escrita no Supabase.
  const estadoMovimentoAnterior = (await buscarDadosPublicados('ml-movimento-estoque.json')) || {};
  const estadoMovimento = calcularMovimento(estoqueBling, estadoMovimentoAnterior);
  await publicarDados('ml-movimento-estoque.json', estadoMovimento);

  const { divergencias, semSkuNoBling } = compararEstoques(estoqueBling, estoqueML, estadoMovimento);
  const totalSkusML = Object.keys(estoqueML).length;

  console.log(`Verificação concluída: ${divergencias.length} divergências encontradas.`);
  if (semSkuNoBling.length > 0) {
    console.log(`Aviso: ${semSkuNoBling.length} SKUs do ML não foram encontrados no Bling (verifique cadastro).`);
  }

  let vendidosRecentes = null;
  try {
    vendidosRecentes = await getItensVendidosRecentesML(mlToken);
    console.log(`Itens vendidos no ML nas últimas ${JANELA_VENDA_RECENTE_H}h: ${vendidosRecentes.size}`);
  } catch (err) {
    console.error('Falha ao ler pedidos recentes do ML (aumentos ficam adiados):', err.response?.status || err.message);
  }

  await corrigirEstoqueML(mlToken, divergencias, vendidosRecentes);
  await registrarHistoricoCorrecoes(divergencias);
  await incrementarHistoricoMensal(divergencias.filter((d) => d.corrigido).length);
  await enviarAlertaRisco(divergencias);
  await salvarResultadoLocal({ totalSkusML, divergencias, semSkuNoBling });

  // Reaproveita o mesmo blingToken/estoqueBling já buscados acima — o Bling
  // gira o refresh_token a cada uso, então buscar de novo aqui invalidaria
  // o token que acabou de ser usado. Erro na Nuvemshop não deve derrubar o
  // resultado do ML, que já foi salvo com sucesso.
  try {
    await rodarVerificacaoNuvemshop(estoqueBling);
  } catch (err) {
    console.error('Erro na verificação de estoque Nuvemshop x Bling:', err.response?.data || err.message);
  }

  // Mesma lógica de reaproveitar blingToken/estoqueBling acima — e erro
  // aqui também não deve derrubar o resultado do estoque, que é o core.
  try {
    await publicarFaturamentoLive(blingToken, estoqueBling);
  } catch (err) {
    console.error('Erro ao publicar faturamento ao vivo:', err.response?.data || err.message);
  }

  // Mesma lógica de reaproveitar o estoqueBling acima. Essa é a camada que
  // avisa o dono quando o saldo do Bling fica negativo (venda confirmada
  // sem produto de verdade) — não corrige nada sozinha, só alerta.
  try {
    await rodarVigiaFuro(estoqueBling, new Set(Object.keys(estoqueML)));
  } catch (err) {
    console.error('Erro no vigia de furo de estoque:', err.response?.data || err.message);
  }

  // Caixa-preta: toda mudança de saldo no Bling precisa de um motivo
  // (pedido, cancelamento, nota de entrada). Sem motivo → alerta. Só lê.
  try {
    await rodarCaixaPreta(blingToken, estoqueBling, new Set(Object.keys(estoqueML)));
  } catch (err) {
    console.error('Erro na caixa-preta do estoque:', err.response?.data || err.message);
  }
}

module.exports = { skusDoItem, compararEstoques, corrigirEstoqueML };

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro na verificação de estoque:', err.response?.data || err.message);
    process.exit(1);
  });
}
