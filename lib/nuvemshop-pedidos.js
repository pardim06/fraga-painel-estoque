// lib/nuvemshop-pedidos.js
//
// Leitura (SOMENTE LEITURA — nunca escreve nada aqui) de pedidos da
// Nuvemshop, usada como fonte da verdade do pagamento pro módulo de
// cancelamento automático. Confirmado empiricamente (pedido real #1503):
// created_at_min, per_page e page funcionam como filtro/paginação; a API
// devolve erro 404 ("Last page is N"), não lista vazia, ao pedir página além
// da última — por isso o corte é por tamanho da página recebida, igual ao
// verificador de estoque.

const { nuvemshopGet } = require('./nuvemshop-http');

const POR_PAGINA = 200;

// Retorna um mapa { numeroLoja (string) -> { paymentStatus, orderStatus, paymentMethod, createdAtISO, total } }
// com todos os pedidos (qualquer status) criados nos últimos `janelaDias` dias.
async function listarPedidosNuvemshop(janelaDias) {
  const desde = new Date();
  desde.setDate(desde.getDate() - janelaDias);

  const pedidos = {};
  let page = 1;

  while (true) {
    const resp = await nuvemshopGet('/orders', {
      params: {
        created_at_min: desde.toISOString(),
        status: 'any',
        per_page: POR_PAGINA,
        page,
      },
    });

    const lote = resp.data || [];
    for (const o of lote) {
      pedidos[String(o.number)] = {
        paymentStatus: o.payment_status,
        orderStatus: o.status,
        paymentMethod: o.payment_details?.method || null,
        createdAtISO: o.created_at,
        total: o.total,
      };
    }

    if (lote.length < POR_PAGINA) break;
    page++;
  }

  return pedidos;
}

module.exports = { listarPedidosNuvemshop };
