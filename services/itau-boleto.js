/**
 * services/itau-boleto.js - v6.9.2
 * =============================================
 * Emissao de Boletos via Itau BoleCode API
 * FORMATO OFICIAL Itau (conforme JSON fornecido pelo banco)
 * FIX: CNPJ incluso no campo tipo_pessoa do pagador
 * FIX: Nosso numero com timestamp (nunca repete apos restart)
 * =============================================
 */
const { getAccessToken, invalidateToken } = require('./itau-auth');
const { callBolecode, callBolecodeGet, callBolecodePut, callGetAt, callCashManagementPatch } = require('./itau-api');
const config = require('../config');

/**
 * Gera nosso numero com 8 digitos usando timestamp (nunca repete)
 * Evita 422 "id de boleto ja existente" apos restart do Render
 */
function gerarNossoNumero(numeroPedido) {
  var ts = Date.now();
  var rnd = Math.floor(Math.random() * 10);
  var num = String(ts * 10 + rnd);
  var seq = num.substring(num.length - 8);
  console.log('[BOLETO] Nosso Numero gerado (timestamp):', seq);
  return seq;
}

/**
 * Converte valor para formato Itau (15 digitos, centavos)
 * Ex: 287.10 -> "000000000028710"
 */
function formatarValorItau(valor) {
  const num = Math.round(parseFloat(valor) * 100);
  return String(num).padStart(15, '0');
}

/**
 * Retorna data atual no formato YYYY-MM-DD (horario de Brasilia UTC-3)
 * Render usa UTC; Itau valida no horario do Brasil.
 * Se UTC ja virou o dia seguinte, subtrai 3h para ficar em Brasilia.
 */
function getDataHoje() {
  var d = new Date(Date.now() - 3 * 3600000); // UTC-3 (Brasilia)
  var ano = d.getUTCFullYear();
  var mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  var dia = String(d.getUTCDate()).padStart(2, '0');
  console.log('[BOLETO] Data emissao (Brasilia):', ano + '-' + mes + '-' + dia);
  return ano + '-' + mes + '-' + dia;
}

/**
 * Calcula data de vencimento (+dias a partir de hoje, horario Brasilia)
 */
function calcularDataVencimento(dias) {
  var d = new Date(Date.now() - 3 * 3600000); // UTC-3 (Brasilia)
  d.setUTCDate(d.getUTCDate() + dias);
  var ano = d.getUTCFullYear();
  var mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  var dia = String(d.getUTCDate()).padStart(2, '0');
  return ano + '-' + mes + '-' + dia;
}

/**
 * AJL 02/12/2026: Data limite de pagamento = vencimento + 12 meses.
 * Regra valendo para boletos emitidos a partir de hoje (boletos antigos
 * permanecem como estao). 'YYYY-MM-DD' em, 'YYYY-MM-DD' out.
 * 29/02 em ano de vencimento vira 01/03 do ano seguinte (normalizacao JS).
 */
function calcularDataLimitePagamento(dataVencimentoStr) {
  var m = String(dataVencimentoStr).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dataVencimentoStr; // formato inesperado: nao quebra emissao
  var d = new Date(Date.UTC(parseInt(m[1], 10) + 1, parseInt(m[2], 10) - 1, parseInt(m[3], 10), 12));
  var ano = d.getUTCFullYear();
  var mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  var dia = String(d.getUTCDate()).padStart(2, '0');
  return ano + '-' + mes + '-' + dia;
}

/**
 * Monta payload no formato OFICIAL BoleCode Itau
 * Conforme JSON fornecido pelo banco em 26/05/2026
 */
