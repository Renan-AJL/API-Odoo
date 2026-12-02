// Teste CFOP DE DEVOLUÇÃO x VENDA (AJL 02/12/2026, v1.2.52-cfop-devolucao)
// Demanda da contadora (via Marcus): devolução de produtos vendidos como CFOP 5.101
// ('Venda de produção do estabelecimento') precisa sair com CFOP 1.201/2.201
// ('Devolução de venda de produção do estabelecimento') — NUNCA 5.101, que é CFOP
// de VENDA. Tabela CONFAZ: 1.201/2.201 = devolução de venda de PRODUÇÃO;
// 1.202/2.202 = devolução de venda de TERCEIROS (usada em 02/12 nas devoluções da
// AP Administradora — vendas originais saíram com 5.102 padrão: CORRETO).
// Mudanças no fluxo (sieg-odoo-emit.js):
//   (a) finNFe=4 para TODAS as famílias de devolução/retorno (regra SEFAZ N_328 —
//       o mesmo erro 328 que derrubou a 5209 com finNFe=1 em 11/11/2026), exceto
//       5902/6902 (modelo autorizado com finNFe=1, intocado) e 5.551 (VENDA de ativo);
//   (b) NFref (x_studio_nfs_referenciadas) também entra na devolução de venda/compra;
//   (c) natOp do caminho padrão SEM prefixo numérico do cadastro ('1.202 - ' fora),
//       incluindo subcódigos ('5.101.01 - ') e códigos sem ponto ('5116 - ').
process.env.NFE_RESP_TEC_CNPJ = '22603750000190';
process.env.NFE_RESP_TEC_CONTATO = 'AJL TI';
process.env.NFE_RESP_TEC_EMAIL = 'ti@ajl.com.br';
process.env.NFE_RESP_TEC_FONE = '4133730076';
process.env.NFE_IBSCBS = 'false';

var fs = require('fs');
var { gerarXmlNFe } = require('../services/sieg-nfe-xml');

var CHAVE_VENDA = '41261222603750000190551000000073761199765431'; // NF original de venda (exemplo 44d)

// Regex do gate finNFe=4 — MESMA expressão do fluxo (sieg-odoo-emit.js v1.2.52)
var RE_DEV = /^(?:[12]2\d{2}|[56]2\d{2}|[56]41[12]|[56]55[67]|[56]916)$/;

// Regex do strip de natOp — MESMA expressão do fluxo
function stripNatOp(nome) {
  return String(nome || '').replace(/^(?:\d\.\d{3}(?:\.\d+)?|\d{4})\s*-\s*/, '').trim() || nome;
}

var falhas = 0;
function check(nome, cond, extra) {
  console.log((cond ? '  OK   ' : '  FALHA') + ' — ' + nome + (extra ? ' | ' + extra : ''));
  if (!cond) falhas++;
}

function baseDados(cfop, natOp, finNFe, nfref) {
  return {
    company: {
      cnpj_cpf: '22603750000190', legal_name: 'AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA',
      name: 'AJL - Matriz', inscr_est: '9069585890',
      street: 'AV JUSCELINO KUBITSCHEK DE OLIVEIRA', number: '7525', street2: 'CIDADE INDUSTRIAL',
      city: 'CURITIBA', state: 'PR', zip: '81350160', city_ibge_code: '4106902',
      state_ibge: '41', crt: '3', phone: '4133730076',
    },
    partner: {
      cnpj_cpf: '13301700000160', xNome: 'AP ADMINISTRADORA DE BENS LTDA',
      legal_name: 'AP ADMINISTRADORA DE BENS LTDA',
      inscr_est: '9070000000', street: 'R EXEMPLO', number: '100',
      street2: 'CENTRO', city: 'CURITIBA', state: 'PR', zip: '80000000',
      city_ibge_code: '4106902', ind_ie_dest: 1,
    },
    order: { name: 'NFe teste', number: '74800', date_order: '2026-12-03T12:00:00Z', note: '', sale_order_number: '' },
    lines: [{
      cProd: '1338', product_name: 'TELHA TP 40 (0,43) IMPORTADA', ncm: '73089000',
      cfop: cfop, uom: 'M2', qty: 231.3, price_unit: 34.9, price_subtotal: 8072.37,
      cst_icms: '41', mod_bc: '3', orig: '0', csosn: '',
      vbc_icms: '0.00', vicms: '0.00', picms: '0.00',
      cst_pis: '01', vbc_pis: '8072.37', ppis: '1.65', vpis: '133.19',
      cst_cofins: '01', vbc_cofins: '8072.37', pcofins: '7.60', vcofins: '613.50',
    }],
    pagamentos: [{ tPag: '90', vPag: '0.00' }],
    duplicatas: [],
    config: { serie: '100', tpAmb: '1', natOp: natOp, mod: '55', modFrete: '9', finNFe: finNFe, nfrefChaves: nfref || '' },
  };
}

