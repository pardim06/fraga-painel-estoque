// lib/tokens.js
//
// Autenticação e persistência de refresh_token compartilhadas entre os
// scripts (verificador-estoque-ml-bling.js e verificar-perguntas.js).
// Bling e ML giram o refresh_token a cada uso — local (sem GH_PAT/
// GITHUB_REPOSITORY) grava direto no .env; no GitHub Actions atualiza o
// Secret do repositório via API (precisa do secret GH_PAT).

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const sodium = require('libsodium-wrappers');
const { aguardar } = require('./bling-http');
const crypto = require('crypto');
const { enviarNotificacao } = require('./notificar');
const { publicarDados, buscarDadosPublicados } = require('./supabase-publicar');
const { travaDeOutro } = require('./trava-bling');

const ENV_PATH = path.join(__dirname, '..', '.env');

// O refresh_token mora em dois lugares: Supabase (chave "oauth-<NOME>",
// lida primeiro) e o Secret do GitHub (reserva). Bling/ML invalidam o valor
// antigo no instante em que emitem o novo — se o novo não for salvo em
// lugar nenhum, o sistema morre no ciclo seguinte. Foi o que aconteceu em
// 10/12/2026: a API do GitHub deu 500 três vezes seguidas, o token se perdeu
// e o estoque ficou 4 dias sem sincronizar. Com dois destinos independentes,
// uma falha do GitHub sozinha não derruba mais nada.
const CHAVE_SUPABASE = (nome) => `oauth-${nome}`;

// A tabela dados_painel é legível por quem loga no painel — o token vai
// cifrado (AES-256-GCM) com uma chave derivada do client_secret, que só
// existe nos Secrets do GitHub.
function chaveCifra(nome) {
  const segredo = nome.startsWith('BLING') ? process.env.BLING_CLIENT_SECRET : process.env.ML_CLIENT_SECRET;
  if (!segredo) return null;
  return crypto.createHash('sha256').update(`${nome}:${segredo}`).digest();
}