function montaPayloadBolecode(dadosBoleto) {
  const idBeneficiario = config.banco.idBeneficiario || '776400223389';
  const codigoCarteira = config.banco.codigoCarteira || '109';
  const nossoNumero = dadosBoleto.nossoNumero || gerarNossoNumero(dadosBoleto.numeroPedido);

  // Data vencimento (se no passado, ajusta +30 dias)
  let dataVencimento = dadosBoleto.dataVencimento || calcularDataVencimento(30);
  if (dadosBoleto.dataVencimento) {
    const v = new Date(dadosBoleto.dataVencimento + 'T12:00:00');
    const hj = new Date();
    hj.setHours(0, 0, 0, 0);
    if (v <= hj) {
      console.log('[BOLETO] Data vencimento no passado, ajustando +30 dias');
      dataVencimento = calcularDataVencimento(30);
    }
  }

  // Etapa: Simulacao (homologacao/teste) ou Efetivacao (producao).
  // AJL 28/11/2026: env ITAU_ETAPA_BOLETO permite trocar sem deploy
  // durante a homologacao da credencial nova (Simulacao -> Efetivacao).
  const etapa = dadosBoleto.etapa || config.itau.etapaBoleto || 'Efetivacao';

  // Determina tipo pessoa (F ou J) baseado no CPF/CNPJ
  const cpfCnpjRaw = dadosBoleto.cpfCnpjPagador || '';
  const cpfCnpj = String(cpfCnpjRaw).replace(/\D/g, '');
  const tipoPessoa = cpfCnpj.length <= 11 ? 'F' : 'J';
  const campoPessoa = tipoPessoa === 'F' ? 'numero_cadastro_pessoa_fisica' : 'numero_cadastro_nacional_pessoa_juridica';

  // Monta objeto tipo_pessoa com codigo + numero cadastro (CPF ou CNPJ)
  const tipoPessoaObj = {
    codigo_tipo_pessoa: tipoPessoa
  };
  tipoPessoaObj[campoPessoa] = cpfCnpj;

  // AJL 21/10/2026: numeroPedido chega sem o prefixo NF-e (ex: '72642' ou '72642-01/03').
  // texto_seu_numero (Itaú, max 10): pega '72642-01' do formato parcelado; senão trunc.
  var mSN = String(dadosBoleto.numeroPedido || '').match(/^(\d+)-(\d{2})\/(\d{2})$/);
  var textoSeuNumero = mSN ? (mSN[1] + '-' + mSN[2]) : String(dadosBoleto.numeroPedido || '000001');

  const payload = {
    etapa_processo_boleto: etapa,
    beneficiario: {
      id_beneficiario: idBeneficiario
    },
    dado_boleto: {
      descricao_instrumento_cobranca: 'boleto_pix',
      tipo_boleto: 'a vista',
      texto_seu_numero: textoSeuNumero.substring(0, 10),
      codigo_carteira: dadosBoleto.codigoCarteira || codigoCarteira,
      codigo_especie: '01',
      data_emissao: getDataHoje(),
      valor_abatimento: '00000000000000000',
      pagador: {
        pessoa: {
          nome_pessoa: dadosBoleto.nomePagador || '',
          tipo_pessoa: tipoPessoaObj
        },
        endereco: {
          nome_logradouro: dadosBoleto.logradouro || 'Rua Nao Informada',
          nome_bairro: dadosBoleto.bairro || 'Nao Informado',
          nome_cidade: dadosBoleto.cidade || 'Nao Informado',
          sigla_UF: dadosBoleto.estado || 'SP',
          numero_CEP: String(dadosBoleto.cep || '00000000').replace(/\D/g, '')
        }
      },
      dados_individuais_boleto: [
        {
          numero_nosso_numero: nossoNumero,
          data_vencimento: dataVencimento,
          texto_uso_beneficiario: String(dadosBoleto.numeroPedido || '000001').substring(0, 25),
          valor_titulo: formatarValorItau(dadosBoleto.valor),
          texto_seu_numero: textoSeuNumero.substring(0, 10),
          // AJL 02/12/2026: limite = vencimento + 12 meses (antes: igual ao vencimento)
          data_limite_pagamento: calcularDataLimitePagamento(dataVencimento)
        }
      ]
    },
    dados_qrcode: {
      chave: config.itau.pixChave || dadosBoleto.chavePix || ''
    }
  };

  return payload;
}

/**
 * Emite um boleto via BoleCode API
 */