// ============ 0) FONTES: regras novas presentes no fluxo ============
console.log('=== FONTE sieg-odoo-emit.js (v1.2.52) ===');
var fonte = fs.readFileSync(require('path').join(__dirname, '../services/sieg-odoo-emit.js'), 'utf8');
check('gate isDevolucaoCfop presente (famílias 1.2xx/2.2xx, 5.2xx/6.2xx, x.411/412, x.556/557, x.916)',
  fonte.includes('var isDevolucaoCfop = /^(?:[12]2\\d{2}|[56]2\\d{2}|[56]41[12]|[56]55[67]|[56]916)$/.test(opTypeCfop)'));
check('kill switch NFE_FINNFE_DEVOLUCAO (rollback sem código)', fonte.includes('NFE_FINNFE_DEVOLUCAO') && fonte.includes("String(process.env.NFE_FINNFE_DEVOLUCAO || '4')"));
check('finNFe=4 setado no gate de devolução', /isDevolucaoCfop\) \{\s*\n[\s\S]{0,600}?emitData\.config\.finNFe = '4'/.test(fonte));
check('NFref da devolução fora do ramo de transferência', fonte.includes("if (isDevolucaoCfop && !isTransferencia && nfrefChavesFatura) {"));
check('natOp caminho padrão usa nome SEM prefixo', fonte.includes("(opTypeNameNatOp || opTypeName || 'Venda de Mercadoria')"));
check('strip de natOp cobre subcódigo e código sem ponto', fonte.includes(String.raw`replace(/^(?:\d\.\d{3}(?:\.\d+)?|\d{4})\s*-\s*/`));
check('5902/6902 preservado FORA do gate (finNFe continua 1)', !RE_DEV.test('5902') && !RE_DEV.test('6902'));

// ============ 1) GATE finNFe=4 por CFOP (todos os tipos AJL) ============
console.log('\n=== GATE finNFe=4 (regex v1.2.52) ===');
var DEV_IN = ['1201', '1202', '2201', '2202', '5201', '5202', '5209', '5210',
  '5411', '5412', '5556', '5557', '5916', '6201', '6202', '6209', '6411', '6556', '6557', '6916'];
var DEV_OUT = ['5101', '5102', '5106', '5116', '5152', '5401', '5405', '5551',
  '5901', '5902', '6902', '5905', '5910', '5915', '5922', '5923', '5933', '5949', '6101', '6102', '6152'];
DEV_IN.forEach(function (c) { check('CFOP ' + c + ' -> DEVOLUÇÃO/RETORNO (finNFe=4)', RE_DEV.test(c)); });
DEV_OUT.forEach(function (c) { check('CFOP ' + c + ' -> NÃO é devolução (finNFe=1)', !RE_DEV.test(c)); });

// ============ 2) natOp SEM prefixo (strip) ============
console.log('\n=== STRIP natOp ===');
check("'1.202 - Devolução de venda de mercadoria...' -> sem prefixo",
  stripNatOp('1.202 - Devolução de venda de mercadoria adquirida ou recebida de terceiros') === 'Devolução de venda de mercadoria adquirida ou recebida de terceiros');
check("'5.101.01 - venda de produção/NOTA AVULSA' -> sem prefixo",
  stripNatOp('5.101.01 - venda de produção/NOTA AVULSA') === 'venda de produção/NOTA AVULSA');
check("'5116 - Venda de produto industrializado...' -> sem prefixo (código sem ponto)",
  stripNatOp('5116 - Venda de produto industrializado ou produzido') === 'Venda de produto industrializado ou produzido');
check("'Sale of goods' -> intocado", stripNatOp('Sale of goods') === 'Sale of goods');
check("'5.209 - DEVOLUÇÃO DE MERCADORIA...' -> sem prefixo (v1.2.29 segue valendo)",
  stripNatOp('5.209 - DEVOLUÇÃO DE MERCADORIA RECEBIDA EM TRANSFERÊNCIA') === 'DEVOLUÇÃO DE MERCADORIA RECEBIDA EM TRANSFERÊNCIA');