function cifrar(nome, valor) {
  const chave = chaveCifra(nome);
  if (!chave) throw new Error('client_secret ausente');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  const dados = Buffer.concat([c.update(valor, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), dados].map((b) => b.toString('base64')).join('.');
}

function decifrar(nome, texto) {
  const chave = chaveCifra(nome);
  if (!chave || !texto) return null;
  try {
    const [iv, tag, dados] = texto.split('.').map((b) => Buffer.from(b, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', chave, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(dados), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// Candidatos de refresh_token em ordem: Supabase (o mais recente salvo) e
// depois o Secret/.env. Se o do Supabase estiver velho (ex.: só o GitHub
// conseguiu salvar na última rotação), cai pro próximo.
async function candidatosRefreshToken(nome) {
  const lista = [];
  const salvo = await buscarDadosPublicados(CHAVE_SUPABASE(nome));
  const doSupabase = decifrar(nome, salvo?.cifrado);
  if (doSupabase) lista.push(doSupabase);
  if (process.env[nome] && !lista.includes(process.env[nome])) lista.push(process.env[nome]);
  return lista;
}

async function tentarVezes(fn, rotulo) {
  const TENTATIVAS = 3;
  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      await fn();
      return true;
    } catch (err) {
      const status = err.response?.status || err.message;
      console.log(`Aviso: falha ao salvar ${rotulo} (${status}), tentativa ${tentativa}/${TENTATIVAS}.`);
      if (tentativa < TENTATIVAS) await aguardar(2000 * tentativa);
    }
  }
  return false;
}

async function salvarNovoRefreshToken(nome, valor) {
  // Repositório é público: qualquer um lê os logs do Actions. Mascara o
  // valor antes de qualquer coisa e nunca o imprime nem manda por mensagem.
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${valor}`);
  // Outras chamadas no mesmo processo (ex.: verificador do ML e depois o da
  // Nuvemshop) precisam usar o token novo, não o que já foi invalidado.
  process.env[nome] = valor;

  const token = process.env.GH_PAT;
  const repo = process.env.GITHUB_REPOSITORY;

  if (token && repo) {
    const salvouSupabase = await tentarVezes(
      () => { if (!process.env.SUPABASE_SERVICE_KEY) throw new Error('Supabase não configurado'); return publicarDados(CHAVE_SUPABASE(nome), { cifrado: cifrar(nome, valor), atualizadoEm: new Date().toISOString() }); },
      `${nome} no Supabase`
    );
    const salvouGithub = await tentarVezes(() => atualizarSecretGithub(nome, valor, token, repo), `${nome} no GitHub`);

    if (!salvouSupabase && !salvouGithub) {
      console.log(`ERRO: ${nome} girou e não foi salvo em lugar nenhum — vai precisar reautorizar a integração.`);
      await enviarNotificacao(
        `*URGENTE - ${nome} se perdeu*\n\nO token girou e nao foi possivel salvar nem no Supabase nem no GitHub. O sistema vai parar no proximo ciclo ate a integracao ser reautorizada.`,
        `URGENTE - ${nome} se perdeu`
      );
    }
    return;
  }

  if (!fs.existsSync(ENV_PATH)) {
    console.log(`Aviso: .env não encontrado — não foi possível persistir o novo ${nome}.`);
    return;
  }

  let conteudo = fs.readFileSync(ENV_PATH, 'utf8');
  const linha = `${nome}=${valor}`;
  const regex = new RegExp(`^${nome}=.*$`, 'm');
  conteudo = regex.test(conteudo) ? conteudo.replace(regex, linha) : conteudo + `\n${linha}\n`;
  fs.writeFileSync(ENV_PATH, conteudo);
  console.log(`.env atualizado localmente: ${nome}`);
}

async function atualizarSecretGithub(nome, valor, token, repo) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };

  const { data: chavePublica } = await axios.get(
    `https://api.github.com/repos/${repo}/actions/secrets/public-key`,
    { headers }
  );

  await sodium.ready;
  const chaveBytes = sodium.from_base64(chavePublica.key, sodium.base64_variants.ORIGINAL);
  const valorBytes = sodium.from_string(valor);
  const criptografado = sodium.crypto_box_seal(valorBytes, chaveBytes);
  const encryptedValue = sodium.to_base64(criptografado, sodium.base64_variants.ORIGINAL);

  await axios.put(
    `https://api.github.com/repos/${repo}/actions/secrets/${nome}`,
    { encrypted_value: encryptedValue, key_id: chavePublica.key_id },
    { headers }
  );

  console.log(`Secret ${nome} atualizado no GitHub.`);
}

async function renovarComFallback(nome, pedir) {
  const candidatos = await candidatosRefreshToken(nome);
  if (!candidatos.length) throw new Error(`${nome} não configurado`);
  let ultimoErro;
  for (const refresh of candidatos) {
    if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${refresh}`);
    try {
      const resp = await pedir(refresh);
      if (resp.data.refresh_token && resp.data.refresh_token !== refresh) {
        await salvarNovoRefreshToken(nome, resp.data.refresh_token);
      }
      return resp.data.access_token;
    } catch (err) {
      ultimoErro = err;
      const erro = err.response?.data?.error;
      const invalido = erro === 'invalid_grant' || err.response?.data?.error?.type === 'invalid_grant';
      if (!invalido) throw err;
      console.log(`Aviso: ${nome} candidato recusado (invalid_grant), tentando o próximo...`);
    }
  }
  throw ultimoErro;
}

async function getBlingAccessToken() {
  // Job longo (lista de compras) com a trava do Bling: este script não pode
  // renovar o token agora — encerra sem erro e tenta no próximo ciclo.
  const trava = await travaDeOutro();
  if (trava) {
    console.log(`Bling pausado até ${trava.ate} (${trava.motivo}). Encerrando sem renovar o token.`);
    process.exit(0);
  }
  return renovarComFallback('BLING_REFRESH_TOKEN', (refresh) =>
    axios.post(
      'https://api.bling.com.br/Api/v3/oauth/token',
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }),
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${process.env.BLING_CLIENT_ID}:${process.env.BLING_CLIENT_SECRET}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        timeout: 20000,
      }
    )
  );
}

async function getMLAccessToken() {
  return renovarComFallback('ML_REFRESH_TOKEN', (refresh) =>
    axios.post(
      'https://api.mercadolibre.com/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: process.env.ML_CLIENT_ID,
        client_secret: process.env.ML_CLIENT_SECRET,
        refresh_token: refresh,
      }),
      { timeout: 20000 }
    )
  );
}

module.exports = { salvarNovoRefreshToken, getBlingAccessToken, getMLAccessToken };