async function emitirBoleto(dadosBoleto) {
  console.log('[BOLETO] Iniciando emissao de boleto...');
  console.log('[BOLETO] Valor:', dadosBoleto.valor);
  console.log('[BOLETO] CPF/CNPJ pagador:', dadosBoleto.cpfCnpjPagador);
  console.log('[BOLETO] Pedido:', dadosBoleto.numeroPedido || 'N/A');

  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    console.error('[BOLETO] Falha ao obter token:', err.message);
    throw new Error('Falha na autenticacao Itau: ' + err.message);
  }

  const payload = montaPayloadBolecode(dadosBoleto);
  console.log('[BOLETO] Emitindo boleto no Itau... etapa:', payload.etapa_processo_boleto);
  console.log('[BOLETO] Payload BoleCode:', JSON.stringify(payload, null, 2));

  try {
    const response = await callBolecode(accessToken, '/boletos_pix', payload);
    console.log('[BOLETO] Boleto emitido com sucesso!');
    console.log('[BOLETO] Resposta:', JSON.stringify(response, null, 2));
    return { sucesso: true, dados: response };
  } catch (error) {
    if (error.message && (error.message.includes('401') || error.message.includes('403'))) {
      console.log('[BOLETO] Token pode ter expirado, invalidando cache...');
      invalidateToken();
      try {
        accessToken = await getAccessToken();
        const response = await callBolecode(accessToken, '/boletos_pix', payload);
        console.log('[BOLETO] Boleto emitido com sucesso na 2a tentativa!');
        return { sucesso: true, dados: response };
      } catch (retryError) {
        console.error('[BOLETO] Falha na 2a tentativa:', retryError.message);
        throw retryError;
      }
    }
    console.error('[BOLETO] Erro ao processar pagamento:', error.message);
    throw error;
  }
}

async function consultarBoleto(txid) {
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    throw new Error('Falha na autenticacao Itau: ' + err.message);
  }
  try {
    const { callBolecode } = require('./itau-api');
    const response = await callBolecode(accessToken, '/boletos_pix/' + txid, {});
    return { sucesso: true, dados: response };
  } catch (error) {
    throw error;
  }
}

/**
 * Parse forma_pagamento string into installment plan
 * Retorna: { tipo: 'boleto'|'cartao'|'entrega'|'desconhecido', parcelas: [{ numero, dias, valor_pct }] }
 * Exemplos:
 *   "BOLETO 14/28/42"       -> 3 boletos (14, 28, 42 dias)
 *   "1 + 30 BOLETO"         -> 1 boleto (30 dias)
 *   "1 + boleto 30/60"      -> 2 boletos (30, 60 dias)
 *   "1+ 03 BOLETOS"         -> 3 boletos (30, 60, 90 dias)
 *   "BOLETO 10X"            -> 10 boletos (30d intervalo)
 *   "BOL 15/30/45/60/75/90"  -> 6 boletos (15,30,45,60,75,90 dias)
 *   "1+28/42/56/70"          -> 4 boletos (28,42,56,70 dias)
 *   "BOLETO 07DD"           -> 1 boleto (7 dias)
 */
