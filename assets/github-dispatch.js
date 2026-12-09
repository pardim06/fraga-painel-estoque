// assets/github-dispatch.js
//
// Dispara o workflow de cancelamento de pedidos (.github/workflows/
// cancelamento-pedidos.yml) direto do navegador, via API REST do GitHub —
// mesma ideia do token do Supabase em supabase-auth.js: um token com escopo
// bem estreito, seguro de expor numa página já protegida por senha.
//
// O token abaixo PRECISA ser um fine-grained personal access token
// (https://github.com/settings/personal-access-tokens/new) com:
//   - Repository access: só este repositório (pardim06/fraga-painel-estoque)
//   - Permissions: Actions = Read and write (nenhuma outra permissão)
// Com esse escopo, se o token vazar, o máximo que dá pra fazer é disparar
// execuções desse workflow — não lê código, não lê outros secrets, não
// altera nada no repositório.
const GITHUB_DISPATCH_TOKEN = 'COLE_AQUI_O_FINE_GRAINED_TOKEN';

const REPO_OWNER = 'pardim06';
const REPO_NAME = 'fraga-painel-estoque';
const WORKFLOW_FILE = 'cancelamento-pedidos.yml';
const REF = 'master';

// inputs: objeto plano { acao, ativo, modo_simulacao, prazo_pix_min, ... } —
// mesmos nomes dos `inputs:` declarados no workflow. Todos os valores viram
// string (é assim que o workflow_dispatch funciona).
async function dispararWorkflow(inputs) {
  const inputsString = Object.fromEntries(
    Object.entries(inputs).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)])
  );

  const resp = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GITHUB_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: REF, inputs: inputsString }),
    }
  );

  if (!resp.ok) {
    const texto = await resp.text().catch(() => '');
    throw new Error(`Falha ao disparar workflow (${resp.status}): ${texto}`);
  }
}
