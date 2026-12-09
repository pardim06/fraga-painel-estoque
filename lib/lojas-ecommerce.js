// lib/lojas-ecommerce.js
//
// Lojas de e-commerce cadastradas no Bling — Mercado Livre, Nuvemshop (site)
// e Shopee. Compartilhado entre scripts/lista-compras.js, scripts/mercadolider.js
// e lib/faturamento-live.js. Exclui loja física (id 205187092) e pedidos sem
// loja associada (loja 0, vendas manuais).
//
// O site rodava na Bagy (id 205655926) antes; migrou pra Nuvemshop (confirmado
// com o dono em 09/12/2026) — por isso Bagy não entra mais aqui, mesmo pedido
// antigo isolado ainda aparecendo de vez em quando no Bling.

const LOJAS_ECOMMERCE = new Set(['204966737', '206340947', '206319335']);

// Nome de exibição de cada loja — confirmado com o dono em 09/12/2026.
const CANAL_POR_LOJA = {
  204966737: 'Mercado Livre',
  206340947: 'Nuvemshop',
  206319335: 'Shopee',
};

module.exports = { LOJAS_ECOMMERCE, CANAL_POR_LOJA };