function parseFormaPagamento(forma) {
  if (!forma) return { tipo: 'desconhecido', parcelas: [] };
  var upper = String(forma).toUpperCase().trim();

  // Detectar tipo de pagamento
  var isBoleto = upper.indexOf('BOLETO') >= 0 || upper.indexOf('BOL ') >= 0;
  var isCartao = upper.indexOf('AMEX') >= 0 || upper.indexOf('MASTER') >= 0 ||
                 upper.indexOf('CART') >= 0 || upper.indexOf('CREDIT') >= 0;
  var isEntrega = upper.indexOf('ENTREGA') >= 0 && !isBoleto;
  var hasSlash = upper.indexOf('/') >= 0;

  // Formas nao-boleto
  if (isEntrega && !hasSlash) return { tipo: 'entrega', parcelas: [] };
  if (isCartao && !isBoleto) return { tipo: 'cartao', parcelas: [] };

  // Pagamento misto (BOLETO + DIN + C.CRED etc) -> emitir 1 boleto
  if (isBoleto && (upper.indexOf('DIN') >= 0 || upper.indexOf('C.CRED') >= 0 || upper.indexOf('C.CARD') >= 0)) {
    return { tipo: 'boleto', parcelas: [{ numero: 1, dias: 30, valor_pct: 100 }] };
  }

  // Formas com "N+" prefixo (entrada + parcelas)
  var clean = upper.replace(/^\d+\s*\+\s*/, '');

  // Parser de dias via "/" (ex: "14/28/42", "30/60", "15/30/45")
  if (hasSlash) {
    var parts = clean.split('/');
    var days = [];
    for (var i = 0; i < parts.length; i++) {
      var nums = parts[i].match(/\d+/g);
      if (nums) days.push(parseInt(nums[nums.length - 1]));
    }
    if (days.length >= 1) {
      return {
        tipo: 'boleto',
        parcelas: days.map(function(d, i) {
          return { numero: i + 1, dias: d, valor_pct: 100 / days.length };
        })
      };
    }
  }

  // Limpar texto restante
  clean = clean.replace(/BOLETO/g, '').replace(/BOL/g, '').replace(/DD/g, '').replace(/\bD\b/g, '').trim();

  // Padrao contador: "N BOLETOS", "NX", "N VEZES"
  var countMatch = clean.match(/(\d+)\s*(?:BOLETOS|X\b|VEZES)/);
  if (countMatch) {
    var n = parseInt(countMatch[1]);
    if (n > 0) {
      var parcelas = [];
      for (var i = 0; i < n; i++) {
        parcelas.push({ numero: i + 1, dias: (i + 1) * 30, valor_pct: 100 / n });
      }
      return { tipo: 'boleto', parcelas: parcelas };
    }
  }

  // Dia unico (ex: "30 BOLETO", "07DD", "21D")
  var singleMatch = clean.match(/(\d+)/);
  if (singleMatch) {
    var d = parseInt(singleMatch[1]);
    if (d > 0 && d <= 365) {
      return { tipo: 'boleto', parcelas: [{ numero: 1, dias: d, valor_pct: 100 }] };
    }
  }

  // Padrao boleto padrao: 1 boleto 30 dias
  if (isBoleto) return { tipo: 'boleto', parcelas: [{ numero: 1, dias: 30, valor_pct: 100 }] };

  return { tipo: 'desconhecido', parcelas: [] };
}

/**
 * DAC modulo 10 (padrao FEBRABAN/Itau): pesos 2,1 alternados da direita
 * p/ esquerda, soma dos digitos dos produtos, DAC = complemento a 10.
 * AJL 28/11: conferido contra o codigo de barras oficial da NF 74548
 * (nn 78668645 -> DAC 1 ✓, impresso pelo proprio banco no campo livre).
 */
function dacMod10(str) {
  var soma = 0;
  var peso = 2;
  for (var i = str.length - 1; i >= 0; i--) {
    var p = parseInt(str[i], 10) * peso;
    soma += p > 9 ? p - 9 : p;
    peso = peso === 2 ? 1 : 2;
  }
  return String((10 - (soma % 10)) % 10);
}

/**
 * Cancela um boleto no BoleCode Itau
 * Endpoint: PUT /boletos_pix/cancelamento
 * @param {string} nossoNumero - Nosso numero do boleto a cancelar
 * @param {string} [beneficiaryId] - ID do beneficiario (usa config como default)
 */
