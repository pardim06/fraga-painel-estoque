// lib/lojas-ecommerce.js
//
// Lojas de e-commerce cadastradas no Bling. Compartilhado entre
// scripts/lista-compras.js, scripts/mercadolider.js, scripts/produtos-mes.js
// e lib/faturamento-live.js. Exclui loja física e pedidos sem loja associada
// (loja 0, vendas manuais).
//
// Correção de 14/12/2026 (conferido nos pedidos do Bling):
// - 205655926 é a SHOPEE (pedido 74990: intermediador CNPJ 35.635.824/0001-12,
//   número no formato Shopee "261215V57RE6SF"). Antes era tratada como a Bagy
//   antiga e ficava de fora — o faturamento não somava a Shopee.
// - 206319335 tem pedido de 18 dígitos, intermediador CNPJ 27.415.911/0001-36
//   e frete "LSV" — padrão do TikTok Shop (antes estava rotulada "Shopee").

const LOJAS_ECOMMERCE = new Set(['204966737', '206340947', '205655926', '206319335']);

const CANAL_POR_LOJA = {
  204966737: 'Mercado Livre',
  206340947: 'Nuvemshop',
  205655926: 'Shopee',
  206319335: 'TikTok Shop',
};

module.exports = { LOJAS_ECOMMERCE, CANAL_POR_LOJA };
