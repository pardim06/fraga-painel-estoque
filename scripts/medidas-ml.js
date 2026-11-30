// scripts/medidas-ml.js
//
// Puxa as medidas de envio (comprimento, largura, altura, peso) de todos os
// anúncios ativos no Mercado Livre. Sem isso certo, o ML calcula o frete com
// medida padrão da categoria — que raramente bate com o produto real — e
// isso sai caro (frete subsidiado errado) ou passa credibilidade ruim pro
// comprador. Roda 1x/dia (encadeado no workflow de lista de compras) —
// medida de produto não muda de hora em hora.

require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');
const { publicarDados } = require('../lib/supabase-publicar');

const ML_SELLER_ID = process.env.ML_SELLER_ID;

function aguardar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function buscarTodosAtivos(accessToken) {
  const ids = [];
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
    });

    const resultados = resp.data.results || [];
    if (resultados.length === 0) break;
    ids.push(...resultados);
    scrollId = resp.data.scroll_id;
  }

  return ids;
}

// item.shipping.dimensions vem como "LxAxC,peso" em cm/gramas quando o
// vendedor declarou medida própria do pacote — é o formato documentado pela
// própria ML, por isso confiamos na unidade sem precisar normalizar nada.
function parsearDimensionsString(texto) {
  if (!texto) return null;
  const match = /^(\d+)x(\d+)x(\d+),(\d+)$/.exec(texto.trim());
  if (!match) return null;
  const [, comprimento, largura, altura, peso] = match;
  return {
    comprimentoCm: Number(comprimento),
    larguraCm: Number(largura),
    alturaCm: Number(altura),
    pesoG: Number(peso),
  };
}

// Fonte real pra essa conta (confirmado via dump do item completo):
// atributos SELLER_PACKAGE_* — medida de embalagem que o próprio vendedor
// declarou. value_name já vem formatado ("32 cm", "664 g"); o número puro
// (pra detectar zero) está em values[0].struct.number.
const IDS_PACKAGE = {
  comprimento: 'SELLER_PACKAGE_LENGTH',
  largura: 'SELLER_PACKAGE_WIDTH',
  altura: 'SELLER_PACKAGE_HEIGHT',
  peso: 'SELLER_PACKAGE_WEIGHT',
};

function extrairAtributosPackage(attributes) {
  if (!Array.isArray(attributes)) return null;
  const porId = {};
  for (const attr of attributes) {
    const chave = Object.keys(IDS_PACKAGE).find((k) => IDS_PACKAGE[k] === attr.id);
    if (!chave) continue;
    porId[chave] = {
      texto: attr.value_name || null,
      numero: attr.values?.[0]?.struct?.number ?? null,
    };
  }
  if (Object.keys(porId).length === 0) return null;
  return porId;
}

// A ML bloqueou ('ResourceDeprecated') o multiget /items?ids=... em 2026-11 —
// busca item por item (/items/{id}) em vez de em lote.
async function buscarMedidas(accessToken, itemIds) {
  const itens = [];

  for (const id of itemIds) {
    let item;
    try {
      const resp = await axios.get(`https://api.mercadolibre.com/items/${id}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { attributes: 'id,title,seller_custom_field,permalink,attributes,shipping' },
      });
      item = resp.data;
    } catch (err) {
      console.error(`Falha ao buscar item ${id}:`, JSON.stringify(err.response?.data));
      await aguardar(150);
      continue;
    }

    {
      const sku =
        item.seller_custom_field ||
        item.attributes?.find((a) => a.id === 'SELLER_SKU')?.value_name ||
        null;

      // SELLER_PACKAGE_* (atributos) é a fonte real nessa conta; shipping.dimensions
      // fica como fallback pra categoria/conta que use o formato antigo.
      const porAtributos = extrairAtributosPackage(item.attributes);
      const porDimensions = porAtributos ? null : parsearDimensionsString(item.shipping?.dimensions);

      const semMedidas = !porAtributos && !porDimensions;
      const algumaZerada = porAtributos
        ? Object.values(porAtributos).some((m) => m.numero === 0)
        : porDimensions &&
          (porDimensions.comprimentoCm === 0 ||
            porDimensions.larguraCm === 0 ||
            porDimensions.alturaCm === 0 ||
            porDimensions.pesoG === 0);
      const faltaAlgumaDimensao = porAtributos
        ? Object.keys(IDS_PACKAGE).some((k) => !porAtributos[k])
        : false;

      itens.push({
        itemId: item.id,
        sku,
        titulo: item.title,
        link: item.permalink,
        medidas: porAtributos
          ? {
              comprimento: porAtributos.comprimento?.texto || null,
              largura: porAtributos.largura?.texto || null,
              altura: porAtributos.altura?.texto || null,
              peso: porAtributos.peso?.texto || null,
            }
          : porDimensions
          ? {
              comprimento: `${porDimensions.comprimentoCm} cm`,
              largura: `${porDimensions.larguraCm} cm`,
              altura: `${porDimensions.alturaCm} cm`,
              peso: `${porDimensions.pesoG} g`,
            }
          : null,
        suspeito: semMedidas || algumaZerada || faltaAlgumaDimensao,
        motivoSuspeita: semMedidas
          ? 'sem medida cadastrada'
          : algumaZerada
          ? 'alguma medida zerada'
          : faltaAlgumaDimensao
          ? 'falta alguma dimensão'
          : null,
      });
    }

    await aguardar(150); // throttle leve pra não estourar limite da API
  }

  return itens;
}

async function main() {
  const token = await getMLAccessToken();
  const itemIds = await buscarTodosAtivos(token);
  const itens = await buscarMedidas(token, itemIds);

  // Suspeitos primeiro — é o que o usuário quer ver de cara.
  itens.sort((a, b) => (a.suspeito === b.suspeito ? 0 : a.suspeito ? -1 : 1));

  const totalSuspeitos = itens.filter((i) => i.suspeito).length;

  const resultado = {
    atualizadoEm: new Date().toISOString(),
    totalItens: itens.length,
    totalSuspeitos,
    itens,
  };

  await publicarDados('medidas-ml.json', resultado);
  console.log(`Medidas publicadas: ${itens.length} anúncio(s), ${totalSuspeitos} suspeito(s) (sem medida ou medida zerada).`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro ao verificar medidas dos anúncios:', err.response?.data || err.message);
    process.exit(1);
  });
}
