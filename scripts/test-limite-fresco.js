/**
 * Unit test v1.2.80 — atualizarLimitesParceiro (services/credix.js)
 * SEM REDE: axios mockado (GET /v2/buyers) + odooExec mockado.
 * 8 checks — espelham o bug do LUCOL (gravado 162.948 vs. real 160.068).
 */
process.env.CREDIX_API_KEY = process.env.CREDIX_API_KEY || 'chave-teste-local';
// mock do axios ANTES de qualquer require do serviço
const chamadasHttp = [];
const mockAxios = function (opts) {
  chamadasHttp.push(opts);
  return Promise.resolve({
    data: {
      data: [{
        id: 'buyer-lucol',
        taxId: '12026980000180',
        name: 'COMERCIAL LUCOL LTDA',
        creditLimitAmountCents: 16294800,
        availableCreditLimitAmountCents: 16006800,
        maxPaymentTermDays: 125,
        eligible: true, onboarded: true, frozen: false,
      }],
    },
  });
};
mockAxios.get = function (url, opts) { chamadasHttp.push({ method: 'GET', url: url }); return Promise.resolve({ data: Buffer.alloc(0) }); };
mockAxios.post = function (url, opts) { chamadasHttp.push({ method: 'POST', url: url }); return Promise.resolve({ data: {} }); };
require.cache[require.resolve('axios')] = { id: 'axios', filename: require.resolve('axios'), loaded: true, exports: mockAxios };

const credix = require('../services/credix');

let ok = 0, falhas = 0;
function check(nome, cond) {
  if (cond) { ok++; console.log('  OK  ' + nome); }
  else { falhas++; console.log('  FALHOU  ' + nome); }
}

function mockOdoo(cfg) {
  // cfg: { parceiros, writeError }
  const eventos = { writes: [], chatters: [], buscas: [] };
  const odooExec = async (model, method, args, kwargs) => {
    if (model === 'res.partner' && method === 'search_read') {
      eventos.buscas.push(args[0]);
      return (cfg.parceiros || []).slice();
    }
    if (model === 'res.partner' && method === 'write') {
      if (cfg.writeError) throw new Error('boom write');
      // convenção Odoo real: write([[ids], vals]) — vals POSICIONAL (quirk BaseAutomation)
      eventos.writes.push({ ids: args[0], vals: args[1], kwargs: kwargs });
      return true;
    }
    if (model === 'res.partner' && method === 'message_post') {
      eventos.chatters.push(kwargs.body);
      return 999;
    }
    throw new Error('chamada inesperada ' + model + '.' + method);
  };
  return { odooExec: odooExec, eventos: eventos };
}

const PARCEIRO_STALE = {
  id: 131644, name: 'COMERCIAL LUCOL LTDA',
  x_credix_available_limit: 162948, // ERRADO = aprovado (bug real)
  x_credix_approved_limit: 162948,
};