async function cancelarBoleto(nossoNumero, beneficiaryId) {
  console.log('[BOLETO] Cancelando boleto nosso_numero:', nossoNumero);
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    console.error('[BOLETO] Falha ao obter token para cancelamento:', err.message);
    throw new Error('Falha na autenticacao Itau: ' + err.message);
  }

  // === METODO 1: Cash Management API (PATCH /boletos/{idBoleto}/baixa) ===
  // === AJL 28/11: idBoleto OFICIAL = 23 ou 31 chars. Evolucao dos testes
  // reais (NF 74548, NN 78668645):
  //   1) 22 chars (ag4+conta7+cart3+nn8) -> 400 "Tamanho ... 23 ou 31";
  //   2) candidatos com conta "0223389" (zero errado) -> 400 "Conjunto
  //      agencia/conta/DAC invalido" — o banco PARSEA o id e valida ag/conta.
  // A conta certa esta no id_beneficiario oficial 776400223389 =
  // ag(4) + conta(7) + DAC(1) = "7764" + "0022338" + "9".
  // Composicao que fecha 23 E 31: idBoleto = id_beneficiario(12) +
  // nosso numero(8|16) + carteira(3) -> 23 com nn 8, 31 com nn 16 (doc).
  var agencia = (config.banco.agencia || '7764').padStart(4, '0');
  var contaRaw = (config.banco.conta || '22338-9').replace(/-/g, ''); // "223389"
  var dac = contaRaw.length > 5 ? contaRaw.slice(-1) : '9'; // Ultimo digito e o DAC
  var benId = agencia + contaRaw.slice(0, -1).padStart(7, '0') + dac; // "776400223389" (12)
  var codConta = contaRaw.slice(0, -1).padStart(7, '0') + dac; // "00223389" (conta 7 + DAC)
  var carteira = (config.banco.codigoCarteira || '109').padStart(3, '0');
  var nn = String(nossoNumero).padStart(8, '0');
  var dacNN = dacMod10(nn);
  // Candidatos: estruturas validas de 23 (12+3+8 / 12+8+3) e fallback.
  var candidatosIdBoleto = [
    benId + carteira + nn,                    // benId+cart+nn = 23 (31 c/ nn16)
    benId + nn + carteira,                    // benId+nn+cart = 23
    carteira + nn + dacNN + agencia + contaRaw.slice(0, -1).padStart(7, '0'), // fallback barcode c/ conta certa
  ].filter(function(s) { return s.length === 23 || s.length === 31; });
  console.log('[BOLETO] idBoleto candidatos (23):', candidatosIdBoleto.join(' / '), '(dacNN=' + dacNN + ' ag=' + agencia + ' conta=' + codConta + ' cart=' + carteira + ' nn=' + nn + ')');

  var erroMetodo1 = '';
  var baixaPayload = {
    motivo_baixa: 'CANCELAMENTO',
  };
  for (var c = 0; c < candidatosIdBoleto.length; c++) {
    var idCand = candidatosIdBoleto[c];
    try {
      var response = await callCashManagementPatch(accessToken, '/boletos/' + idCand + '/baixa', baixaPayload);
      console.log('[BOLETO] Cancelamento (CashMgmt PATCH) OK com idBoleto:', idCand, JSON.stringify(response));
      return { sucesso: true, dados: response, metodo: 'cash_management_patch', idBoleto: idCand };
    } catch (cmError) {
      // Agrega TODOS os erros de candidatos (nao sobrescrever) p/ ver no chatter
      erroMetodo1 += (erroMetodo1 ? ' | ' : '') + 'idBoleto ' + idCand + ' -> ' + cmError.message;
      console.warn('[BOLETO] Cash Management PATCH falhou:', erroMetodo1);
      // 401/403 = auth/escopo, independe do formato -> para. Qualquer outro
      // (400 tamanho, 404 nao encontrado...) -> testa a proxima composicao.
      if (cmError.message && (cmError.message.indexOf('401') >= 0 || cmError.message.indexOf('403') >= 0)) break;
      continue;
    }
  }
  console.log('[BOLETO] Tentando metodo alternativo (BoleCode PUT /cancelamento)...');

  // === METODO 2 (fallback): BoleCode PUT /boletos_pix/cancelamento ===
  var payload = {
    beneficiario: {
      id_beneficiario: beneficiaryId || config.banco.idBeneficiario || '776400223389',
    },
    codigo_carteira: config.banco.codigoCarteira || '109',
    nosso_numero: String(nossoNumero),
  };

  console.log('[BOLETO] Payload cancelamento (fallback):', JSON.stringify(payload));

  try {
    var response = await callBolecodePut(accessToken, '/boletos_pix/cancelamento', payload);
    console.log('[BOLETO] Cancelamento (BoleCode PUT) OK:', JSON.stringify(response));
    return { sucesso: true, dados: response, metodo: 'bolecode_put' };
  } catch (error) {
    if (error.message && (error.message.includes('401') || error.message.includes('403'))) {
      console.log('[BOLETO] Token pode ter expirado, invalidando cache...');
      invalidateToken();
      try {
        accessToken = await getAccessToken();
        var response = await callBolecodePut(accessToken, '/boletos_pix/cancelamento', payload);
        console.log('[BOLETO] Cancelamento na 2a tentativa:', JSON.stringify(response));
        return { sucesso: true, dados: response, metodo: 'bolecode_put_retry' };
      } catch (retryError) {
        console.error('[BOLETO] Falha na 2a tentativa de cancelamento:', retryError.message);
        // AJL 28/11: reporta os DOIS metodos p/ diagnostico no chatter
        throw new Error('[1] CashMgmt PATCH api.itau.com.br: ' + erroMetodo1 + ' | [2] BoleCode PUT: ' + retryError.message);
      }
    }
    console.error('[BOLETO] Erro ao cancelar boleto:', error.message);
    // AJL 28/11: reporta os DOIS metodos p/ diagnostico no chatter
    throw new Error('[1] CashMgmt PATCH api.itau.com.br: ' + erroMetodo1 + ' | [2] BoleCode PUT: ' + error.message);
  }
}

