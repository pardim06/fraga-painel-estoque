// lib/cancelamento-decisao.js
//
// Função pura (sem rede, sem I/O) que decide o que fazer com UM pedido do
// Bling com base no status de pagamento equivalente na Nuvemshop. Separada
// do resto pra ser 100% testável sem mock de API (veja test/cancelamento-decisao.test.js).
//
// Confirmado empiricamente (pedido real #1503, 2026-12-09) que a Nuvemshop
// devolve o método específico em payment_details.method (ex: "pix") — não só
// o nome do gateway (payment_details method "pix" vs gateway_name "Mercado
// Pago"). Só "pix" foi visto de verdade; cartão/boleto abaixo são os valores
// documentados pela Nuvemshop, mas ainda não confirmados num pedido real —
// por isso método fora dessa lista cai em "desconhecido" (nunca cancela).

const NUNCA_CANCELA = ['paid', 'authorized', 'partially_paid', 'refunded', 'partially_refunded', 'chargeback'];
const CANCELA_NA_HORA = ['voided', 'expired'];

function normalizarMetodo(paymentMethod) {
  const m = String(paymentMethod || '').toLowerCase();
  if (m === 'pix') return 'pix';
  if (['credit_card', 'debit_card', 'card'].includes(m)) return 'cartao';
  if (['ticket', 'boleto', 'bank_slip'].includes(m)) return 'boleto';
  return 'desconhecido';
}

function minutosDecorridos(createdAtISO, agora) {
  const criado = new Date(createdAtISO);
  if (isNaN(criado.getTime())) return null;
  return (agora.getTime() - criado.getTime()) / 60000;
}

// prazos = { pixMin, cartaoMin, boletoMin } (em minutos)
// pedidoNuvemshop = { paymentStatus, orderStatus, paymentMethod, createdAtISO } | null (null = não encontrado na Nuvemshop)
function decidirAcao(pedidoNuvemshop, prazos, agora = new Date()) {
  if (!pedidoNuvemshop) {
    return { acao: 'ignorar', motivo: 'Pedido não encontrado na Nuvemshop (produto pode ter sido removido/migrado)' };
  }

  const { paymentStatus, orderStatus, paymentMethod, createdAtISO } = pedidoNuvemshop;

  // Regra explícita do negócio: nunca cancelar pago/autorizado, mesmo com
  // prazo vencido — checado primeiro e sem exceção, antes de qualquer outra coisa.
  if (NUNCA_CANCELA.includes(paymentStatus)) {
    return { acao: 'ignorar', motivo: `Pagamento ${paymentStatus} — nunca cancelar` };
  }

  if (orderStatus === 'cancelled' || CANCELA_NA_HORA.includes(paymentStatus)) {
    const rotulo = orderStatus === 'cancelled' ? 'pedido cancelado na Nuvemshop' : `pagamento ${paymentStatus}`;
    return { acao: 'cancelar', motivo: `${rotulo} — cancelar na hora` };
  }

  if (paymentStatus !== 'pending') {
    return { acao: 'ignorar', motivo: `Status de pagamento "${paymentStatus}" fora das regras — ignorado` };
  }

  // A partir daqui: pending — decide por método + tempo decorrido.
  const minutos = minutosDecorridos(createdAtISO, agora);
  if (minutos === null) {
    return { acao: 'ignorar', motivo: 'Data de criação inválida na Nuvemshop' };
  }

  const metodo = normalizarMetodo(paymentMethod);
  if (metodo === 'desconhecido') {
    return { acao: 'ignorar', motivo: `Método de pagamento desconhecido ("${paymentMethod}") — revisar manualmente` };
  }

  const prazoMin = { pix: prazos.pixMin, cartao: prazos.cartaoMin, boleto: prazos.boletoMin }[metodo];
  const nomeMetodo = { pix: 'Pix', cartao: 'Cartão de crédito', boleto: 'Boleto' }[metodo];

  if (minutos >= prazoMin) {
    return { acao: 'cancelar', motivo: `${nomeMetodo} pendente há ${Math.floor(minutos)} min (prazo: ${prazoMin} min)` };
  }
  return { acao: 'aguardar', motivo: `${nomeMetodo} pendente há ${Math.floor(minutos)} min (prazo: ${prazoMin} min)` };
}

module.exports = { decidirAcao, normalizarMetodo, minutosDecorridos };