(async () => {
  console.log('1) divergência (bug LUCOL) -> write + chatter');
  let m = mockOdoo({ parceiros: [PARCEIRO_STALE] });
  let r = await credix.atualizarLimitesParceiro(m.odooExec, '12026980000180', 'criação do pedido CrediPay x');
  check('atualizado=true', r.atualizado === true);
  check('mudou=1', r.mudou === 1);
  check('1 write com os 4 campos de limite', m.eventos.writes.length === 1
    && m.eventos.writes[0].ids.length === 1 && m.eventos.writes[0].ids[0] === 131644
    && m.eventos.writes[0].vals.x_credix_available_limit === 160068
    && m.eventos.writes[0].vals.x_credix_approved_limit === 162948
    && m.eventos.writes[0].vals.x_limite_disponivel_consulta === 160068
    && m.eventos.writes[0].vals.x_studio_limite_de_credito_consulta_cliente === 160068);
  check('chatter nota com antes/depois', m.eventos.chatters.length === 1
    && m.eventos.chatters[0].indexOf('160.068,00') !== -1
    && m.eventos.chatters[0].indexOf('162.948,00') !== -1
    && m.eventos.chatters[0].indexOf('criação do pedido') !== -1);
  check('busca por vat com/sem máscara', m.eventos.buscas.length === 1
    && m.eventos.buscas[0] && JSON.stringify(m.eventos.buscas[0]).indexOf('12026980000180') !== -1
    && JSON.stringify(m.eventos.buscas[0]).indexOf('12.026.980/0001-80') !== -1);

  console.log('2) idempotência (valores já conferem) -> sem write, sem chatter');
  m = mockOdoo({ parceiros: [{ id: 131644, name: 'LUCOL', x_credix_available_limit: 160068, x_credix_approved_limit: 162948 }] });
  r = await credix.atualizarLimitesParceiro(m.odooExec, '12026980000180', 'webhook order.captured');
  check('mudou=0', r.mudou === 0 && r.atualizado === true);
  check('nenhum write', m.eventos.writes.length === 0);
  check('nenhum chatter', m.eventos.chatters.length === 0);

  console.log('3) CNPJ inválido -> nada');
  m = mockOdoo({});
  r = await credix.atualizarLimitesParceiro(m.odooExec, '123', 'x');
  check('sem write e motivo CNPJ', m.eventos.writes.length === 0 && r.atualizado === false);

  console.log('4) erro no write -> não lança, atualizado=false');
  m = mockOdoo({ parceiros: [PARCEIRO_STALE], writeError: true });
  r = await credix.atualizarLimitesParceiro(m.odooExec, '12026980000180', 'x');
  check('não lança e atualizado=false', r.atualizado === false && r.motivo === 'boom write');

  console.log('5) partner_id ausente em /cancelar (vat vazio) -> nada gravado');
  m = mockOdoo({});
  r = await credix.atualizarLimitesParceiro(m.odooExec, '', 'cancelamento');
  check('sem write', m.eventos.writes.length === 0 && r.atualizado === false);

  console.log('6) STAGING -> nada gravado (regra v1.2.71)');
  const origBase = process.env.CREDIX_BASE_URL;
  process.env.CREDIX_BASE_URL = 'https://api.pre.credix.finance';
  delete require.cache[require.resolve('../services/credix')];
  delete require.cache[require.resolve('../config')];
  const credixStaging = require('../services/credix');
  m = mockOdoo({ parceiros: [PARCEIRO_STALE] });
  r = await credixStaging.atualizarLimitesParceiro(m.odooExec, '12026980000180', 'x');
  check('staging não grava', m.eventos.writes.length === 0 && m.eventos.chatters.length === 0
    && r.atualizado === false && /STAGING/.test(r.motivo));
  process.env.CREDIX_BASE_URL = origBase;

  console.log('7) 2 parceiros com o mesmo CNPJ -> 1 write p/ ambos + 2 chatters');
  m = mockOdoo({ parceiros: [PARCEIRO_STALE, { id: 131645, name: 'LUCOL contato', x_credix_available_limit: 0, x_credix_approved_limit: 0 }] });
  r = await credix.atualizarLimitesParceiro(m.odooExec, '12.026.980/0001-80', 'teste');
  check('write com 2 ids', r.mudou === 2 && m.eventos.writes[0].ids.length === 2);
  check('2 chatters', m.eventos.chatters.length === 2);

  console.log('8) valores monetários: centavos -> reais (16294800 -> 162948)');
  check('limite_aprovado 162948', r.resumo.limite_aprovado === 162948);
  check('limite_disponivel 160068', r.resumo.limite_disponivel === 160068);
  check('prazo 125', r.resumo.prazo_dias === 125);

  console.log('\n=== RESULTADO: ' + ok + ' OK, ' + falhas + ' FALHAS ===');
  process.exit(falhas ? 1 : 0);
})().catch(e => { console.error('ERRO FATAL:', e); process.exit(1); });
