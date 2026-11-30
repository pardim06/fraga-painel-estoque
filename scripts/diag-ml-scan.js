require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');

async function main() {
  const token = await getMLAccessToken();
  const sellerId = process.env.ML_SELLER_ID;

  console.log('--- tentando search_type=scan ---');
  try {
    const resp = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/items/search`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { search_type: 'scan', limit: 100, status: 'active' },
    });
    console.log('OK scan:', JSON.stringify({
      scroll_id: resp.data.scroll_id,
      total: resp.data.paging?.total,
      resultados: resp.data.results?.length,
    }));
  } catch (err) {
    console.log('ERRO scan:', err.response?.status, JSON.stringify(err.response?.data));
  }

  console.log('--- tentando search_type=scan + reputation_health_gauge ---');
  try {
    const resp = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/items/search`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { search_type: 'scan', limit: 100, reputation_health_gauge: 'warning' },
    });
    console.log('OK scan+gauge:', JSON.stringify({
      scroll_id: resp.data.scroll_id,
      total: resp.data.paging?.total,
      resultados: resp.data.results?.length,
    }));
  } catch (err) {
    console.log('ERRO scan+gauge:', err.response?.status, JSON.stringify(err.response?.data));
  }
}

main().catch((err) => {
  console.error('Erro geral:', err.response?.data || err.message);
  process.exit(1);
});
