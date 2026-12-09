// Diagnóstico temporário — só pra inspecionar o resultado da simulação real
// do cancelamento de pedidos. Apagar depois de usar.
require('dotenv').config();
const axios = require('axios');

(async () => {
  const resp = await axios.get(`${process.env.SUPABASE_URL}/rest/v1/dados_painel`, {
    params: { chave: 'eq.cancelamento-resultado.json', select: 'conteudo' },
    headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` },
  });
  console.log(JSON.stringify(resp.data[0].conteudo, null, 2));
})();
