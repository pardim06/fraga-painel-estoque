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

const SITUACAO_EM_ABERTO = 6;
const SITUACAO_CANCELADO = 12;
const LOJA_NUVEMSHOP = '206340947';

// Pedido conta como venda do e-commerce? (regra única pra faturamento,
// lista de compras, produtos do mês e MercadoLíder)
// - cancelado nunca conta;
// - "em aberto" CONTA no ML, Shopee e TikTok: marketplace só manda pro Bling
//   pedido já pago, o "em aberto" ali é só "ainda não processado". Ignorar
//   esses deixava de fora ~R$ 28 mil em 14 dias de dezembro/2026;
// - "em aberto" NÃO conta na Nuvemshop: lá o pedido entra antes do pagamento
//   (pix/boleto pendente). Com essa regra o total bateu com a soma manual dos
//   painéis de cada canal (R$ 321 mil x ~R$ 320 mil em 14/12/2026).
function contaComoVenda(p) {
  const loja = String(p.loja?.id);
  if (!LOJAS_ECOMMERCE.has(loja)) return false;
  const situacao = p.situacao?.id;
  if (situacao === SITUACAO_CANCELADO) return false;
  if (situacao === SITUACAO_EM_ABERTO && loja === LOJA_NUVEMSHOP) return false;
  return true;
}

module.exports = { LOJAS_ECOMMERCE, CANAL_POR_LOJA, contaComoVenda };
