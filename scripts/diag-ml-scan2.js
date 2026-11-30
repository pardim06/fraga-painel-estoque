require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');

async function main() {
  const token = await getMLAccessToken();
  const sellerId = process.env.ML_SELLER_ID;

  const p1 = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/items/search`, {
    headers: { Authorization: `Bearer ${token}` },
    params: { search_type: 'scan', limit: 100, status: 'active' },
  });
  const ids = p1.data.results || [];
  console.log('pagina 1 OK, resultados:', ids.length);

  console.log('--- tentando multiget /items?ids=... (lote de 20) ---');
  try {
    const lote = ids.slice(0, 20);
    const detalhes = await axios.get('https://api.mercadolibre.com/items', {
      headers: { Authorization: `Bearer ${token}` },
      params: { ids: lote.join(',') },
    });
    console.log('OK multiget:', detalhes.data.length, 'itens');
  } catch (err) {
    console.log('ERRO multiget:', err.response?.status, JSON.stringify(err.response?.data));
  }
}

main().catch((err) => {
  console.error('Erro geral:', err.response?.data || err.message);
  process.exit(1);
});
