// Diagnóstico temporário — inspeciona o estado real da linha
// "historico-correcoes-nuvemshop.json" no Supabase (dados_painel), incluindo
// se existe mais de uma linha pra essa chave (o que quebraria o .single() do
// front-end). Apagar depois de usar.
require('dotenv').config();
const axios = require('axios');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

async function main() {
  const resp = await axios.get(`${SUPABASE_URL}/rest/v1/dados_painel`, {
    params: { chave: 'eq.historico-correcoes-nuvemshop.json', select: '*' },
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    },
  });
  console.log(`Linhas encontradas: ${resp.data.length}`);
  resp.data.forEach((linha, i) => {
    console.log(`\n--- linha ${i} ---`);
    console.log('atualizado_em:', linha.atualizado_em);
    console.log('conteudo (tipo):', typeof linha.conteudo, Array.isArray(linha.conteudo) ? `array[${linha.conteudo.length}]` : '');
    console.log('conteudo (raw):', JSON.stringify(linha.conteudo).slice(0, 500));
  });
}

main().catch((err) => {
  console.error('Erro no diagnóstico:', err.response?.data || err.message);
  process.exit(1);
});
