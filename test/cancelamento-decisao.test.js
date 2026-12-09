// test/cancelamento-decisao.test.js
//
// Testes da função pura de decisão — sem rede, sem mock de API. Roda com o
// test runner nativo do Node (node --test), sem dependência nova.

const test = require('node:test');
const assert = require('node:assert/strict');
const { decidirAcao, normalizarMetodo, minutosDecorridos } = require('../lib/cancelamento-decisao');

const PRAZOS = { pixMin: 60, cartaoMin: 300, boletoMin: 7200 };

function pedido(overrides) {
  return {
    paymentStatus: 'pending',
    orderStatus: 'open',
    paymentMethod: 'pix',
    createdAtISO: '2026-12-09T00:00:00Z',
    ...overrides,
  };
}

// ===== nunca cancela =====
test('paid/authorized/partially_paid/refunded/partially_refunded/chargeback nunca cancelam', () => {
  for (const status of ['paid', 'authorized', 'partially_paid', 'refunded', 'partially_refunded', 'chargeback']) {
    const r = decidirAcao(pedido({ paymentStatus: status }), PRAZOS, new Date('2026-12-20T00:00:00Z'));
    assert.equal(r.acao, 'ignorar', `status ${status} deveria ignorar`);
  }
});

test('nunca cancela pago mesmo com prazo vencido há muito tempo', () => {
  const r = decidirAcao(
    pedido({ paymentStatus: 'paid', createdAtISO: '2020-01-01T00:00:00Z' }),
    PRAZOS,
    new Date('2026-12-20T00:00:00Z')
  );
  assert.equal(r.acao, 'ignorar');
});

// ===== cancela na hora =====
test('voided (recusado) cancela na hora', () => {
  const r = decidirAcao(pedido({ paymentStatus: 'voided' }), PRAZOS, new Date('2026-12-09T00:01:00Z'));
  assert.equal(r.acao, 'cancelar');
});

test('status cancelled na Nuvemshop cancela na hora', () => {
  const r = decidirAcao(pedido({ orderStatus: 'cancelled', paymentStatus: 'pending' }), PRAZOS, new Date('2026-12-09T00:01:00Z'));
  assert.equal(r.acao, 'cancelar');
});

test('expired cancela', () => {
  const r = decidirAcao(pedido({ paymentStatus: 'expired' }), PRAZOS, new Date('2026-12-09T00:01:00Z'));
  assert.equal(r.acao, 'cancelar');
});

// ===== limites exatos por método =====
test('Pix: 59 min aguarda, 60 min cancela', () => {
  const criado = new Date('2026-12-09T00:00:00Z');
  const antes = new Date(criado.getTime() + 59 * 60000);
  const depois = new Date(criado.getTime() + 60 * 60000);
  const r1 = decidirAcao(pedido({ paymentMethod: 'pix', createdAtISO: criado.toISOString() }), PRAZOS, antes);
  const r2 = decidirAcao(pedido({ paymentMethod: 'pix', createdAtISO: criado.toISOString() }), PRAZOS, depois);
  assert.equal(r1.acao, 'aguardar');
  assert.equal(r2.acao, 'cancelar');
});

test('Cartão: 4h59 aguarda, 5h cancela', () => {
  const criado = new Date('2026-12-09T00:00:00Z');
  const antes = new Date(criado.getTime() + 299 * 60000);
  const depois = new Date(criado.getTime() + 300 * 60000);
  const r1 = decidirAcao(pedido({ paymentMethod: 'credit_card', createdAtISO: criado.toISOString() }), PRAZOS, antes);
  const r2 = decidirAcao(pedido({ paymentMethod: 'credit_card', createdAtISO: criado.toISOString() }), PRAZOS, depois);
  assert.equal(r1.acao, 'aguardar');
  assert.equal(r2.acao, 'cancelar');
});

test('Boleto: 4 dias aguarda, 5 dias cancela', () => {
  const criado = new Date('2026-12-01T00:00:00Z');
  const antes = new Date(criado.getTime() + 4 * 24 * 60 * 60000);
  const depois = new Date(criado.getTime() + 5 * 24 * 60 * 60000);
  const r1 = decidirAcao(pedido({ paymentMethod: 'ticket', createdAtISO: criado.toISOString() }), PRAZOS, antes);
  const r2 = decidirAcao(pedido({ paymentMethod: 'ticket', createdAtISO: criado.toISOString() }), PRAZOS, depois);
  assert.equal(r1.acao, 'aguardar');
  assert.equal(r2.acao, 'cancelar');
});

// ===== casos de borda =====
test('método desconhecido: ignora e marca revisar manualmente', () => {
  const r = decidirAcao(pedido({ paymentMethod: 'paypal' }), PRAZOS, new Date('2026-12-09T01:00:00Z'));
  assert.equal(r.acao, 'ignorar');
  assert.match(r.motivo, /revisar manualmente/);
});

test('data inválida: ignora', () => {
  const r = decidirAcao(pedido({ createdAtISO: 'data-invalida' }), PRAZOS, new Date());
  assert.equal(r.acao, 'ignorar');
  assert.match(r.motivo, /inválida/);
});

test('pedido ausente na Nuvemshop (null): ignora e loga', () => {
  const r = decidirAcao(null, PRAZOS, new Date());
  assert.equal(r.acao, 'ignorar');
  assert.match(r.motivo, /não encontrado/);
});

test('status de pagamento fora das regras (ex: abandoned): ignora', () => {
  const r = decidirAcao(pedido({ paymentStatus: 'abandoned' }), PRAZOS, new Date('2026-12-09T01:00:00Z'));
  assert.equal(r.acao, 'ignorar');
});

// ===== fuso horário (tudo em UTC) =====
test('compara em UTC — criado 23:30 UTC-3 (02:30 UTC) + 61min UTC cancela', () => {
  // "2026-12-09 23:30 no horário de Brasília" é "2026-12-10T02:30:00Z" em UTC.
  const criadoUTC = '2026-12-10T02:30:00Z';
  const agora = new Date('2026-12-10T03:31:00Z'); // 61 min depois em UTC
  const r = decidirAcao(pedido({ paymentMethod: 'pix', createdAtISO: criadoUTC }), PRAZOS, agora);
  assert.equal(r.acao, 'cancelar');
});

// ===== normalizarMetodo / minutosDecorridos (unidades auxiliares) =====
test('normalizarMetodo reconhece variações conhecidas e cai em desconhecido pro resto', () => {
  assert.equal(normalizarMetodo('pix'), 'pix');
  assert.equal(normalizarMetodo('credit_card'), 'cartao');
  assert.equal(normalizarMetodo('debit_card'), 'cartao');
  assert.equal(normalizarMetodo('ticket'), 'boleto');
  assert.equal(normalizarMetodo(''), 'desconhecido');
  assert.equal(normalizarMetodo(undefined), 'desconhecido');
  assert.equal(normalizarMetodo('outro'), 'desconhecido');
});

test('minutosDecorridos retorna null pra data inválida', () => {
  assert.equal(minutosDecorridos('lixo', new Date()), null);
});
