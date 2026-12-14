// lib/trava-bling.js
//
// Trava pra jobs longos que usam o token do Bling (hoje: lista de compras,
// ~40 min). O refresh_token do Bling gira a cada uso, então dois scripts não
// podem renovar ao mesmo tempo. Antes isso era garantido só pelo grupo de
// concorrência do GitHub (ml-bling-token) — mas o GitHub guarda só UM job
// esperando por grupo, e o verificador de estoque (a cada 5 min, ~5 min de
// duração) sempre chegava depois e tomava o lugar da lista na fila: a lista
// era cancelada antes de começar.
//
// Agora: a lista roda fora do grupo, grava esta trava no Supabase, espera os
// jobs que já estavam rodando terminarem e só então renova o token. Enquanto
// a trava vale, getBlingAccessToken (lib/tokens.js) de qualquer outro script
// encerra o script sem renovar nada. A trava expira sozinha (não fica presa
// se o job morrer no meio).

const axios = require('axios');
const { publicarDados, buscarDadosPublicados } = require('./supabase-publicar');

const CHAVE = 'trava-bling.json';
const meuId = () => process.env.GITHUB_RUN_ID || 'local';

async function travaDeOutro() {
  try {
    const t = await buscarDadosPublicados(CHAVE);
    if (t && t.dono && t.dono !== meuId() && new Date(t.ate).getTime() > Date.now()) return t;
  } catch {
    // sem Supabase não dá pra travar — segue o fluxo normal
  }
  return null;
}

async function pegarTrava(minutos, motivo) {
  await publicarDados(CHAVE, { dono: meuId(), motivo, desde: new Date().toISOString(), ate: new Date(Date.now() + minutos * 60000).toISOString() });
  console.log(`Trava do Bling ativa por até ${minutos} min (${motivo}).`);
}

async function soltarTrava() {
  try {
    const t = await buscarDadosPublicados(CHAVE);
    if (t && t.dono === meuId()) {
      await publicarDados(CHAVE, { dono: null, ate: new Date(0).toISOString() });
      console.log('Trava do Bling liberada.');
    }
  } catch (err) {
    console.log('Aviso: não deu pra liberar a trava do Bling (expira sozinha):', err.message);
  }
}

// Espera os outros jobs que já estavam rodando ANTES da trava terminarem
// (podem ter pegado o token antes dela existir). Os que começam depois veem
// a trava e encerram sozinhos, então não precisa esperar por eles.
async function esperarOutrosJobs(desde, maxMinutos = 20) {
  const token = process.env.GH_PAT, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return;
  const fim = Date.now() + maxMinutos * 60000;
  while (Date.now() < fim) {
    let rodando = [];
    try {
      const { data } = await axios.get(`https://api.github.com/repos/${repo}/actions/runs`, {
        params: { status: 'in_progress', per_page: 50 },
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        timeout: 20000,
      });
      rodando = (data.workflow_runs || []).filter((r) => String(r.id) !== String(process.env.GITHUB_RUN_ID)
        && new Date(r.run_started_at || r.created_at).getTime() < desde);
    } catch (err) {
      console.log('Aviso: não deu pra listar os jobs em andamento:', err.message);
      return;
    }
    if (!rodando.length) return;
    console.log(`Esperando ${rodando.length} job(s) terminar: ${rodando.map((r) => r.name).join(', ')}`);
    await new Promise((r) => setTimeout(r, 20000));
  }
  console.log('Aviso: outros jobs ainda rodando depois da espera máxima — seguindo assim mesmo.');
}

module.exports = { travaDeOutro, pegarTrava, soltarTrava, esperarOutrosJobs };
