// scripts/buybox-ml.js
//
// Verifica, pra cada anúncio seu que participa de catálogo no Mercado Livre,
// se você está ganhando a "vitrine" (buy box) ou se um concorrente assumiu —
// e por qual preço. Usa GET /items/{id}/price_to_win (v2), que é a mesma
// conta que o próprio ML usa internamente pra decidir quem ganha.
//
// Esse endpoint substituiu o GET /products/{id}/items que esse script usava
// antes: a ML bloqueou esse último em algum momento antes de 2026-12
// ("blocked_by":"PolicyAgent","code":"PA_UNAUTHORIZED_RESULT_FROM_POLICIES"),
// confirmado em 20/20 produtos de catálogo testados, com e sem token. Isso
// fazia o job nunca terminar (timeout de 30min, runs "cancelled" desde pelo
// menos 2026-11-28) e por isso o painel ficou com preço/situação travados
// numa foto antiga. Também não dá mais pra saber o NOME/loja de quem está
// ganhando — a ML bloqueou (403, com e sem token) o acesso ao item e ao
// vendedor concorrente também; price_to_win só devolve o preço do vencedor,
// não quem ele é.
//
// Roda 1x/dia (encadeado no workflow de lista de compras) — posição de buy
// box não muda de hora em hora o suficiente pra justificar checagem mais
// frequente, e evita gastar a cota de leitura da API à toa.

require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');
const { enviarNotificacao } = require('../lib/notificar');
const { publicarDados, buscarDadosPublicados } = require('../lib/supabase-publicar');

const ML_SELLER_ID = String(process.env.ML_SELLER_ID);

function aguardar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function buscarItensCatalogo(accessToken) {
  const itensCatalogo = [];
  const limit = 100;
  let scrollId;

  while (true) {
    // Paginação por offset foi bloqueada pela ML em 2026-11 (ResourceDeprecated);
    // search_type=scan com scroll_id é o substituto oficial.
    const params = { search_type: 'scan', limit, status: 'active' };
    if (scrollId) params.scroll_id = scrollId;
    const resp = await axios.get(`https://api.mercadolibre.com/users/${ML_SELLER_ID}/items/search`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      params,
      timeout: 15000,
    });
    const ids = resp.data.results || [];
    if (ids.length === 0) break;
    scrollId = resp.data.scroll_id;

    // A ML bloqueou ('ResourceDeprecated') o multiget /items?ids=... em
    // 2026-11 — busca item por item (/items/{id}) em vez de em lote.
    for (const id of ids) {
      let item;
      try {
        const resp = await axios.get(`https://api.mercadolibre.com/items/${id}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
          params: { attributes: 'id,title,price,permalink,catalog_listing,catalog_product_id' },
          timeout: 15000,
        });
        item = resp.data;
      } catch (err) {
        console.error(`Falha ao buscar item ${id}:`, JSON.stringify(err.response?.data));
        await aguardar(150);
        continue;
      }

      if (item.catalog_listing && item.catalog_product_id) {
        itensCatalogo.push({
          itemId: item.id,
          catalogProductId: item.catalog_product_id,
          titulo: item.title,
          preco: item.price,
          link: item.permalink,
        });
      }
      await aguardar(150);
    }
  }

  return itensCatalogo;
}

// Status que a própria ML devolve em price_to_win — vertido pro que o
// painel mostra. Qualquer status novo/desconhecido cai no fallback (mostra
// o texto cru da ML em vez de quebrar).
const STATUS_PT = {
  winning: 'Ganhando',
  sharing_first_place: 'Empatando em 1º',
  competing: 'Disputando',
};

async function verificarBuyBox(accessToken, itemCatalogo) {
  try {
    const resp = await axios.get(`https://api.mercadolibre.com/items/${itemCatalogo.itemId}/price_to_win`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: { version: 'v2' },
      timeout: 15000,
    });
    const dados = resp.data;
    const ganhando = dados.status === 'winning';
    const souOVencedor = dados.winner?.item_id === itemCatalogo.itemId;

    return {
      ...itemCatalogo,
      // current_price é a mesma conta que a ML usa pra decidir a disputa —
      // mais confiável que o "price" solto do /items (podem divergir).
      preco: dados.current_price ?? itemCatalogo.preco,
      ganhando,
      statusDetalhado: STATUS_PT[dados.status] || dados.status || null,
      precoVencedor: souOVencedor ? null : dados.winner?.price ?? null,
      totalConcorrentes: null, // ML não expõe mais essa contagem nem o nome de quem ganha
    };
  } catch (err) {
    console.log(`Aviso: falha ao checar buy box do item ${itemCatalogo.itemId}: ${err.response?.status || err.message}`);
    return { ...itemCatalogo, ganhando: null, statusDetalhado: null, precoVencedor: null, totalConcorrentes: null };
  }
}

function formatarAlertaPerdas(itensNovos) {
  const LIMITE_ITENS = 15;
  const separador = '----------------------------';
  let corpo = `*VOCE PERDEU O BUY BOX*\n${itensNovos.length} anuncio(s) de catalogo com concorrente na frente\n`;
  for (const item of itensNovos.slice(0, LIMITE_ITENS)) {
    corpo += `\n${separador}\n*${item.titulo}*\nSeu preco: R$ ${item.preco}\nPreco do vencedor: R$ ${item.precoVencedor}\n`;
  }
  if (itensNovos.length > LIMITE_ITENS) {
    corpo += `\n${separador}\n... e mais ${itensNovos.length - LIMITE_ITENS} anuncio(s). Veja todos no painel (Medidas > Buy Box).`;
  }
  return corpo;
}

async function main() {
  const token = await getMLAccessToken();
  const itensCatalogo = await buscarItensCatalogo(token);

  const resultados = [];
  for (const item of itensCatalogo) {
    resultados.push(await verificarBuyBox(token, item));
    await aguardar(150); // throttle leve pra não estourar limite da API
  }

  const perdendo = resultados.filter((r) => r.ganhando === false);

  // Só avisa quem É NOVO na lista de "perdendo" desde a última execução —
  // senão vira lembrete repetido todo dia do mesmo item (igual ao vigia).
  const estadoAnterior = (await buscarDadosPublicados('buybox-estado.json')) || { perdendoIds: [] };
  const idsPerdendoAgora = perdendo.map((r) => r.itemId);
  const idsNovos = idsPerdendoAgora.filter((id) => !estadoAnterior.perdendoIds.includes(id));
  await publicarDados('buybox-estado.json', { perdendoIds: idsPerdendoAgora });

  if (idsNovos.length > 0) {
    const itensNovos = perdendo.filter((r) => idsNovos.includes(r.itemId));
    await enviarNotificacao(formatarAlertaPerdas(itensNovos), `Buy box: ${idsNovos.length} anúncio(s) perdido(s)`);
    console.log(`Alerta enviado: ${idsNovos.length} anúncio(s) perderam o buy box.`);
  }

  const resultado = {
    atualizadoEm: new Date().toISOString(),
    totalCatalogo: resultados.length,
    totalPerdendo: perdendo.length,
    itens: resultados,
  };
  await publicarDados('buybox-ml.json', resultado);
  console.log(`Buy box publicado: ${resultados.length} anúncio(s) de catálogo, ${perdendo.length} perdendo a vitrine.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro ao verificar buy box:', err.response?.data || err.message);
    process.exit(1);
  });
}