// ============ 3) XML devolução de venda de TERCEIROS (1.202 — caso 02/12 AP) ============
console.log('\n=== XML DEVOLUÇÃO DE VENDA 1.202 (mercadoria de terceiros) ===');
var d1202 = baseDados('1202',
  'Devolução de venda de mercadoria adquirida ou recebida de terceiros', '4', CHAVE_VENDA);
var x1202 = gerarXmlNFe(d1202).replace(/\n/g, '');
check('CFOP 1202', x1202.includes('<CFOP>1202</CFOP>'));
check('finNFe 4 (devolução — regra SEFAZ 328)', x1202.includes('<finNFe>4</finNFe>'));
check('natOp SEM prefixo "1.202 - "', x1202.includes('<natOp>Devolução de venda de mercadoria adquirida ou recebida de terceiros</natOp>') && !x1202.includes('<natOp>1.202'));
check('NFref = NF original da venda', x1202.includes('<NFref><refNFe>' + CHAVE_VENDA + '</refNFe></NFref>'));

// ============ 4) XML devolução de venda de PRODUÇÃO (1.201 — demanda da contadora) ============
console.log('\n=== XML DEVOLUÇÃO DE VENDA 1.201 (produção do estabelecimento) ===');
var d1201 = baseDados('1201', 'Devolução de venda de produção do estabelecimento', '4', CHAVE_VENDA);
var x1201 = gerarXmlNFe(d1201).replace(/\n/g, '');
check('CFOP 1201 (devolução de venda de PRODUÇÃO — o par correto do 5.101)', x1201.includes('<CFOP>1201</CFOP>'));
check('finNFe 4', x1201.includes('<finNFe>4</finNFe>'));
check('natOp "Devolução de venda de produção do estabelecimento"', x1201.includes('<natOp>Devolução de venda de produção do estabelecimento</natOp>'));
check('NFref presente', x1201.includes('<NFref><refNFe>' + CHAVE_VENDA + '</refNFe></NFref>'));

// ============ 5) REGRESSÕES: vendas intocadas (finNFe 1) ============
console.log('\n=== REGRESSÕES (venda/5.101/5.551/5902/5905 intocados) ===');
var dvenda = baseDados('5102', 'Venda de Mercadoria', undefined, '');
var xvenda = gerarXmlNFe(dvenda).replace(/\n/g, '');
check('venda 5102: finNFe 1', xvenda.includes('<finNFe>1</finNFe>'));
check('venda 5102: CFOP 5102', xvenda.includes('<CFOP>5102</CFOP>'));
check('venda 5102: SEM NFref', !xvenda.includes('<NFref>'));

var d5101 = baseDados('5101', 'Venda de produção do estabelecimento', undefined, '');
var x5101 = gerarXmlNFe(d5101).replace(/\n/g, '');
check('venda 5.101: finNFe 1 (5.101 é VENDA, nunca devolução)', x5101.includes('<finNFe>1</finNFe>'));
check('venda 5.101: CFOP 5101', x5101.includes('<CFOP>5101</CFOP>'));

var d5551 = baseDados('5551', 'Venda de bem do ativo imobilizado', undefined, '');
var x5551 = gerarXmlNFe(d5551).replace(/\n/g, '');
check('5.551 venda de ativo imobilizado: finNFe 1 (NÃO é devolução)', x5551.includes('<finNFe>1</finNFe>'));

var d5902 = baseDados('5902', 'Devolução de remessa de transferência', undefined, '');
var x5902 = gerarXmlNFe(d5902).replace(/\n/g, '');
check('5902 devolução de transferência: finNFe 1 (modelo autorizado intocado)', x5902.includes('<finNFe>1</finNFe>'));

var d5905 = baseDados('5905', 'Remessa Destinado a Armazenagem', undefined, '');
var x5905 = gerarXmlNFe(d5905).replace(/\n/g, '');
check('5905 armazenagem: finNFe 1', x5905.includes('<finNFe>1</finNFe>'));

fs.writeFileSync('/tmp/nfe_devolucao_1201.xml', gerarXmlNFe(d1201));
console.log('\nXML 1201 salvo em /tmp/nfe_devolucao_1201.xml (validação XSD via python)');
process.exit(falhas ? 1 : 0);
