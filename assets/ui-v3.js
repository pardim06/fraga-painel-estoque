// assets/ui-v3.js
//
// Peças visuais compartilhadas do Dashboard e do Painel Comercial:
// formatação, cores fixas por canal, sparkline, meta do mês e os dois
// gráficos do mês (acumulado com crosshair e barras por dia). Todos os
// gráficos são desenhados na largura real do container (texto não estica)
// e redesenhados quando a janela muda de tamanho.

const UI = (() => {
  const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

  function esc(texto) {
    const div = document.createElement('div');
    div.textContent = texto ?? '';
    return div.innerHTML;
  }

  const num = (n, casas = 0) => (n ?? 0).toLocaleString('pt-BR', { maximumFractionDigits: casas, minimumFractionDigits: casas });

  function moeda(v, casas = 0) {
    if (v === null || v === undefined || isNaN(v)) return '—';
    return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: casas, minimumFractionDigits: casas });
  }

  // "R$ 12,4 mil" — pra eixo e rótulo curto, onde o valor exato não cabe.
  function moedaCurta(v) {
    if (v === null || v === undefined) return '—';
    const a = Math.abs(v);
    if (a >= 1e6) return 'R$ ' + num(v / 1e6, 1) + ' mi';
    if (a >= 1e3) return 'R$ ' + num(v / 1e3, a >= 1e5 ? 0 : 1) + ' mil';
    return 'R$ ' + num(v);
  }

  function haQuanto(iso) {
    if (!iso) return '';
    const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 1) return 'agora mesmo';
    if (min < 60) return 'há ' + min + ' min';
    const h = Math.round(min / 60);
    if (h < 24) return 'há ' + h + ' h';
    return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function dataRelativa(dataStr, hojeStr) {
    if (!dataStr) return '';
    const d = new Date(dataStr + 'T12:00:00');
    const h = new Date((hojeStr || new Date().toISOString().slice(0, 10)) + 'T12:00:00');
    const dif = Math.round((h - d) / 86400000);
    if (dif <= 0) return 'hoje';
    if (dif === 1) return 'ontem';
    if (dif < 7) return 'há ' + dif + ' dias';
    return dataStr.slice(8, 10) + '/' + dataStr.slice(5, 7);
  }

  // Variação percentual com sinal; null quando a base é zero (sem como comparar).
  function variacao(atual, base) {
    if (!base) return null;
    return ((atual - base) / base) * 100;
  }

  function tagDelta(pct, sufixo) {
    if (pct === null || pct === undefined || !isFinite(pct)) return '';
    const classe = pct >= 0.5 ? 'ok' : pct <= -0.5 ? 'alert' : '';
    const seta = pct >= 0.5 ? '↑' : pct <= -0.5 ? '↓' : '→';
    return '<span class="tag-delta ' + classe + '">' + seta + ' ' + num(Math.abs(pct), 1) + '%' + (sufixo ? ' ' + sufixo : '') + '</span>';
  }

  // Cor fixa por canal (nunca pela posição no ranking) — validada no
  // fundo escuro, inclusive pra daltonismo. Canal novo cai no cinza.
  const CORES_CANAL = {
    'Mercado Livre': '#22a06b',
    'Nuvemshop': '#3b82f6',
    'Shopee': '#ea6a12',
    'TikTok Shop': '#c84fc0',
  };
  const ORDEM_CANAL = Object.keys(CORES_CANAL);
  const corCanal = (nome) => CORES_CANAL[nome] || '#7f8899';
  const ordenarCanais = (nomes) => [...nomes].sort((a, b) => {
    const ia = ORDEM_CANAL.indexOf(a), ib = ORDEM_CANAL.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });

  function sparkline(valores, cor) {
    const w = 200, h = 34, max = Math.max(...valores, 1);
    if (valores.length < 2) return '';
    const pts = valores.map((v, i) => [(i / (valores.length - 1)) * w, h - 2 - (v / max) * (h - 6)]);
    const linha = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
    return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
      '<path d="' + linha + ' L' + w + ' ' + h + ' L0 ' + h + ' Z" fill="' + cor + '" opacity=".12"/>' +
      '<path d="' + linha + '" fill="none" stroke="' + cor + '" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>';
  }

  // ---- meta do mês (fica no navegador, igual antes) ----
  const META_STORAGE = 'meta_faturamento_mensal';
  function getMeta() { try { return parseFloat(localStorage.getItem(META_STORAGE)) || 0; } catch { return 0; } }
  function pedirMeta(aoSalvar) {
    const atual = getMeta();
    const novo = prompt('Meta de faturamento do mês (R$):', atual > 0 ? atual : '');
    if (novo === null) return;
    const valor = parseFloat(String(novo).replace(/[R$\s.]/g, '').replace(',', '.'));
    if (!isNaN(valor) && valor >= 0) {
      try { localStorage.setItem(META_STORAGE, String(valor)); } catch {}
      aoSalvar && aoSalvar();
    }
  }

  // Bloco "meta": realizado vs meta, com a projeção hachurada e um traço no
  // ponto onde deveria estar hoje se o ritmo fosse linear.
  function blocoMeta(realizado, projecao, diaHoje, diasNoMes) {
    const meta = getMeta();
    if (meta <= 0) {
      return '<div class="meta"><div class="meta-topo"><span>Sem meta definida pro mês</span>' +
        '<button class="btn-link" data-acao="meta">Definir meta</button></div></div>';
    }
    const pctReal = Math.min((realizado / meta) * 100, 100);
    const pctProj = projecao ? Math.min((projecao / meta) * 100, 100) : pctReal;
    const pctRitmo = Math.min((diaHoje / diasNoMes) * 100, 100);
    const noRitmo = pctReal >= pctRitmo - 0.5;
    const falta = Math.max(meta - realizado, 0);
    return '<div class="meta">' +
      '<div class="meta-topo"><span><b>' + num(realizado / meta * 100) + '%</b> da meta de <b>' + moeda(meta) + '</b></span>' +
      '<button class="btn-link" data-acao="meta">Editar</button></div>' +
      '<div class="meta-trilho" title="Traço = onde deveria estar hoje no ritmo da meta">' +
        '<div class="proj" style="width:' + pctProj + '%"></div>' +
        '<div class="cheio' + (noRitmo ? '' : ' atras') + '" style="width:' + pctReal + '%"></div>' +
        '<div class="ritmo" style="left:calc(' + pctRitmo + '% - 1px)"></div>' +
      '</div>' +
      '<div class="card-rodape" style="margin-top:10px">' +
        (falta > 0 ? 'Faltam <b style="color:var(--ink)">' + moeda(falta) + '</b> · ' : 'Meta batida · ') +
        (noRitmo ? 'acima do ritmo pra hoje' : 'abaixo do ritmo pra hoje') +
        (projecao ? ' · projeção ' + (projecao >= meta ? 'bate' : 'não bate') + ' a meta' : '') +
      '</div></div>';
  }

  // ---- escala Y "redonda" (0, 25k, 50k…) ----
  function escalaY(max) {
    if (max <= 0) return { topo: 1, passos: [0, 1] };
    const bruto = max / 4;
    const pot = Math.pow(10, Math.floor(Math.log10(bruto)));
    const passo = [1, 2, 2.5, 5, 10].map((m) => m * pot).find((p) => p >= bruto);
    const topo = Math.ceil(max / passo) * passo;
    const passos = [];
    for (let v = 0; v <= topo + 1e-9; v += passo) passos.push(v);
    return { topo, passos };
  }

  function posicionarTooltip(tip, caixa, x, y) {
    const larg = tip.offsetWidth || 180;
    const lim = caixa.width;
    const xx = Math.min(Math.max(x, larg / 2 + 4), lim - larg / 2 - 4);
    tip.style.left = xx + 'px';
    tip.style.top = y + 'px';
    tip.style.opacity = 1;
  }

  // ---- gráfico acumulado do mês: atual x mês passado (+ projeção) ----
  // cfg: { diasNoMes, diaHoje, atual:[valor por dia], anterior:[valor por dia],
  //        nomeAtual, nomeAnterior, projecao }
  function graficoAcumulado(box, cfg) {
    const desenhar = () => {
      const W = box.clientWidth, H = 250, base = 222, topo = 16, gut = 62, dir = 74;
      const acum = (arr, ate) => { let s = 0; return arr.slice(0, ate).map((v) => (s += v || 0)); };
      const atual = acum(cfg.atual, cfg.diaHoje);
      const anterior = acum(cfg.anterior, Math.min(cfg.anterior.length, cfg.diasNoMes));
      const maxDado = Math.max(...atual, ...anterior, cfg.projecao || 0, 1);
      const { topo: yMax, passos } = escalaY(maxDado);
      const N = cfg.diasNoMes;
      const x = (d) => gut + ((d - 1) / Math.max(N - 1, 1)) * (W - gut - dir);
      const y = (v) => base - (v / yMax) * (base - topo);

      let s = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">' +
        '<defs><linearGradient id="gradAtual" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ea6a12" stop-opacity=".22"/><stop offset="1" stop-color="#ea6a12" stop-opacity="0"/></linearGradient></defs>';
      passos.forEach((v) => {
        s += '<line class="grade" x1="' + gut + '" x2="' + (W - dir + 8) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
          '<text class="eixo" x="' + (gut - 10) + '" y="' + (y(v) + 3.5) + '" text-anchor="end">' + (v ? moedaCurta(v) : 'R$ 0') + '</text>';
      });
      const passoRot = N > 20 ? 5 : N > 10 ? 2 : 1;
      for (let d = 1; d <= N; d++) {
        if (d === 1 || d % passoRot === 0) s += '<text class="eixo" x="' + x(d) + '" y="' + (H - 6) + '" text-anchor="middle">' + d + '</text>';
      }
      const caminho = (arr) => arr.map((v, i) => (i ? 'L' : 'M') + x(i + 1).toFixed(1) + ' ' + y(v).toFixed(1)).join(' ');
      if (anterior.length > 1) s += '<path class="serie anterior" d="' + caminho(anterior) + '"/>';
      if (atual.length > 0) {
        const c = caminho(atual);
        s += '<path class="area" d="' + c + ' L' + x(atual.length) + ' ' + base + ' L' + x(1) + ' ' + base + ' Z"/>';
        s += '<path class="serie atual" d="' + c + '"/>';
        if (cfg.projecao && atual.length < N) {
          s += '<path class="serie projecao" d="M' + x(atual.length) + ' ' + y(atual[atual.length - 1]) + ' L' + x(N) + ' ' + y(cfg.projecao) + '"/>';
          s += '<circle cx="' + x(N) + '" cy="' + y(cfg.projecao) + '" r="3" fill="var(--bg-panel)" stroke="#ea6a12" stroke-width="1.5"/>';
          s += '<text class="rotulo-fim" x="' + (x(N) + 8) + '" y="' + (y(cfg.projecao) + 4) + '">' + moedaCurta(cfg.projecao) + '</text>';
        }
        const ult = atual.length;
        s += '<circle cx="' + x(ult) + '" cy="' + y(atual[ult - 1]) + '" r="4" fill="#ea6a12" stroke="var(--bg-panel)" stroke-width="2"/>';
        if (!(cfg.projecao && ult < N && Math.abs(y(cfg.projecao) - y(atual[ult - 1])) < 14 && x(N) - x(ult) < 60)) {
          s += '<text class="rotulo-fim" x="' + (x(ult) - 6) + '" y="' + (y(atual[ult - 1]) - 12) + '" text-anchor="end">' + moedaCurta(atual[ult - 1]) + '</text>';
        }
      }
      if (anterior.length > 1) {
        const ua = anterior.length;
        s += '<text class="rotulo-fim fraco" x="' + (x(ua) + 8) + '" y="' + (y(anterior[ua - 1]) + 4) + '">' + moedaCurta(anterior[ua - 1]) + '</text>';
      }
      s += '<line class="cruz" id="ga-cruz" x1="0" x2="0" y1="' + topo + '" y2="' + base + '"/>' +
        '<circle class="marca" id="ga-m1" r="4.5" fill="#ea6a12"/><circle class="marca" id="ga-m2" r="4" fill="var(--ink-faint)"/>' +
        '<rect id="ga-alvo" x="' + gut + '" y="0" width="' + (W - gut - dir) + '" height="' + base + '" fill="transparent"/></svg>' +
        '<div class="tooltip" id="ga-tip"></div>';
      box.innerHTML = s;

      const svg = box.querySelector('svg'), tip = box.querySelector('#ga-tip');
      const cruz = box.querySelector('#ga-cruz'), m1 = box.querySelector('#ga-m1'), m2 = box.querySelector('#ga-m2');
      svg.addEventListener('mousemove', (e) => {
        const r = svg.getBoundingClientRect();
        const px = e.clientX - r.left;
        const d = Math.min(N, Math.max(1, Math.round(((px - gut) / (W - gut - dir)) * (N - 1)) + 1));
        cruz.setAttribute('x1', x(d)); cruz.setAttribute('x2', x(d)); cruz.style.opacity = 1;
        const va = atual[d - 1], vp = anterior[d - 1];
        if (va !== undefined) { m1.setAttribute('cx', x(d)); m1.setAttribute('cy', y(va)); m1.style.opacity = 1; } else m1.style.opacity = 0;
        if (vp !== undefined) { m2.setAttribute('cx', x(d)); m2.setAttribute('cy', y(vp)); m2.style.opacity = 1; } else m2.style.opacity = 0;
        let h = '<span class="t">Dia ' + d + ' · acumulado</span>';
        if (va !== undefined) h += '<div class="linha-tt"><span><i style="background:#ea6a12"></i>' + esc(cfg.nomeAtual) + '</span><b>' + moeda(va) + '</b></div>';
        else if (cfg.projecao && d > cfg.diaHoje) {
          const ult = atual[atual.length - 1] || 0;
          const proj = ult + ((cfg.projecao - ult) * (d - atual.length)) / Math.max(N - atual.length, 1);
          h += '<div class="linha-tt"><span><i style="background:#ea6a12; opacity:.6"></i>Projeção</span><b>' + moeda(proj) + '</b></div>';
        }
        if (vp !== undefined) h += '<div class="linha-tt"><span><i class="trac"></i>' + esc(cfg.nomeAnterior) + '</span><b>' + moeda(vp) + '</b></div>';
        if (va !== undefined && vp) {
          const p = variacao(va, vp);
          h += '<div class="linha-tt"><span>Diferença</span><b style="color:' + (p >= 0 ? 'var(--ok)' : 'var(--alert)') + '">' + (p >= 0 ? '+' : '−') + num(Math.abs(p), 1) + '%</b></div>';
        }
        tip.innerHTML = h;
        const yRef = Math.min(va !== undefined ? y(va) : base, vp !== undefined ? y(vp) : base);
        posicionarTooltip(tip, r, x(d), yRef - 6);
      });
      svg.addEventListener('mouseleave', () => { [cruz, m1, m2, tip].forEach((el) => (el.style.opacity = 0)); });
    };
    registrar(box, desenhar);
  }

  // ---- barras por dia: dia do mês atual + "fantasma" do mesmo dia no mês passado ----
  // cfg: { barras:[{rotulo, valor, fantasma, tt, destaque}], nomeAtual, nomeAnterior, formatar }
  function graficoBarrasDia(box, cfg) {
    const desenhar = () => {
      // altura 'auto' = ocupa o espaço que sobrar no card (card em flex coluna)
      const W = box.clientWidth, H = cfg.altura === 'auto' ? Math.max(220, box.clientHeight) : 250, base = H - 28, topo = 16, gut = 62;
      const bs = cfg.barras;
      const fmtV = (v, eixo) => cfg.unidade ? num(v) + (eixo ? '' : ' ' + cfg.unidade) : eixo ? (v ? moedaCurta(v) : 'R$ 0') : moeda(v);
      const maxDado = Math.max(...bs.map((b) => Math.max(b.valor || 0, b.fantasma || 0)), 1);
      const { topo: yMax, passos } = escalaY(maxDado);
      const passo = (W - gut) / bs.length;
      const larg = Math.max(4, Math.min(20, passo * 0.56));
      const y = (v) => base - (v / yMax) * (base - topo);
      let s = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '">';
      passos.forEach((v) => {
        s += '<line class="grade" x1="' + gut + '" x2="' + W + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
          '<text class="eixo" x="' + (gut - 10) + '" y="' + (y(v) + 3.5) + '" text-anchor="end">' + fmtV(v, true) + '</text>';
      });
      const pathBarra = (x, w, alt) => {
        const r = Math.min(4, w / 2, alt);
        return 'M' + x + ' ' + base + ' V' + (base - alt + r) + ' q0 -' + r + ' ' + r + ' -' + r + ' h' + (w - 2 * r) + ' q' + r + ' 0 ' + r + ' ' + r + ' V' + base + ' Z';
      };
      const passoRot = bs.length > 20 ? 5 : bs.length > 10 ? 2 : 1;
      bs.forEach((b, i) => {
        const cx = gut + i * passo + passo / 2;
        if (b.fantasma) {
          const alt = Math.max(2, base - y(b.fantasma));
          s += '<path class="barra fantasma" d="' + pathBarra(cx - larg / 2 - 2, larg + 4, alt) + '"/>';
        }
        if (b.valor) {
          const alt = Math.max(3, base - y(b.valor));
          s += '<path class="barra" data-i="' + i + '" d="' + pathBarra(cx - larg / 2, larg, alt) + '"' + (b.destaque ? ' style="fill:#f59342"' : '') + '/>';
        }
        s += '<rect class="alvo" data-i="' + i + '" x="' + (gut + i * passo) + '" y="0" width="' + passo + '" height="' + base + '" fill="transparent"/>';
        if ((bs.length - 1 - i) % passoRot === 0) {
          s += '<text class="eixo" x="' + cx + '" y="' + (H - 6) + '" text-anchor="middle">' + esc(b.rotulo) + '</text>';
        }
      });
      s += '</svg><div class="tooltip" id="gb-tip"></div>';
      box.innerHTML = s;
      const svg = box.querySelector('svg'), tip = box.querySelector('#gb-tip');
      box.style.minHeight = '';
      svg.addEventListener('mousemove', (e) => {
        const alvo = e.target.closest('[data-i]');
        svg.querySelectorAll('.barra.ativa').forEach((el) => el.classList.remove('ativa'));
        if (!alvo) { tip.style.opacity = 0; return; }
        const i = +alvo.dataset.i, b = bs[i];
        const barra = svg.querySelector('.barra[data-i="' + i + '"]:not(.fantasma)');
        if (barra) barra.classList.add('ativa');
        tip.innerHTML = '<span class="t">' + esc(b.tt) + '</span>' +
          '<div class="linha-tt"><span><i style="background:#ea6a12"></i>' + esc(cfg.nomeAtual) + '</span><b>' + fmtV(b.valor || 0) + '</b></div>' +
          (b.pedidos !== undefined ? '<div class="linha-tt"><span>Pedidos</span><b>' + b.pedidos + '</b></div>' : '') +
          (b.fantasma !== undefined ? '<div class="linha-tt"><span><i style="background:var(--ink-faint); opacity:.5"></i>' + esc(cfg.nomeAnterior) + '</span><b>' + fmtV(b.fantasma || 0) + '</b></div>' : '');
        const r = svg.getBoundingClientRect();
        posicionarTooltip(tip, r, gut + i * passo + passo / 2, y(Math.max(b.valor || 0, b.fantasma || 0)) - 6);
      });
      svg.addEventListener('mouseleave', () => {
        tip.style.opacity = 0;
        svg.querySelectorAll('.barra.ativa').forEach((el) => el.classList.remove('ativa'));
      });
    };
    registrar(box, desenhar);
  }

  // Redesenha os gráficos quando a janela muda de largura (um desenho por
  // container: trocar de aba no mesmo container substitui o anterior).
  const desenhos = new Map();
  function registrar(box, fn) { fn(); desenhos.set(box, fn); }
  function limparGraficos() { desenhos.clear(); }
  let timer;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => desenhos.forEach((fn, box) => { if (box.isConnected) fn(); else desenhos.delete(box); }), 120);
  });

  return {
    MESES, MESES_CURTOS, esc, num, moeda, moedaCurta, haQuanto, dataRelativa, variacao, tagDelta,
    corCanal, ordenarCanais, sparkline, getMeta, pedirMeta, blocoMeta,
    graficoAcumulado, graficoBarrasDia, limparGraficos,
  };
})();
