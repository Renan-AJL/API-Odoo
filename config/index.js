// ====================================================================
// CONFIG UNIFICADO - Itau (Boleto/PIX) + CNP Ja
// ====================================================================
require('dotenv').config();

// --- CNP Ja config (auto-detecao inteligente da URL) ---
const cnpjaApiToken = process.env.CNPJA_API_TOKEN || '';
let cnpjaApiBase = process.env.CNPJA_API_BASE || '';

if (!cnpjaApiBase) {
  cnpjaApiBase = cnpjaApiToken ? 'https://api.cnpja.com' : 'https://open.cnpja.com';
} else if (cnpjaApiBase.includes('open.cnpja.com') && cnpjaApiToken) {
  console.warn('[CONFIG] CNPJA_API_BASE e API publica mas tem token comercial. Corrigindo para api.cnpja.com');
  cnpjaApiBase = 'https://api.cnpja.com';
}

// --- Itau URLs por ambiente ---
const ambiente = process.env.AMBIENTE || 'producao';
const isSandbox = ambiente === 'sandbox';

const config = {
  // --- Geral ---
  port: parseInt(process.env.PORT, 10) || 3000,
  nodeEnv: process.env.NODE_ENV || 'production',
  middlewareApiKey: process.env.MIDDLEWARE_API_KEY || process.env.API_SECRET_KEY || 'change-me-unified-key',
  rateLimitPerMinute: parseInt(process.env.RATE_LIMIT_PER_MINUTE, 10) || 60,
  debug: process.env.DEBUG === 'true',

  // --- Itau (URLs identicas ao itau-odoo original) ---
  // === AJL 28/11/2026 (v1.2.49-itau-v3-gateway): CAUSA RAIZ RESOLVIDA ===
  // Colecao OFICIAL do Itau no Postman (workspace publico red-meteor-871001/
  // itau, colecao "Bolecode") mostra que a familia Bolecode usa TRES hosts:
  //   Emissao : https://secure.api.itau/pix_recebimentos_conciliacoes/v2/boletos_pix
  //   Baixa   : https://api.itau.com.br/cash_management/v2/boletos/{id_boleto}/baixa
  //   Consulta: https://secure.api.cloud.itau.com.br/boletoscash/v2/boletos
  //             ?id_beneficiario=..&codigo_carteira=..&nosso_numero=..&view=specific
  // A middleware usava secure.api.itau para TUDO -> baixa 403 ("rota filter
  // failed") e consulta 404, mesmo com a credencial atual (gerente Itau
  // confirma: cancelamento e parte do Bolecode, sem chave separada).
  itau: {
    clientId: process.env.ITAU_CLIENT_ID || '',
    clientSecret: process.env.ITAU_CLIENT_SECRET || '',
    tokenUrl: process.env.ITAU_TOKEN_URL || process.env.ITAU_TOKEN_PRODUCAO_URL || 'https://sts.itau.com.br/api/oauth/token',
    // EMISSAO: host legado EXATAMENTE como producao usa hoje (nao mexer no
    // caminho do dinheiro). Fallback = gateway novo p/ credencial futura.
    bolecodeBaseUrl: process.env.ITAU_BOLECODE_URL || process.env.ITAU_PRODUCAO_URL || 'https://secure.api.itau/pix_recebimentos_conciliacoes/v2',
    bolecodeBaseUrlFallback: process.env.ITAU_BOLECODE_URL_V3 || (process.env.ITAU_API_BASE_V3 || 'https://api.gateway.itau.com.br') + '/pix_recebimentos_conciliacoes/v2',
    pixBaseUrl: process.env.ITAU_PIX_URL || process.env.ITAU_PIX_BASE_URL || 'https://secure.api.itau/pix_recebimentos/',
    pixBaseUrlFallback: process.env.ITAU_PIX_URL_V3 || (process.env.ITAU_API_BASE_V3 || 'https://api.gateway.itau.com.br') + '/pix_recebimentos/',
    // BAIXA: host OFICIAL da colecao (api.itau.com.br). Fallback = legado.
    cashManagementBaseUrl: process.env.ITAU_CM_URL_V3 || 'https://api.itau.com.br/cash_management/v2',
    cashManagementBaseUrlFallback: process.env.ITAU_CASH_MANAGEMENT_URL || 'https://secure.api.itau/cash_management/v2',
    // CONSULTA: host OFICIAL boletoscash v2.
    boletosConsultaBaseUrl: process.env.ITAU_CONSULTA_URL || 'https://secure.api.cloud.itau.com.br/boletoscash/v2',
    pixChave: process.env.ITAU_PIX_CHAVE || process.env.ITAU_PIX_KEY || '',
    // Etapa do boleto: 'Efetivacao' (producao, registra titulo) ou
    // 'Simulacao' (consome como TESTE, nao registra). Env permite trocar
    // sem deploy durante a homologacao da nova API.
    etapaBoleto: process.env.ITAU_ETAPA_BOLETO || 'Efetivacao',
  },

  banco: {
    agencia: process.env.ITAU_AGENCIA || '7764',
    conta: process.env.ITAU_CONTA || '22338-9',
    idBeneficiario: process.env.ITAU_ID_BENEFICIARIO || '776400223389',
    codigoCarteira: process.env.ITAU_CARTEIRA || '109',
  },

  empresa: {
    cnpj: process.env.EMPRESA_CNPJ || '22603750000190',
    nome: process.env.EMPRESA_NOME || 'AJL FERRO E ACO LTDA',
  },

  // --- AJL 04/11/2026: EMITENTES do grupo (cofre de certificados + DANFE) ---
  // Matriz Curitiba (fluxo de sempre) + Filial Florianópolis (NF de
  // transferência CFOP 6152 ida/retorno entre lojas).
  nfeEmitentes: {
    matriz: {
      id: 'matriz',
      cnpj: '22603750000190',
      nome: 'AJL Curitiba (Matriz)',
      razao: 'AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA',
    },
    florianopolis: {
      id: 'florianopolis',
      cnpj: '22603750000514',
      nome: 'AJL Florianópolis (Filial)',
      razao: 'AJL FERRO E ACO FILIAL FLORIANOPOLIS',
    },
    // AJL 05/11/2026 (v1.2.18) — transferência entre filiais liberada:
    // Ivaiporã e Ponta Grossa entram como emitentes (cert A1 por CNPJ no cofre).
    ivaipora: {
      id: 'ivaipora',
      cnpj: '22603750000271',
      nome: 'AJL Ivaiporã (Filial)',
      razao: 'AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA',
    },
    pontagrossa: {
      id: 'pontagrossa',
      cnpj: '22603750000352',
      nome: 'AJL Ponta Grossa (Filial)',
      razao: 'AJL COMERCIO ATACADISTA DE FERRAGENS E FERRAMENTAS LTDA',
    },
  },

  mtls: {
    cert: process.env.ITAU_CERT_CRT || '',
    key: process.env.ITAU_CERT_KEY || '',
    ca: process.env.ITAU_CERT_CA || '',
  },

  // --- SISPAG (PIX Pagamentos - pagar fornecedores) ---
  sispag: {
    credencial: process.env.ITAU_SISPAG_CREDENCIAL || '',
    clientId: process.env.ITAU_SISPAG_CLIENT_ID || '',
    clientSecret: process.env.ITAU_SISPAG_CLIENT_SECRET || '',
    tokenUrl: process.env.ITAU_SISPAG_TOKEN_URL || 'https://sts.itau.com.br/api/oauth/token',
    // Dados da conta debitada (pagador)
    pagadorTipoConta: process.env.ITAU_SISPAG_TIPO_CONTA || 'CC',
    pagadorAgencia: process.env.ITAU_SISPAG_AGENCIA || process.env.ITAU_AGENCIA || '7764',
    pagadorConta: (process.env.ITAU_SISPAG_CONTA || process.env.ITAU_CONTA || '22338-9').replace(/-/g, ''),
    pagadorTipoPessoa: process.env.ITAU_SISPAG_TIPO_PESSOA || 'J',
    pagadorDocumento: (process.env.ITAU_SISPAG_DOCUMENTO || process.env.EMPRESA_CNPJ || '22603750000190').replace(/\D/g, ''),
    pagadorModuloSispag: process.env.ITAU_SISPAG_MODULO || 'Fornecedores',
  },

  // --- Rede (Cartao de Credito / Checkout) ---
  rede: {
    pv: process.env.REDE_PV || '',
    chaveIntegracao: process.env.REDE_CHAVE_INTEGRACAO || '',
    softDescriptor: process.env.REDE_SOFT_DESCRIPTOR || 'AJL FERRO',
  },

  redeBaseUrl: (function() {
    var amb = process.env.REDE_AMBIENTE || 'producao';
    return amb === 'sandbox'
      ? 'https://sandbox.userede.com.br'
      : 'https://api.userede.com.br';
  })(),

  // redeBaseUrl ja definido acima (api.userede.com.br para producao)

  mockMode: process.env.MOCK_MODE === 'true',

  createMtlsConfig() {
    const hasCert = !!(this.mtls.cert && this.mtls.key);
    if (!hasCert) return { cert: null, key: null, hasMtls: false };
    return { cert: this.mtls.cert, key: this.mtls.key, hasMtls: true };
  },

  // --- Odoo ---
  odoo: {
    enabled: process.env.ODOO_PUSH_ENABLED === 'true',
    url: process.env.ODOO_URL || '',
    db: process.env.ODOO_DB || '',
    user: process.env.ODOO_USERNAME || '',
    password: process.env.ODOO_API_KEY || '',
  },

  // --- TudoEntregue ---
  tudoentregue: {
    baseUrl: (process.env.TE_BASE_URL || 'https://app.tudoentregue.com.br').replace(/\/$/, ''),
    appKey: process.env.TE_APP_KEY || '',
    requesterKey: process.env.TE_REQUESTER_KEY || '',
    pageSize: parseInt(process.env.TE_PAGE_SIZE, 10) || 50,
    pageIntervalMs: parseInt(process.env.TE_PAGE_INTERVAL_MS, 10) || 200,
    maxEmptyPages: parseInt(process.env.TE_MAX_EMPTY_PAGES, 10) || 3,
  },
  isTeConfigured: !!(process.env.TE_APP_KEY && process.env.TE_REQUESTER_KEY),

  // --- SIEG (NF-e / NFS-e) ---
  sieg: {
    clientId: process.env.SIEG_CLIENT_ID || '',
    clientSecret: process.env.SIEG_CLIENT_SECRET || '',
    oauthToken: process.env.SIEG_OAUTH_TOKEN || '',
    apiKey: process.env.SIEG_API_KEY || '',
    callbackUrl: process.env.SIEG_CALLBACK_URL || '',
    tpAmb: process.env.SIEG_TP_AMB || '2', // 1=producao, 2=homologacao
  },
  BASE_URL: process.env.BASE_URL || '',

  // --- CNP Ja ---
  cnpjaApiBase: cnpjaApiBase,
  cnpjaApiToken: cnpjaApiToken,
  cnpjaUsingCommercial: !!cnpjaApiToken,
  cnpjaTimeout: parseInt(process.env.CNPJA_TIMEOUT, 10) || 15000,

  // --- ConsultFlex (Analise de Credito) ---
  consultflex: {
    apiKey: process.env.CONSULTFLEX_API_KEY || '',
    apiUrl: process.env.CONSULTFLEX_API_URL || 'https://api.consultflex.com.br/json/service.aspx',
  },

  // --- CEP Webhook (segredo exclusivo para automacao Python do Odoo) ---
  cepWebhookSecret: process.env.CEP_WEBHOOK_SECRET || '',

  // --- CrediPay / Credix (boletos BolePix, antecipação D+1) ---
  credix: {
    apiKey: process.env.CREDIX_API_KEY || '',
    // v1.2.70: default agora é PRODUÇÃO (api.credix.finance) — o painel que o
    // time consulta é produção; staging só via env CREDIX_BASE_URL explícito.
    baseUrl: process.env.CREDIX_BASE_URL || 'https://api.credix.finance',
    sellerTaxId: process.env.CREDIX_SELLER_TAXID || '22603750000190',
    processingMode: process.env.CREDIX_PROCESSING_MODE || 'DDF',
  },
};

// Warnings
if (!config.itau.pixChave) console.warn('[CONFIG] ITAU_PIX_CHAVE nao definida!');
if (!config.itau.clientId) console.warn('[CONFIG] ITAU_CLIENT_ID nao definida!');
if (!config.sispag.credencial) console.warn('[CONFIG] ITAU_SISPAG_CREDENCIAL nao definida - PIX pagamentos indisponivel');
if (!config.rede.pv) console.warn('[CONFIG] REDE_PV nao definida - checkout cartao indisponivel');
if (!config.rede.chaveIntegracao) console.warn('[CONFIG] REDE_CHAVE_INTEGRACAO nao definida - checkout cartao indisponivel');
if (!config.cnpjaApiToken && !process.env.CONSULTAR_IO_TOKEN) {
  console.warn('[CONFIG] Sem CNPJA_API_TOKEN nem CONSULTAR_IO_TOKEN - IE ficara indisponivel');
}
if (!config.credix.apiKey) console.warn('[CONFIG] CREDIX_API_KEY nao definida - boletos CrediPay indisponiveis');

module.exports = config;