// Desenha a margem nas telas do ML. Só leitura: não clica, não preenche e não salva nada no Mercado Livre.
(function () {
  const L = window.MargemLeitura, TAG = 'margem-ml-caixa';
  const modoTela = () => /\/vendas/.test(location.pathname) ? 'vendas' : 'promos';
  const cfg = { promos: true, vendas: true };
  const dados = { promos: new Map(), vendas: new Map() }, pedindo = new Set(), abertas = new Set();
  let erroGeral = null, ultimoId = null;
  const R = v => v == null ? '—' : (v < 0 ? '−' : '') + 'R$ ' + Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const P = v => v == null ? '—' : v.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
  const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const cor = p => p == null ? 'x' : p < 5 ? 'r' : p < 10 ? 'a' : p < 15 ? 'v' : 'V';   // as mesmas cores da Precificação do painel
  const dia = d => d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }) : '';
  const api = (rota, corpo) => new Promise(ok => { try { chrome.runtime.sendMessage({ tipo: 'api', rota, corpo }, r => ok(chrome.runtime.lastError ? { erro: 'recarregue a página (a extensão foi atualizada)' } : r || { erro: 'sem resposta' })); } catch (e) { ok({ erro: 'recarregue a página (a extensão foi atualizada)' }); } });

  const CSS = `:host{all:initial;display:block!important;flex:1 0 100%;grid-column:1/-1;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1f2733}
  *{box-sizing:border-box}.c{margin:6px 12px 10px;padding:8px 12px;background:#f7f9fc;border:1px solid #d9e0ea;border-radius:8px}
  .l{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}.m{font-weight:700;padding:2px 8px;border-radius:6px;white-space:nowrap}
  .r{background:#fde4e4;color:#a91b1b}.a{background:#fff2c4;color:#765300}.v{background:#dcf5dd;color:#1f6b2a}.V{background:#1f7a36;color:#fff}.x{background:#e8ebf0;color:#4d5765}
  .s{color:#5b6675;font-size:12px}button{font:inherit;font-size:12px;border:1px solid #c5cfdd;background:#fff;color:#1f2733;border-radius:6px;padding:3px 9px;cursor:pointer}button:hover{background:#eef3fa}
  .t{overflow-x:auto;margin-top:8px}table{border-collapse:collapse;width:100%;font-size:12.5px}th{font-weight:600;color:#5b6675;text-align:left;padding:4px 8px}td{padding:5px 8px;border-top:1px solid #e3e8f0}.n{text-align:right;white-space:nowrap}
  input{font:inherit;width:84px;padding:3px 6px;border:1px solid #c5cfdd;border-radius:6px;background:#fff;color:#1f2733}`;
  const selo = m => !m ? '' : m.erro ? `<span class="m x">${esc(m.erro)}</span>` : `<span class="m ${cor(m.pct)}" title="${esc(conta(m))}">${P(m.pct)} · ${R(m.lucro)}</span>`;
  // conta da margem, uma parcela por linha (aparece ao passar o mouse)
  const conta = m => [`Preço ${R(m.preco ?? m.receita)}`, `− custo ${R(m.custo)}`, `− tarifa ${R(m.tarifa)}`, `− frete ${R(m.frete)}`, `− imposto ${R(m.imposto)}`, `− insumos ${R(m.embalagem)}`, m.rebate ? `+ rebate ML ${R(m.rebate)}` : '', `= ${R(m.lucro)} (${P(m.pct)})`].filter(Boolean).join('\n');

  function htmlAnuncio(d, id) {
    if (!d) return '<span class="s">Calculando margem…</span>';
    if (d.erro) return `<span class="s">Margem: ${esc(d.erro)}</span>`;
    const ab = abertas.has(id);
    let h = `<div class="l"><span>Hoje ${R(d.precoAtual)}</span>${selo(d.atual)}${d.ativa ? `<span class="s">em “${esc(d.ativa.nome)}”</span>` : '<span class="s">sem promoção ativa</span>'}
      ${d.ganhar?.ptw ? `<span class="s">ganha o catálogo a ${R(d.ganhar.ptw)}</span>${selo(d.ganhar.m)}` : ''}
      ${d.opcoes?.length ? `<button data-a="abrir" aria-expanded="${ab}">${ab ? 'Esconder' : 'Ver'} promoções (${d.opcoes.length})</button>` : ''}<button data-a="atualizar">Atualizar</button></div>`;
    if (ab) h += `<div class="t"><table><tr><th>Promoção</th><th>Situação</th><th class="n">Preço</th><th class="n">Desconto</th><th class="n">ML paga</th><th>Margem</th><th>Período</th></tr>${d.opcoes.map(o => {
      const ch = o.original || d.cheio;
      return `<tr><td>${esc(o.nome)}${o.tipoNome && o.tipoNome !== o.nome ? `<div class="s">${esc(o.tipoNome)}</div>` : ''}</td><td>${esc(o.situacao)}</td><td class="n">${R(o.preco)}${o.livre && o.faixa ? `<div class="s">${R(o.faixa[0])} a ${R(o.faixa[1])}</div>` : ''}</td><td class="n">${ch > 0 ? P((1 - o.preco / ch) * 100) : '—'}</td><td class="n">${o.rebate ? R(o.rebate) : '—'}</td><td>${selo(o.m)}${o.catalogo ? `<div class="s">${esc(o.catalogo)} o catálogo</div>` : ''}</td><td class="s">${dia(o.inicio)}${o.fim ? ' a ' + dia(o.fim) : ''}</td></tr>`; }).join('')}</table></div>
      <div class="l" style="margin-top:8px"><label>Simular desconto <input data-a="pct" inputmode="decimal" placeholder="%"></label><label>ou preço <input data-a="preco" inputmode="decimal" placeholder="R$"></label><span data-a="sim"></span></div>
      <div class="s" style="margin-top:6px">Preço cheio ${R(d.cheio)} · ${esc(d.empresa)} · ${esc(d.sku)}${d.em ? ' · calculado ' + new Date(d.em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''}</div>`;
    return h;
  }
  function htmlVenda(d) {
    if (!d) return '<span class="s">Calculando margem…</span>';
    if (d.erro) return `<span class="s">Margem: ${esc(d.erro)}</span>`;
    if (d.cancelada) return '<span class="s">Venda cancelada ou devolvida: sem margem</span>';
    return `<div class="l"><span class="m ${cor(d.pct)}">${d.lucro == null ? 'sem custo no ERP' : P(d.pct) + ' · ' + R(d.lucro)}</span><span class="s">Venda ${R(d.receita)} − custo ${d.lucro == null ? '?' : R(d.custo)} − tarifa ${R(d.tarifa)} − frete ${R(d.frete)} − imposto ${R(d.imposto)} − insumos ${R(d.embalagem)}${d.rebate ? ' + rebate ' + R(d.rebate) : ''}</span></div>${d.avisos?.length ? `<div class="s" style="margin-top:4px">Atenção: ${esc(d.avisos.join(' · '))}</div>` : ''}`;
  }

  function caixa(linha, id, modo) {
    const tr = linha.tagName === 'TR' || linha.tagName === 'TBODY';
    const alvo = linha.tagName === 'TBODY' ? linha.lastElementChild || linha : linha;
    let fora = alvo.nextElementSibling; fora = fora?.dataset?.margemMl === id ? fora : null;
    if (!fora) {
      fora = document.createElement(tr ? 'tr' : linha.tagName === 'LI' ? 'li' : 'div'); fora.dataset.margemMl = id; if (!tr) fora.style.cssText = 'list-style:none;width:100%';
      let dentro = fora; if (tr) { dentro = document.createElement('td'); dentro.colSpan = 50; dentro.style.padding = '0'; fora.append(dentro); }
      const h = document.createElement(TAG); dentro.append(h); const s = h.attachShadow({ mode: 'open' }); s.innerHTML = `<style>${CSS}</style><div class="c"></div>`;
      s.addEventListener('click', async ev => {
        ev.stopPropagation(); const a = ev.target.closest?.('button')?.dataset.a;
        if (a === 'abrir') { abertas.has(id) ? abertas.delete(id) : abertas.add(id); h._v = null; desenhar(); }
        if (a === 'atualizar') { dados.promos.delete(id); h._v = null; desenhar(); const r = await api('/ext/promos', { ids: [id], atualizar: true }); dados.promos.set(id, r.erro ? r : r.itens?.[id]); desenhar(); }
      });
      let tm, vez = 0;
      s.addEventListener('input', ev => {
        ev.stopPropagation(); const a = ev.target.dataset.a, d = dados.promos.get(id), v = L.num(ev.target.value), sim = s.querySelector('[data-a=sim]'); clearTimeout(tm); const n = ++vez;
        const outro = s.querySelector(a === 'pct' ? '[data-a=preco]' : '[data-a=pct]'); if (outro) outro.value = '';
        const preco = a === 'pct' ? (d?.cheio && v != null && v < 100 ? d.cheio * (1 - v / 100) : null) : v; if (!(preco > 0)) { sim.innerHTML = ''; return; }
        sim.innerHTML = '<span class="s">calculando…</span>';
        tm = setTimeout(async () => { const r = await api('/ext/margem', { id, preco }); if (n === vez) sim.innerHTML = r.erro ? `<span class="s">${esc(r.erro)}</span>` : `${R(r.preco)} ${selo(r.m)} <span class="s">sem rebate</span>`; }, 350);
      });
      alvo.after(fora);
    }
    const h = fora.querySelector(TAG), d = dados[modo].get(id), v = JSON.stringify(d) + abertas.has(id) + modo;
    if (h._v !== v) { h._v = v; h.shadowRoot.querySelector('.c').innerHTML = modo === 'vendas' ? htmlVenda(d) : htmlAnuncio(d, id); }
    return fora;
  }

  // ── margem na coluna "Você recebe" de cada promoção (como no Mercado Turbo), calculada no "Preço final" da mesma linha ──
  const TAGP = 'margem-ml-preco', margemPreco = new Map(), pedindoP = new Set();
  // estilo igual ao do Mercado Turbo: embaixo do "Preço final", traço, margem em R$ grande e o % embaixo
  const CSSP = `:host{all:initial;display:block!important;margin:6px 0 2px;font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#333}
  .t{width:64px;border-top:1px solid #d0d4da;margin:0 0 5px}.l{font-size:16px;font-weight:700}.p{font-size:12px;font-weight:600;margin-top:1px}
  .n{font-size:9.5px;color:#8a8f98;margin-top:4px;max-width:120px;line-height:1.25}.r{color:#d2302c}.a{color:#b07a00}.v{color:#3a9b45}.V{color:#1d7a33}.x{color:#8a8f98;font-weight:400;font-size:12px}
  .k{font-size:11px;font-weight:700;margin-top:5px}.kg{color:#1d7a33}.kp{color:#b4501c}
  .b{font-size:10.5px;line-height:1.3;padding:3px 6px;border-radius:5px;margin:0 0 5px;display:inline-block;white-space:nowrap}.b .s{font-size:10px;opacity:.85}.b .r,.b .a,.b .v,.b .V{font-weight:700}.bg{background:#dcf5dd;color:#1d6b2a}.bp{background:#fff0e0;color:#8a4210}`;
  function titulo(re) {   // posição de um título de coluna na tela
    const w = document.createTreeWalker(document.body, 4);
    for (let n; (n = w.nextNode());) if (re.test(n.data)) { const r = n.parentElement?.getBoundingClientRect(); if (r && r.width) return r; }
    return null;
  }
  function precosNaColuna(raiz, col) {   // elementos "R$ 48,97" embaixo de um título de coluna
    const out = new Set(), w = document.createTreeWalker(raiz, 4);
    for (let n; (n = w.nextNode());) {
      if (!/\d,\d{2}/.test(n.data) || n.parentElement?.closest(TAGP + ',' + TAG + ',[data-margem-ml]')) continue;
      let e = n.parentElement; for (let k = 0; k < 3 && e && !L.ehPreco(e.textContent); k++) e = e.parentElement;
      if (!e || !L.ehPreco(e.textContent)) continue;
      const r = e.getBoundingClientRect(), cx = r.left + r.width / 2; if (!r.width || cx < col.left - 30 || cx > col.right + 30) continue;
      out.add(e);
    }
    return [...out];
  }
  // devolve os ids de anúncio que ganharam selo; o resto fica com a caixa
  // elementos de preço "R$ 48,97" (o menor elemento com só o preço), fora das nossas marcas
  function folhasPreco(raiz) {
    // o ML às vezes quebra o preço em pedaços (R$ | 36 | , | 19): olha o texto do elemento inteiro
    const out = [];
    for (const e of raiz.querySelectorAll('*')) {
      if (e.closest(TAGP + ',' + TAG + ',' + TAGV + ',[data-margem-ml]') || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|INPUT|SELECT|OPTION)$/.test(e.tagName)) continue;
      const t = e.textContent; if (!t || t.length > 40 || !L.ehPreco(t)) continue;
      if ([...e.children].some(c => L.ehPreco(c.textContent))) continue;   // fica com o menor elemento que tem o preço todo
      if (e.closest('s,del') || getComputedStyle(e).textDecorationLine.includes('line-through')) continue;   // preço riscado
      out.push(e);
    }
    return out;
  }
  // devolve os ids de anúncio que ganharam selo; o resto fica com a caixa
  // elementos de preço "R$ 48,97" (o menor elemento com só o preço), fora das nossas marcas
  // devolve os ids de anúncio que ganharam selo; o resto fica com a caixa
  // Cada linha de promoção tem 3 preços, nesta ordem: Desconto, Preço final, Você recebe.
  // (os títulos das colunas não ficam alinhados com os valores, por isso não dá para usar a posição deles)
  function selosPromos(vivos) {
    const feitos = new Set();
    if (!titulo(/^\s*Voc[eê] recebe\s*$/i)) return feitos;
    const folhas = folhasPreco(document.body); if (!folhas.length) return feitos;
    const M = L.marcas(document, 'promos');
    // números de anúncio de dentro das listas de promoções (botões Alterar/Melhorar/Participar) não são o anúncio da linha
    const MA = new Map([...M].filter(([el]) => !el.closest('[class*="promotion-list"],[class*="promotion-box"]')));
    const temMarca = x => { for (const [el] of MA) if (x.contains(el)) return true; return false; };
    const linhas = new Map(), primeira = new Set();
    // tela de promoções do ML: cada linha (e a "Nova proposta") tem colunas com classe ...column__1 (promoção), __2 (desconto), __3 (preço final), __4 (você recebe)
    for (const c3 of document.querySelectorAll('[class*="promotion-box__column__3"]')) {
      const fin = folhas.find(p => c3.contains(p)); if (!fin) continue;
      linhas.set(c3.parentElement, [null, fin]);
    }
    for (const [row, ps] of linhas) {
      const fin = ps[1];
      let id = null;
      // números de anúncio dentro da lista de promoções (links da "Nova proposta" etc.) não são o anúncio da linha
      for (let x = row; x && x !== document.body; x = x.parentElement) { const s = new Set(); for (const [el, i] of MA) if (x.contains(el)) s.add(i); if (s.size === 1) { id = [...s][0]; break; } if (s.size > 1) break; }
      if (!id) continue;
      feitos.add(id);
      const preco = L.num(fin.textContent), d = dados.promos.get(id);
      let m, cat = '', topo = '';
      if (!d) m = { carregando: true }; else if (d.erro) m = { erro: d.erro };
      else {
        const txt = [...row.children].find(c => /column__1\b/.test(c.className))?.innerText || row.innerText || '', ops = d.opcoes || [];
        const o = ops.filter(o => o.nome && txt.includes(o.nome)).sort((a, b) => b.nome.length - a.nome.length)[0] || ops.find(o => Math.abs(o.preco - preco) < 0.005);
        if (o && Math.abs(o.preco - preco) < 0.005 && o.m) m = o.m;
        else if (!o && d.atual && Math.abs((d.precoAtual || 0) - preco) < 0.005) m = d.atual;
        else { const chave = id + '|' + preco + '|' + (o?.rebate || 0); m = margemPreco.get(chave) || { carregando: true };
          if (!margemPreco.has(chave) && !pedindoP.has(chave)) { pedindoP.add(chave); api('/ext/margem', { id, preco, rebate: o?.rebate || 0 }).then(r => { margemPreco.set(chave, r.erro ? { erro: r.erro } : r.m); pedindoP.delete(chave); desenhar(); }); } }
        // catálogo: o que acontece com o catálogo neste preço
        const C = d.catalogo;
        const st = o && Math.abs(o.preco - preco) < 0.005 && o.catalogo ? o.catalogo
          : C?.status === 'competing' && C.ptw ? (preco <= C.ptw + 0.001 ? 'passa a ganhar' : 'continua perdendo') : C?.status === 'winning' ? 'continua ganhando' : '';
        const curto = { 'passa a ganhar': 'ganha o catálogo', 'continua ganhando': 'segue ganhando', 'continua perdendo': 'perde o catálogo', 'pode perder': 'pode perder' }[st] || st;
        if (st) cat = `<div class="k ${/ganh/.test(st) && !/perder/.test(st) ? 'kg' : 'kp'}">🏆 ${esc(curto)}</div>`;
        // na primeira linha do anúncio: situação do catálogo e o preço para ganhar
        if (C && !primeira.has(id)) {
          primeira.add(id);
          if (C.status === 'winning') topo = '<div class="b bg">🏆 Ganhando o catálogo</div>';
          else if (d.ganhar?.ptw) topo = `<div class="b bp" title="${esc(d.ganhar.via ? `Para ganhar: entrar em “${d.ganhar.via.nome}” a ${R(d.ganhar.via.preco)}` : 'Nenhuma promoção disponível chega nesse preço')}">🏆 Ganha a <b>${R(d.ganhar.ptw)}</b>${d.ganhar.m ? ` <span class="${cor(d.ganhar.m.pct)}">${P(d.ganhar.m.pct)}</span>` : ''}${d.ganhar.via ? `<br><span class="s">via ${esc(d.ganhar.via.nome)}</span>` : '<br><span class="s">nenhuma promo chega</span>'}</div>`;
          else topo = '<div class="b bp">🏆 Perdendo o catálogo</div>';
        }
      }
      // fica logo depois do "Preço final" da linha (como no Mercado Turbo)
      let h = fin.nextElementSibling?.localName === TAGP ? fin.nextElementSibling : null;
      if (!h) { h = document.createElement(TAGP); h.attachShadow({ mode: 'open' }); fin.after(h); }
      const v = JSON.stringify(m) + cat + topo; if (h._v !== v) { h._v = v;
        h.shadowRoot.innerHTML = `<style>${CSSP}</style><div class="t"></div>` + topo + (m.carregando ? '<div class="x">margem…</div>'
          : m.erro ? `<div class="x" title="${esc(m.erro)}">sem margem</div>`
          : `<div title="${esc(conta(m))}"><div class="l ${cor(m.pct)}">${R(m.lucro)}</div><div class="p ${cor(m.pct)}">( ${P(m.pct)} )</div></div><div class="n">* Margem de contribuição com o custo do painel</div>`) + cat; }
      vivos.add(h);
    }
    return feitos;
  }

  // ── vendas: margem logo abaixo do preço do item, como no Mercado Turbo ──
  const TAGV = 'margem-ml-venda';
  const CSSV = `:host{all:initial;display:block!important;margin:2px 0;font:12px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#333}
  .l{font-size:13px;font-weight:700}.p{font-size:11px;font-weight:600}.n{font-size:10px;color:#6b7280;font-weight:600}.r{color:#d2302c}.a{color:#b07a00}.v{color:#3a9b45}.V{color:#1d7a33}.x{color:#8a8f98;font-weight:400}`;
  function selosVendas(ach, vivos) {
    const feitos = new Set();
    for (const [id, linha] of ach) {
      if (!linha) continue;
      const pr = folhasPreco(linha)[0]; if (!pr) continue;
      feitos.add(id);
      const d = dados.vendas.get(id);
      let h = pr.nextElementSibling?.localName === TAGV ? pr.nextElementSibling : null;
      if (!h) { h = document.createElement(TAGV); h.attachShadow({ mode: 'open' }); pr.after(h); }
      const v = JSON.stringify(d); if (h._v !== v) { h._v = v;
        const conta = d && !d.erro && !d.cancelada ? [`Venda ${R(d.receita)}`, `− custo ${d.lucro == null ? '?' : R(d.custo)}`, `− tarifa ${R(d.tarifa)}`, `− frete ${R(d.frete)}`, `− imposto ${R(d.imposto)}`, `− insumos ${R(d.embalagem)}`, d.rebate ? `+ rebate ML ${R(d.rebate)}` : '', `= ${R(d.lucro)} (${P(d.pct)})`, d.avisos?.length ? 'Atenção: ' + d.avisos.join(' · ') : ''].filter(Boolean).join('\n') : '';
        h.shadowRoot.innerHTML = `<style>${CSSV}</style>` + (!d ? '<div class="x">margem…</div>' : d.erro ? `<div class="x">${esc(d.erro)}</div>` : d.cancelada ? '<div class="x">cancelada/devolvida</div>'
          : d.lucro == null ? '<div class="x">sem custo no ERP</div>'
          : `<div title="${esc(conta)}"><span class="l ${cor(d.pct)}">${R(d.lucro)}</span> <span class="p ${cor(d.pct)}">(${P(d.pct)})</span></div><div class="n">Margem de Contribuição</div>`); }
      vivos.add(h);
    }
    return feitos;
  }

  let faixaErro;
  function avisoGeral() {
    if (!erroGeral) { faixaErro?.remove(); faixaErro = null; return; }
    if (!faixaErro) { faixaErro = document.createElement(TAG); faixaErro.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483646;width:340px'; faixaErro.attachShadow({ mode: 'open' }); document.documentElement.append(faixaErro); }
    faixaErro.shadowRoot.innerHTML = `<style>${CSS}a{color:#1357b5}</style><div class="c">${erroGeral === 'login' ? 'Para ver a margem, <a href="https://zagodini-gestao.up.railway.app/painel.html" target="_blank">entre no painel</a> neste Chrome e recarregue esta página.' : 'Margem ML: ' + esc(erroGeral)}</div>`;
  }

  let obs;
  function desenhar() {
    const modo = modoTela(); obs?.disconnect();
    try {
      const ach = cfg[modo] ? L.linhas(document, modo) : new Map(), vivas = new Set(), vivosP = new Set();
      const feitos = modo === 'promos' && cfg.promos ? selosPromos(vivosP) : modo === 'vendas' && cfg.vendas ? selosVendas(ach, vivosP) : new Set();
      for (const id of feitos) if (!ach.has(id)) ach.set(id, null);
      for (const [id, linha] of ach) if (!feitos.has(id) && linha) vivas.add(caixa(linha, id, modo));
      document.querySelectorAll('[data-margem-ml]').forEach(n => { if (!vivas.has(n)) n.remove(); });
      document.querySelectorAll(TAGP + ',' + TAGV).forEach(n => { if (!vivosP.has(n)) n.remove(); });
      buscar(modo, [...ach.keys()].filter(id => !dados[modo].has(id) && !pedindo.has(id)));
    } finally { obs?.observe(document.body, { childList: true, subtree: true, characterData: true }); }
  }
  async function buscar(modo, ids) {
    if (!ids.length || erroGeral === 'login') return;
    ids.forEach(i => pedindo.add(i));
    for (let i = 0; i < ids.length; i += 10) {   // de 10 em 10: as primeiras linhas aparecem logo
      const parte = ids.slice(i, i + 10), r = await api(modo === 'vendas' ? '/ext/vendas' : '/ext/promos', { ids: parte });
      if (r.erro) { erroGeral = r.erro; for (const id of ids.slice(i)) { dados[modo].set(id, { erro: r.erro === 'login' ? 'entre no painel' : r.erro }); pedindo.delete(id); } break; }
      erroGeral = null; const M = r.itens || r.vendas || {};
      for (const id of parte) { dados[modo].set(id, M[id] || { erro: 'sem resposta' }); pedindo.delete(id); }
      desenhar();
    }
    avisoGeral(); desenhar();
  }

  // ── digitou um desconto ou preço nos campos do próprio ML: margem na hora, num aviso ao lado do campo ──
  const bal = document.createElement(TAG); bal.style.cssText = 'position:fixed;z-index:2147483647;display:none!important;max-width:360px'; bal.attachShadow({ mode: 'open' }); document.documentElement.append(bal);
  let balInp = null;
  const balao = (inp, h) => {
    if (!h) { balInp = null; bal.style.setProperty('display', 'none', 'important'); return; }
    balInp = inp;
    bal.shadowRoot.innerHTML = `<style>${CSS}.c{margin:0;background:#fff;box-shadow:0 6px 22px rgba(20,30,50,.22)}</style><div class="c">${h}</div>`;
    bal.style.setProperty('display', 'block', 'important'); const r = inp.getBoundingClientRect(), b = bal.getBoundingClientRect();
    bal.style.left = Math.max(8, Math.min(r.left, innerWidth - b.width - 8)) + 'px'; bal.style.top = (r.bottom + b.height + 14 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - b.height - 6)) + 'px';
  };
  function idDoCampo(inp) {   // anúncio da linha; em janela/painel lateral sem número, o último anúncio em que você clicou
    for (let x = inp; x && x !== document.body; x = x.parentElement) { const s = new Set([...L.marcas(x, 'promos')].filter(([el]) => !el.closest('[class*="promotion-list"],[class*="promotion-box"]')).map(([, i]) => i)); if (s.size === 1) return { id: [...s][0], certo: true }; if (s.size > 1) return null; }
    return ultimoId ? { id: ultimoId, certo: false } : null;
  }
  let tmB, vezB = 0;
  async function digitou(inp) {
    if (modoTela() !== 'promos' || !cfg.promos || inp.tagName !== 'INPUT' || /checkbox|radio|search|date/.test(inp.type)) return;
    const tipo = L.tipoCampo(inp), v = L.num(inp.value), n = ++vezB; clearTimeout(tmB);
    if (!tipo || !(v > 0)) return balao();
    const q = idDoCampo(inp); if (!q) return balao();
    tmB = setTimeout(async () => {
      let d = dados.promos.get(q.id); if (!d) { const r = await api('/ext/promos', { ids: [q.id] }); d = r.itens?.[q.id]; if (d) dados.promos.set(q.id, d); }
      if (!d || d.erro || n !== vezB) return;
      const preco = tipo === 'pct' ? (v < 100 && d.cheio ? d.cheio * (1 - v / 100) : null) : v; if (!(preco > 0)) return balao();
      // rebate: só quando o nome de UMA promoção (com parte paga pelo ML) aparece perto do campo
      let reb = 0; for (let x = inp, k = 0; x && k < 8; x = x.parentElement, k++) { const t = x.innerText || ''; if (t.length > 1500) break; const a = d.opcoes.filter(o => o.nome && t.includes(o.nome)); if (a.length === 1) { reb = a[0].rebate || 0; break; } if (a.length > 1) break; }
      const r = await api('/ext/margem', { id: q.id, preco, rebate: reb }); if (n !== vezB) return;
      balao(inp, r.erro ? esc(r.erro) : `<div class="l"><b>${R(r.preco)}</b>${selo(r.m)}</div><div class="s" style="margin-top:4px">${r.m.erro ? '' : esc(conta(r.m)).replace(/\n/g, '<br>') + '<br>'}${q.certo ? '' : 'Confira o anúncio: '}${esc(d.sku)} · ${esc(d.titulo)}</div>`);
    }, 350);
  }
  document.addEventListener('input', ev => { if (ev.target?.tagName === 'INPUT') digitou(ev.target); }, true);
  document.addEventListener('focusin', ev => { if (ev.target?.tagName === 'INPUT') digitou(ev.target); }, true);
  document.addEventListener('focusout', () => { vezB++; clearTimeout(tmB); balao(); }, true);
  addEventListener('scroll', () => balao(), { capture: true, passive: true });
  // o aviso some quando o campo sai de foco, some da tela (janela fechada) ou ao clicar fora dele
  document.addEventListener('mousedown', ev => { if (balInp && ev.target !== balInp && ev.target !== bal) { vezB++; clearTimeout(tmB); balao(); } }, true);
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && balInp) { vezB++; clearTimeout(tmB); balao(); } }, true);
  setInterval(() => { if (balInp && (!balInp.isConnected || document.activeElement !== balInp || !balInp.getClientRects().length)) { vezB++; clearTimeout(tmB); balao(); } }, 300);
  document.addEventListener('pointerdown', ev => { if (modoTela() !== 'promos') return; for (let x = ev.target; x && x !== document.body; x = x.parentElement) { const s = new Set([...L.marcas(x, 'promos')].filter(([el]) => !el.closest('[class*="promotion-list"],[class*="promotion-box"]')).map(([, i]) => i)); if (s.size === 1) { ultimoId = [...s][0]; return; } if (s.size > 1) return; } }, true);

  // ── diagnóstico para o Claude acertar a leitura da tela: só a estrutura; nomes e textos vão mascarados ──
  function diagnostico() {
    const modo = modoTela(), ach = L.linhas(document, modo), p = [...ach.values()][0];
    const masc = t => t.trim().replace(/\s+/g, ' ').slice(0, 60).replace(/\p{L}+/gu, w => /^(R|de|desconto|preço|final|campanha|participar|alterar|ativa|programada|promoção|venda|MLB|você|recebe|editar|total)$/i.test(w) ? w : 'x'.repeat(Math.min(w.length, 6)));
    const ver = (e, n) => n > 14 || e.dataset?.margemMl || e.localName === TAG ? '' : `${' '.repeat(n)}<${e.localName}${e.className && typeof e.className === 'string' ? ' .' + e.className.trim().split(/\s+/).slice(0, 3).join('.') : ''}${e.localName === 'input' ? ' type=' + e.type : ''}> ${[...e.childNodes].filter(x => x.nodeType === 3 && x.data.trim()).map(x => masc(x.data)).join(' | ')}\n` + [...e.children].slice(0, 25).map(c => ver(c, n + 1)).join('');
    const base = p || document.querySelector('[role=dialog],main') || document.body;
    return `Margem ML ${chrome.runtime.getManifest().version}\n${location.host}${location.pathname.replace(/\d{6,}/g, 'N')}\nmodo ${modo} · achados ${ach.size} · com dados ${dados[modo].size} · erro ${erroGeral || '-'}\npai: ${p?.parentElement?.localName} .${p?.parentElement?.className} display=${p ? getComputedStyle(p.parentElement).display : ''}\n` + ver(base, 0).slice(0, 30000);
  }
  chrome.runtime.onMessage.addListener((m, q, r) => { if (m?.tipo === 'diag') r({ texto: diagnostico() }); if (m?.tipo === 'estado') r({ modo: modoTela(), achados: L.linhas(document, modoTela()).size, erro: erroGeral }); });

  let tmD; const agendar = () => { clearTimeout(tmD); tmD = setTimeout(desenhar, 400); };
  chrome.storage.onChanged.addListener(c => { for (const k of ['promos', 'vendas']) if (c[k]) cfg[k] = c[k].newValue !== false; desenhar(); });
  chrome.storage.local.get(['promos', 'vendas']).then(c => { cfg.promos = c.promos !== false; cfg.vendas = c.vendas !== false; obs = new MutationObserver(agendar); desenhar(); });
})();
