// scripts/vigia-furo-estoque.js
//
// Camada extra de prevenção de furo: observa o saldo do Bling no depósito
// "1 - SITE/ML" (mesma fonte usada pelos verificadores de canal) e avisa
// quando um produto FICA negativo pela primeira vez — ou seja, já vendeu
// mais do que tinha de verdade naquele depósito. Os verificadores de canal
// (ML/Nuvemshop/Bagy) só escondem isso da vitrine (mostram 0 pro
// comprador); não avisam ninguém nem corrigem o saldo real do Bling — só
// um humano pode decidir se ajusta o estoque físico ou se foi erro de
// cadastro. Esse script é essa camada: avisa 1x por produto (não repete a
// cada execução, só quando MUDA de estado) pra você verificar e
// zerar/ajustar o saldo direto no Bling.
//
// Roda dentro do mesmo processo do verificador-estoque-ml-bling.js,
// reaproveitando o accessToken/estoqueBling já buscados (mesmo motivo dos
// outros: o Bling gira o refresh_token a cada uso).

const { enviarNotificacao } = require('../lib/notificar');
const { publicarDados, buscarDadosPublicados } = require('../lib/supabase-publicar');

function listarNegativos(estoqueBling, skusAnunciados) {
  const negativos = [];
  for (const sku in estoqueBling) {
    const { saldo, nome, outrosDepositos = 0 } = estoqueBling[sku];
    if (saldo < 0) {
      negativos.push({
        sku,
        nome,
        saldo,
        outrosDepositos,
        anunciado: skusAnunciados ? skusAnunciados.has(sku) : null,
      });
    }
  }
  return negativos;
}

function formatarAlertaNovos(novos) {
  const LIMITE_ITENS = 20;
  const separador = '----------------------------';
  let corpo = `*FURO DE ESTOQUE DETECTADO*\n${novos.length} produto(s) venderam sem ter estoque de verdade no deposito site/ML\n`;
  for (const item of novos.slice(0, LIMITE_ITENS)) {
    corpo += `\n${separador}\n*${item.nome || 'sem nome'}*\nSKU ${item.sku}\nSaldo no site/ML: ${item.saldo}${item.outrosDepositos > 0 ? ` (tem ${item.outrosDepositos} em outros depositos)` : ' (nenhum em outro deposito)'}\n`;
  }
  if (novos.length > LIMITE_ITENS) {
    corpo += `\n${separador}\n... e mais ${novos.length - LIMITE_ITENS} produto(s). Veja todos no painel.`;
  }
  corpo += `\n\nVerifique o estoque fisico e ajuste/zere direto no Bling.`;
  return corpo;
}

// skusAnunciados (opcional): SKUs com anúncio ativo. Só eles geram alerta —
// bike e item que não vai pro e-commerce não causam furo online.
async function rodarVigiaFuro(estoqueBling, skusAnunciados = null) {
  const negativosAgora = listarNegativos(estoqueBling, skusAnunciados);
  const skusAgora = negativosAgora.map((n) => n.sku);

  const estadoAnterior = (await buscarDadosPublicados('furo-estoque-estado.json')) || { skus: [] };
  const skusNovos = skusAgora.filter((sku) => !estadoAnterior.skus.includes(sku));
  const skusResolvidos = estadoAnterior.skus.filter((sku) => !skusAgora.includes(sku));

  await publicarDados('furo-estoque-estado.json', { skus: skusAgora });

  if (skusNovos.length > 0) {
    const itensNovos = negativosAgora.filter((n) => skusNovos.includes(n.sku) && n.anunciado !== false);
    if (itensNovos.length) await enviarNotificacao(formatarAlertaNovos(itensNovos), `Furo de estoque: ${skusNovos.length} produto(s) novo(s)`);
    console.log(`Alerta de furo enviado: ${skusNovos.length} produto(s) novo(s) negativo(s).`);
  }

  // Histórico simples: quando cada SKU negativo foi visto pela primeira vez,
  // pra mostrar "há quanto tempo" no painel. Mantém só quem ainda tá
  // negativo (quem já resolveu sai da lista).
  let primeiraVezPorSku = (await buscarDadosPublicados('furo-estoque-desde.json')) || {};
  const agora = new Date().toISOString();
  for (const sku of skusAgora) {
    if (!primeiraVezPorSku[sku]) primeiraVezPorSku[sku] = agora;
  }
  for (const sku of skusResolvidos) {
    delete primeiraVezPorSku[sku];
  }
  await publicarDados('furo-estoque-desde.json', primeiraVezPorSku);

  const resultado = {
    atualizadoEm: agora,
    total: negativosAgora.length,
    novos: skusNovos.length,
    resolvidos: skusResolvidos.length,
    itens: negativosAgora
      .map((n) => ({ ...n, desde: primeiraVezPorSku[n.sku] || agora }))
      .sort((a, b) => a.saldo - b.saldo),
  };
  await publicarDados('furo-estoque.json', resultado);
  console.log(`Vigia de furo publicado: ${resultado.total} produto(s) negativo(s) (${skusNovos.length} novo(s), ${skusResolvidos.length} resolvido(s)).`);
}

module.exports = { rodarVigiaFuro };

// Uso standalone (local/manual) — mesmo padrão dos outros verificadores.
if (require.main === module) {
  require('dotenv').config();
  const { getBlingAccessToken } = require('../lib/tokens');
  const { getEstoqueBling } = require('../lib/bling-estoque');
  (async () => {
    const token = await getBlingAccessToken();
    const estoqueBling = await getEstoqueBling(token);
    await rodarVigiaFuro(estoqueBling);
  })().catch((err) => {
    console.error('Erro no vigia de furo de estoque:', err.response?.data || err.message);
    process.exit(1);
  });
}
