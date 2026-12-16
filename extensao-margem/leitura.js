// Funções puras de leitura da tela (testadas fora do Chrome): achar anúncios, vendas e entender o que foi digitado.
(function (g) {
  const num = t => {   // "R$ 1.234,56" · "55,99" · "55.99" · "1.234"
    let s = String(t ?? '').replace(/[^\d.,]/g, ''); if (!/\d/.test(s)) return null;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
    const n = parseFloat(s); return isNaN(n) ? null : n;
  };
  // números de anúncio num texto/atributo: MLB123…, MLB-123…  (texto solto: "#1234567890")
  const idsAnuncio = (t, solto) => {
    const L = [...String(t || '').matchAll(/\bMLB-?(\d{8,12})(?!\d)/g)].map(m => 'MLB' + m[1]);
    if (solto) for (const m of String(t || '').matchAll(/#\s?(\d{8,11})(?!\d)/g)) L.push('MLB' + m[1]);
    return [...new Set(L)];
  };
  const idsVenda = t => [...new Set([...String(t || '').matchAll(/(?<!\d)(20000\d{11})(?!\d)/g)].map(m => m[1]))];

  // { elemento -> id } de tudo que identifica um anúncio/venda na tela
  function marcas(raiz, modo) {
    const M = new Map(), por = (el, L) => { if (L.length === 1 && !M.has(el)) M.set(el, L[0]); };
    if (modo === 'vendas') for (const a of raiz.querySelectorAll('a[href*="/vendas/"]')) por(a, idsVenda((a.getAttribute('href') || '').split('?')[0]));
    const w = raiz.ownerDocument ? raiz.ownerDocument.createTreeWalker(raiz, 4) : raiz.createTreeWalker(raiz.body, 4);
    for (let n; (n = w.nextNode());) {
      const p = n.parentElement; if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(p.tagName) || n.data.length > 300) continue;
      // "Sincronizado com #123…": é o anúncio irmão (mesmo estoque), não um anúncio desta linha
      if (modo !== 'vendas') { const ctx = (p.textContent || '') + ' ' + (n.previousSibling?.textContent || '') + ' ' + (p.previousElementSibling?.textContent || ''); if (ctx.length < 200 && /sincroniza/i.test(ctx)) continue; }
      por(p, modo === 'vendas' ? idsVenda(n.data) : idsAnuncio(n.data, true));
      // "#" e o número em pedaços separados: olha o elemento de cima
      if (modo !== 'vendas' && /^\s*\d{8,11}\s*$/.test(n.data) && /#/.test((p.textContent || '').slice(0, 30) + (p.parentElement?.textContent || '').slice(0, 30))) por(p, ['MLB' + n.data.trim()]);
    }
    if (modo !== 'vendas') for (const e of raiz.querySelectorAll('a[href*="MLB"],[id*="MLB"],[data-id*="MLB"],[data-item-id*="MLB"],[data-testid*="MLB"],input[value*="MLB"],input[name*="MLB"]'))
      for (const at of ['data-item-id', 'data-id', 'id', 'value', 'name', 'data-testid', 'href']) { const L = idsAnuncio((e.getAttribute(at) || '').split('?')[0]); if (L.length === 1) { por(e, L); break; } }
    return M;
  }
  // linha de cada id: o maior bloco em volta da marca que só fala desse id
  function linhas(raiz, modo) {
    const M = marcas(raiz, modo), conj = new Map();
    for (const [el, id] of M) for (let x = el; x; x = x.parentElement) { let s = conj.get(x); if (!s) conj.set(x, s = new Set()); s.add(id); }
    const out = new Map(), total = new Set(M.values()).size, corpo = raiz.body || raiz;
    for (const [el, id] of M) {
      if (out.has(id)) continue;
      let x = el;
      for (let k = 0; x.parentElement && x.parentElement !== corpo && !/^(MAIN|BODY|HTML)$/.test(x.parentElement.tagName) && conj.get(x.parentElement).size === 1; k++) {
        if (total === 1 && k >= 6) break;   // um anúncio só na tela: não sobe até a página inteira
        x = x.parentElement;
      }
      out.set(id, x);
    }
    return out;
  }
  // campo digitado: é % de desconto ou preço?
  function tipoCampo(inp) {
    const perto = []; let x = inp;
    for (let i = 0; i < 4 && x; i++, x = x.parentElement) perto.push((x.getAttribute?.('aria-label') || '') + ' ' + (x.getAttribute?.('placeholder') || '') + ' ' + (x.getAttribute?.('name') || '') + ' ' + (x.querySelectorAll && x.querySelectorAll('input').length > 1 ? '' : (x.textContent || '').slice(0, 120)));
    for (const t of perto) {
      const pct = /%|percent|porcent|discount/i.test(t), prc = /R\$|pre[cç]o|price|valor/i.test(t);
      if (pct && !prc) return 'pct'; if (prc && !pct) return 'preco';
      if (pct && prc) return /%/.test(t) && !/R\$/.test(t) ? 'pct' : /R\$/.test(t) && !/%/.test(t) ? 'preco' : null;
    }
    return null;
  }
  const ehPreco = t => /^R\$\s?\d{1,3}(\.\d{3})*(,\d{2})?$/.test(String(t || '').replace(/\s+/g, ' ').trim());
  g.MargemLeitura = { num, idsAnuncio, idsVenda, marcas, linhas, tipoCampo, ehPreco };
  if (typeof module !== 'undefined') module.exports = g.MargemLeitura;
})(typeof window !== 'undefined' ? window : globalThis);
