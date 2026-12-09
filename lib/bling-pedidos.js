// lib/bling-pedidos.js
//
// Pedidos de venda do Bling, usado pelo módulo de cancelamento automático.
// Mesmo padrão de paginação/filtro client-side já usado em
// lib/faturamento-live.js (dataInicial/dataFinal + pagina/limite, filtra
// loja/situação depois de receber a página — evita depender de parâmetro de
// filtro server-side não confirmado empiricamente pra essa conta).

const { blingGet, blingPatch } = require('./bling-http');

const SITUACAO_EM_ABERTO = 6;
const SITUACAO_CANCELADO = 12;

// Retorna só os pedidos "Em aberto" da loja informada, criados nos últimos
// `janelaDias` dias.
async function listarPedidosEmAberto(token, { idLoja, janelaDias }) {
  const hoje = new Date();
  const inicio = new Date(hoje);
  inicio.setDate(inicio.getDate() - janelaDias);

  const dataInicial = inicio.toISOString().slice(0, 10);
  const dataFinal = hoje.toISOString().slice(0, 10);

  const pedidos = [];
  let pagina = 1;

  while (true) {
    const resp = await blingGet('https://api.bling.com.br/Api/v3/pedidos/vendas', {
      headers: { Authorization: `Bearer ${token}` },
      params: { pagina, limite: 100, dataInicial, dataFinal },
    });

    const dados = resp.data.data || [];
    if (dados.length === 0) break;

    for (const p of dados) {
      if (String(p.loja?.id) !== String(idLoja)) continue;
      if (p.situacao?.id !== SITUACAO_EM_ABERTO) continue;
      pedidos.push({
        id: p.id,
        numero: p.numero,
        numeroLoja: p.numeroLoja,
        data: p.data,
        total: p.total,
        contato: p.contato?.nome,
      });
    }

    if (dados.length < 100) break;
    pagina++;
  }

  return pedidos;
}

// Soma a quantidade dos itens do pedido — usado só pros que serão
// cancelados (não vale a pena chamar pra todos os "em aberto", custaria uma
// chamada extra por pedido na janela inteira).
async function buscarQuantidadeItens(token, idPedidoVenda) {
  const resp = await blingGet(`https://api.bling.com.br/Api/v3/pedidos/vendas/${idPedidoVenda}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const itens = resp.data.data?.itens || [];
  return itens.reduce((soma, it) => soma + (Number(it.quantidade) || 0), 0);
}

async function cancelarPedido(token, idPedidoVenda) {
  await blingPatch(
    `https://api.bling.com.br/Api/v3/pedidos/vendas/${idPedidoVenda}/situacoes/${SITUACAO_CANCELADO}`,
    {},
    { headers: { Authorization: `Bearer ${token}` } }
  );
}

async function reverterPedido(token, idPedidoVenda) {
  await blingPatch(
    `https://api.bling.com.br/Api/v3/pedidos/vendas/${idPedidoVenda}/situacoes/${SITUACAO_EM_ABERTO}`,
    {},
    { headers: { Authorization: `Bearer ${token}` } }
  );
}

module.exports = {
  listarPedidosEmAberto,
  cancelarPedido,
  reverterPedido,
  buscarQuantidadeItens,
  SITUACAO_EM_ABERTO,
  SITUACAO_CANCELADO,
};
