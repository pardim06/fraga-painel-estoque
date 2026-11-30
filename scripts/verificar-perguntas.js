// scripts/verificar-perguntas.js
//
// Busca as perguntas em aberto (não respondidas) dos anúncios no Mercado
// Livre e salva pro painel (perguntas-ml.html). Roda com mais frequência que
// o verificador de estoque (ver .github/workflows/verificar-perguntas.yml),
// já que o prazo de resposta é medido em minutos/horas, não em dias.

require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');
const { aguardar } = require('../lib/bling-http');
const { publicarDados } = require('../lib/supabase-publicar');

// Acima desse tempo sem resposta, a pergunta é destacada como atrasada no painel.
const LIMITE_MINUTOS = 60;
// Pergunta muito antiga sem resposta provavelmente já perdeu a janela de
// venda — não faz sentido poluir o painel com isso, então ignora.
const MAX_DIAS = 7;

async function getPerguntasAbertas(accessToken) {
  const perguntas = [];
  const limiteData = Date.now() - MAX_DIAS * 24 * 60 * 60 * 1000;
  let offset = 0;
  const limit = 50;

  // Mais novas primeiro: assim que aparecer uma pergunta fora da janela de
  // 30 dias, todas as próximas também vão estar (mesma ordenação) e dá pra
  // parar de paginar.
  while (true) {
    const resp = await axios.get('https://api.mercadolibre.com/my/received_questions/search', {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: {
        status: 'UNANSWERED',
        sort_fields: 'date_created',
        sort_types: 'DESC',
        limit,
        offset,
      },
    });

    const dados = resp.data.questions || [];
    if (dados.length === 0) break;

    let atingiuLimite = false;
    for (const p of dados) {
      if (new Date(p.date_created).getTime() < limiteData) {
        atingiuLimite = true;
        break;
      }
      perguntas.push(p);
    }

    if (atingiuLimite || dados.length < limit) break;
    offset += limit;
  }

  return perguntas;
}

// Busca o título e o link público de cada anúncio, pra mostrar junto da pergunta.
// A ML bloqueou ('ResourceDeprecated') o multiget /items?ids=... em 2026-11 —
// busca item por item (/items/{id}) em vez de em lote.
async function getInfoAnuncios(accessToken, itemIds) {
  const info = {};
  const idsUnicos = [...new Set(itemIds)];

  for (const id of idsUnicos) {
    try {
      const resp = await axios.get(`https://api.mercadolibre.com/items/${id}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { attributes: 'id,title,permalink' },
      });
      info[resp.data.id] = { titulo: resp.data.title, link: resp.data.permalink };
    } catch (err) {
      console.error(`Falha ao buscar item ${id}:`, JSON.stringify(err.response?.data));
    }
    await aguardar(120);
  }

  return info;
}

async function salvarResultado(perguntas, infoAnuncios) {
  const agora = Date.now();

  const lista = perguntas
    .map((p) => {
      const minutosAberta = Math.round((agora - new Date(p.date_created).getTime()) / 60000);
      const anuncio = infoAnuncios[p.item_id] || {};
      return {
        id: p.id,
        texto: p.text,
        itemId: p.item_id,
        produto: anuncio.titulo || p.item_id,
        link: anuncio.link || null,
        dataCriacao: p.date_created,
        minutosAberta,
        atrasada: minutosAberta > LIMITE_MINUTOS,
      };
    })
    .sort((a, b) => b.minutosAberta - a.minutosAberta);

  const resultado = {
    atualizadoEm: new Date().toISOString(),
    limiteMinutos: LIMITE_MINUTOS,
    total: lista.length,
    atrasadas: lista.filter((p) => p.atrasada).length,
    perguntas: lista,
  };

  await publicarDados('perguntas-ml.json', resultado);
  console.log(`Publicado no Supabase (${lista.length} pergunta(s) em aberto, ${resultado.atrasadas} atrasada(s))`);
}

async function main() {
  const token = await getMLAccessToken();
  const perguntas = await getPerguntasAbertas(token);
  const infoAnuncios = await getInfoAnuncios(token, perguntas.map((p) => p.item_id));
  await salvarResultado(perguntas, infoAnuncios);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro ao verificar perguntas:', err.response?.data || err.message);
    process.exit(1);
  });
}
