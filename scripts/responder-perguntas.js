// scripts/responder-perguntas.js
//
// Pra cada pergunta nova em aberto no Mercado Livre (lida de perguntas-ml.json,
// já gerado pelo verificar-perguntas.js), pede pra Gemini sugerir uma resposta.
//
// NÃO publica nada no ML: só manda o rascunho pro dono revisar (Telegram)
// e copiar/colar no app do Mercado Livre. A resposta automática (fora do
// horário e após 20 min sem aprovação) foi removida em 30/12/2026.
//
// Só processa pergunta nova (controlado por respostas-sugeridas.json), pra
// não gastar chamada da API nem repetir notificação a cada ciclo.

const fs = require('fs');
const path = require('path');
require('dotenv').config();
const axios = require('axios');
const { getMLAccessToken } = require('../lib/tokens');
const { gerarRespostaSugerida } = require('../lib/gemini');
const { enviarNotificacao } = require('../lib/notificar');
const { publicarDados, buscarDadosPublicados } = require('../lib/supabase-publicar');

// respostas-sugeridas.json é só controle de dedup (some quando a pergunta
// fecha), fica só local — não é exibido em nenhuma página do painel.
const ESTADO_PATH = path.join(__dirname, '..', 'respostas-sugeridas.json');
const HISTORICO_DIAS = 30;
// Resposta automática REMOVIDA em 30/12/2026 a pedido do dono: a IA só
// gera a sugestão e manda pro Telegram; quem publica no ML é sempre uma
// pessoa (pelo app/painel do ML). Nada neste script posta resposta.

function lerJson(caminho) {
  if (!fs.existsSync(caminho)) return null;
  try {
    return JSON.parse(fs.readFileSync(caminho, 'utf8'));
  } catch {
    return null;
  }
}

const cacheDescricao = new Map();
async function getDescricaoItem(accessToken, itemId) {
  if (cacheDescricao.has(itemId)) return cacheDescricao.get(itemId);
  let descricao = '';
  try {
    const resp = await axios.get(`https://api.mercadolibre.com/items/${itemId}/description`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    descricao = resp.data?.plain_text || resp.data?.text || '';
  } catch {
    descricao = '';
  }
  cacheDescricao.set(itemId, descricao);
  return descricao;
}

async function registrarHistorico(questionId, registro) {
  const historico = (await buscarDadosPublicados('historico-respostas-ia.json')) || {};

  historico[questionId] = registro;

  const limite = Date.now() - HISTORICO_DIAS * 24 * 60 * 60 * 1000;
  for (const id of Object.keys(historico)) {
    if (new Date(historico[id].geradoEm).getTime() < limite) delete historico[id];
  }

  await publicarDados('historico-respostas-ia.json', historico);
}

function formatarNotificacao(aguardandoAprovacao) {
  const separador = '----------------------------';
  let corpo = `*SUGESTAO DE RESPOSTA - PERGUNTA NO ML*\n${aguardandoAprovacao.length} pergunta(s) nova(s) com rascunho pronto\n`;
  for (const r of aguardandoAprovacao) {
    corpo += `\n${separador}\n*${r.produto}*\nPergunta: ${r.pergunta}\n\nSugestao de resposta:\n${r.resposta}\n`;
  }
  corpo += `\n${separador}\nRevise antes de enviar - copie e cole no app do Mercado Livre se estiver de acordo. Nada e publicado sozinho.`;
  return corpo.trim();
}

async function main() {
  const perguntasData = await buscarDadosPublicados('perguntas-ml.json');
  if (!perguntasData || !Array.isArray(perguntasData.perguntas)) {
    console.log('perguntas-ml.json ainda não existe ou está vazio — nada a fazer.');
    return;
  }

  const abertasIds = new Set(perguntasData.perguntas.map((p) => String(p.id)));
  let estado = lerJson(ESTADO_PATH) || {};

  // Limpa do estado quem não está mais em aberto (foi respondida ou expirou) —
  // assim, se a MESMA pergunta reaparecer um dia (não deveria, mas por
  // segurança), ganha um rascunho novo em vez de ficar presa num estado velho.
  for (const id of Object.keys(estado)) {
    if (!abertasIds.has(id)) delete estado[id];
  }

  const novas = perguntasData.perguntas.filter((p) => !estado[String(p.id)]);

  if (novas.length === 0) {
    fs.writeFileSync(ESTADO_PATH, JSON.stringify(estado, null, 2));
    console.log('Nenhuma pergunta nova. Nada a notificar.');
    return;
  }

  const token = await getMLAccessToken();
  const aguardandoAprovacao = [];

  for (const p of novas) {
    try {
      const descricao = await getDescricaoItem(token, p.itemId);
      const resposta = await gerarRespostaSugerida({
        produto: p.produto,
        descricao,
        pergunta: p.texto,
      });

      const registro = {
        pergunta: p.texto,
        resposta,
        produto: p.produto,
        link: p.link,
        geradoEm: new Date().toISOString(),
        status: 'aguardando_aprovacao',
      };

      aguardandoAprovacao.push(registro);

      estado[String(p.id)] = registro;
      await registrarHistorico(String(p.id), registro);
    } catch (err) {
      console.error(`Erro ao gerar resposta pra pergunta ${p.id}:`, err.response?.data || err.message);
    }
  }

  fs.writeFileSync(ESTADO_PATH, JSON.stringify(estado, null, 2));

  if (aguardandoAprovacao.length > 0) {
    await enviarNotificacao(formatarNotificacao(aguardandoAprovacao), `${aguardandoAprovacao.length} pergunta(s) do ML com sugestao de resposta`);
    console.log(`${aguardandoAprovacao.length} sugestão(ões) enviada(s) pra aprovação. Nenhuma resposta publicada automaticamente.`);
  } else {
    console.log('Nenhum rascunho gerado com sucesso.');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Erro ao gerar respostas sugeridas:', err.response?.data || err.message);
    process.exit(1);
  });
}
