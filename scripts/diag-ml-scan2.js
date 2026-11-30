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
  console.log('pagina 1 OK, scroll_id:', p1.data.scroll_id?.slice(0, 20) + '...', 'resultados:', p1.data.results?.length);

  console.log('--- tentando pagina 2 COM status+scroll_id (igual o codigo atual) ---');
  try {
    const p2a = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/items/search`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { search_type: 'scan', limit: 100, status: 'active', scroll_id: p1.data.scroll_id },
    });
    console.log('OK pagina2 com status+scroll:', p2a.data.results?.length);
  } catch (err) {
    console.log('ERRO pagina2 com status+scroll:', err.response?.status, JSON.stringify(err.response?.data));
  }

  console.log('--- tentando pagina 2 SO com scroll_id (sem status/search_type) ---');
  try {
    const p2b = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/items/search`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { scroll_id: p1.data.scroll_id },
    });
    console.log('OK pagina2 so scroll:', p2b.data.results?.length);
  } catch (err) {
    console.log('ERRO pagina2 so scroll:', err.response?.status, JSON.stringify(err.response?.data));
  }
}

main().catch((err) => {
  console.error('Erro geral:', err.response?.data || err.message);
  process.exit(1);
});
