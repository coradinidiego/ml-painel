/**
 * Balanço patrimonial por mês (aba da Apuração). Primeira versão: valores lançados à mão por empresa e conta,
 * fechando no último dia do mês. Depois: estoque a custo e valores a receber dos marketplaces preenchidos sozinhos.
 *  GET  /balanco?mes=AAAA-MM            valores do mês e do mês anterior (para a variação)
 *  POST /balanco { mes, empresa, conta, valor|null }   grava (valor null apaga)
 */
const fs = require('fs'), path = require('path'), DATA = require('./dados');
const ARQ = path.join(DATA, 'balanco.json');
const ler = () => { try { return JSON.parse(fs.readFileSync(ARQ)); } catch (e) { return { meses: {} }; } };
const gravar = d => { fs.mkdirSync(path.dirname(ARQ), { recursive: true }); fs.writeFileSync(ARQ, JSON.stringify(d)); };
const CONTAS = {
  ativo: ['Caixa e bancos', 'A receber dos marketplaces', 'Estoque a custo', 'Estoque no Full a custo', 'Outros ativos'],
  passivo: ['Fornecedores a pagar', 'Empréstimos e financiamentos', 'Impostos a pagar', 'Cartões de crédito', 'Outras dívidas'],
};
const EMPS = ['zagodini', 'mae', 'lufe'];
const mesAnt = m => { const [a, b] = m.split('-').map(Number); const d = new Date(a, b - 2, 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
module.exports = function (app) {
  app.get('/balanco', (req, res) => {
    const m = String(req.query.mes || ''); if (!/^\d{4}-\d{2}$/.test(m)) return res.status(400).json({ erro: 'mês' });
    const d = ler(); res.json({ contas: CONTAS, empresas: EMPS, mes: m, valores: d.meses[m] || {}, anterior: d.meses[mesAnt(m)] || {}, mesAnterior: mesAnt(m) });
  });
  app.post('/balanco', require('express').json(), (req, res) => {
    if (require('./auth').ativo() && !req.usuario?.admin) return res.status(403).json({ erro: 'só admin' });
    const b = req.body || {}, m = String(b.mes || '');
    if (!/^\d{4}-\d{2}$/.test(m) || !EMPS.includes(b.empresa) || ![...CONTAS.ativo, ...CONTAS.passivo].includes(b.conta)) return res.status(400).json({ erro: 'mês, empresa e conta' });
    const d = ler(), M = d.meses[m] ||= {}, E = M[b.empresa] ||= {};
    const v = b.valor === null || b.valor === '' ? null : Number(String(b.valor).replace(/\./g, '').replace(',', '.'));
    if (v === null) delete E[b.conta]; else if (isNaN(v)) return res.status(400).json({ erro: 'valor' }); else E[b.conta] = Math.round(v * 100) / 100;
    gravar(d); res.json({ ok: true });
  });
};
