require('dotenv').config();
const { publicarDados } = require('../lib/supabase-publicar');

publicarDados('historico-correcoes-nuvemshop.json', []).then(() => {
  console.log('Histórico da Nuvemshop zerado.');
});