/**
 * Consulta boleto por nosso_numero no BoleCode Itau
 * Quando o middleware reinicia (Render sleep), a memoria e zerada.
 * Esta funcao consulta o Itaú diretamente para recuperar os dados do boleto.
 * === AJL 28/11/2026: endpoint OFICIAL da colecao Bolecode (Postman) ===
 *   GET https://secure.api.cloud.itau.com.br/boletoscash/v2/boletos
 *       ?id_beneficiario=..&codigo_carteira=..&nosso_numero=..&view=specific
 * O caminho antigo (/boletos_pix?beneficiario=..) no secure.api.itau dava 404.
 * Fallback mantido p/ transicao.
 */
async function consultarBoletoPorNossoNumero(nossoNumero, beneficiaryId) {
  console.log('[BOLETO] Consultando boleto por nosso_numero:', nossoNumero);
  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    throw new Error('Falha na autenticacao Itau: ' + err.message);
  }
  var idBenef = beneficiaryId || config.banco.idBeneficiario || '776400223389';
  var carteira = (config.banco.codigoCarteira || '109').padStart(3, '0');
  var nn = String(nossoNumero);

  // 1) OFICIAL: boletoscash v2 (host proprio)
  try {
    var endpoint = '/boletos?id_beneficiario=' + idBenef + '&codigo_carteira=' + carteira +
      '&nosso_numero=' + nn + '&view=specific';
    var response = await callGetAt(accessToken, endpoint, config.itau.boletosConsultaBaseUrl);
    console.log('[BOLETO] Boleto encontrado (boletoscash v2):', JSON.stringify(response).substring(0, 500));
    return { sucesso: true, dados: response, metodo: 'boletoscash_v2' };
  } catch (error) {
    console.warn('[BOLETO] boletoscash v2 falhou:', error.message, '— tentando caminho legado');
  }

  // 2) LEGADO: GET antigo no base da emissao (transicao)
  try {
    var endpointOld = '/boletos_pix?beneficiario=' + idBenef + '&nosso_numero=' + nn;
    var response = await callBolecodeGet(accessToken, endpointOld);
    console.log('[BOLETO] Boleto encontrado (legado):', JSON.stringify(response).substring(0, 500));
    return { sucesso: true, dados: response, metodo: 'legado' };
  } catch (error) {
    console.error('[BOLETO] Erro ao consultar por nosso_numero:', error.message);
    throw error;
  }
}

/**
 * AJL 28/11/2026: extrai situacao_boleto de qualquer forma de resposta
 * (boletoscash v2 e legado podem virar objetos ou listas em niveis difs).
 * Retorna string lowercase ('', 'em_aberto', 'baixado', 'pago', ...).
 */
function extrairSituacaoBoleto(dados) {
  if (!dados) return '';
  var d = (dados.data !== undefined) ? dados.data : dados;
  var pegar = function(obj) {
    if (!obj) return '';
    if (obj.dado_boleto && obj.dado_boleto.situacao_boleto) return String(obj.dado_boleto.situacao_boleto);
    if (obj.situacao_boleto) return String(obj.situacao_boleto);
    return '';
  };
  if (Array.isArray(d)) {
    var primeiroBoleto = d.find(function(x) { return pegar(x); }) || d[0];
    return pegar(primeiroBoleto).toLowerCase();
  }
  return pegar(d).toLowerCase();
}

module.exports = { emitirBoleto, cancelarBoleto, consultarBoleto, consultarBoletoPorNossoNumero, extrairSituacaoBoleto, montaPayloadBolecode, parseFormaPagamento };
