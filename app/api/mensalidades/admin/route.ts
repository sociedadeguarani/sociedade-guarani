import { NextResponse } from "next/server";

import {
  exigirAdministrador,
  getServiceClient,
} from "@/lib/guaraniAuth";
import { socioElegivelParaMensalidade, type CadastroMensalidade } from "@/lib/regrasMensalidade";
import { competenciaPermitidaPelaAssociacao, dataAssociacaoPelaPrimeiraMensalidadePaga, mensalidadeRegistroAnteriorAAssociacao } from "@/lib/competenciaAssociacao";
import { carregarMapaPrimeiraCompetenciaPaga } from "@/lib/primeiraCompetenciaPaga";
import { hojeBrasil, mesAtualBrasil } from "@/lib/dataBrasil";

export const dynamic = "force-dynamic";


// Tipos locais das linhas consultadas no Supabase. Mantêm os campos opcionais
// porque cadastros históricos podem não possuir todos os dados preenchidos.
type ValorNumerico = number | string | null | undefined;

type SocioMensalidadeRow = CadastroMensalidade & {
  id: string;
  nome?: string | null;
  matricula?: string | number | null;
  cpf?: string | null;
  categoria?: string | null;
  tipo_socio?: string | null;
  responsavel_id?: string | null;
  possui_mensalidade?: boolean | null;
  valor_mensalidade?: ValorNumerico;
  dia_vencimento?: ValorNumerico;
  tipo_pagamento?: string | null;
  conta_bancaria_id?: string | null;
  situacao?: string | null;
  situacao_financeira?: string | null;
  ativo?: boolean | null;
  data_associacao?: string | null;
};

type ConfiguracaoMensalidadeRow = {
  tipo_socio?: string | null;
  ativo?: boolean | null;
  vigencia_inicio?: string | null;
  valor?: ValorNumerico;
  dia_vencimento?: ValorNumerico;
  tipo_pagamento?: string | null;
};

type ConfiguracaoTarifaRow = {
  tipo_pagamento?: string | null;
  ativo?: boolean | null;
  valor_tarifa?: ValorNumerico;
};

type ContaBancariaResumo = {
  id: string;
  nome?: string | null;
  banco?: string | null;
};

type RegraCobrancaRow = {
  dias_tolerancia?: ValorNumerico;
  multa_tipo?: string | null;
  multa_valor?: ValorNumerico;
  juros_tipo?: string | null;
  juros_valor?: ValorNumerico;
  desconto_tipo?: string | null;
  desconto_valor?: ValorNumerico;
  ativo?: boolean | null;
};

type MensalidadeRow = {
  id: string;
  socio_id: string;
  dependente_id?: string | null;
  competencia?: string | null;
  situacao?: string | null;
  data_vencimento?: string | null;
  data_pagamento?: string | null;
  valor?: ValorNumerico;
  valor_base?: ValorNumerico;
  total_cobrado?: ValorNumerico;
  tarifa_pagamento?: ValorNumerico;
  multa?: ValorNumerico;
  juros?: ValorNumerico;
  desconto?: ValorNumerico;
  dias_atraso?: ValorNumerico;
  tipo_pagamento?: string | null;
  conta_pagadora_id?: string | null;
  comprovante_url?: string | null;
  motivo?: string | null;
  observacoes?: string | null;
};

type MovimentoMensalidadeRow = {
  id: string;
  origem_id?: string | null;
  conciliado?: boolean | null;
  conta_bancaria_id?: string | null;
  valor?: ValorNumerico;
};

type ItemPreviaMensalidade = Record<string, string | number | null>;

type NovaMensalidadeRow = {
  socio_id: string;
  competencia: string;
  valor: number;
  valor_base: number;
  tarifa_pagamento: number;
  multa: number;
  juros: number;
  desconto: number;
  total_cobrado: number;
  dias_atraso: number;
  data_vencimento: string;
  situacao: string;
  tipo_pagamento: string | null;
  conta_pagadora_id: string | null;
};

function normalizarTexto(valor: unknown) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Converte erros do Supabase/PostgREST (objetos simples) em mensagens úteis. */
function mensagemErroOperacao(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;

  if (error && typeof error === "object") {
    const detalhe = error as { code?: unknown; message?: unknown };
    if (String(detalhe.code || "") === "23505") {
      return "Já existe um lançamento financeiro vinculado a esta mensalidade. Verifique o histórico de baixa e estorno antes de tentar novamente.";
    }
    if (typeof detalhe.message === "string" && detalhe.message.trim()) {
      return detalhe.message;
    }
  }

  return "Erro ao processar mensalidades.";
}


/**
 * Associado dependente com cobrança individual usa o valor próprio do cadastro.
 * A configuração geral por tipo_socio não deve sobrescrever esse valor.
 */
function usaValorIndividual(socio: SocioMensalidadeRow) {
  const categoria = normalizarTexto(socio?.categoria || "");
  return (
    categoria.includes("individual") &&
    categoria.includes("com mensalidade") &&
    Number.isFinite(Number(socio?.valor_mensalidade)) &&
    socio?.valor_mensalidade !== null &&
    socio?.valor_mensalidade !== undefined
  );
}

function valorMensalidadeEfetivo(socio: SocioMensalidadeRow, configuracao: ConfiguracaoMensalidadeRow | null | undefined) {
  if (usaValorIndividual(socio)) {
    return Number(socio.valor_mensalidade || 0);
  }
  return configuracao?.valor !== undefined
    ? Number(configuracao.valor || 0)
    : Number(socio?.valor_mensalidade || 0);
}

/**
 * O cadastro pode guardar o banco (Banrisul/Sicredi/BB) ou a descrição
 * completa da forma de pagamento, mas mensalidades.tipo_pagamento aceita
 * apenas: boleto, cartao, debito_em_conta, dinheiro, outro, pix, transferencia.
 * Mantemos o valor original para calcular a tarifa e persistimos um código válido.
 */
function tipoPagamentoPersistivel(valor: unknown): string | null {
  const bruto = normalizarTexto(valor);
  if (!bruto) return null;

  const tipo = bruto.replace(/[\s-]+/g, "_");
  if (tipo.includes("cheque")) return "outro";
  if (
    tipo === "banrisul" ||
    tipo === "bergs" ||
    tipo === "sicredi" ||
    tipo === "bb" ||
    tipo.includes("banco_do_brasil") ||
    tipo.startsWith("debito")
  ) {
    return "debito_em_conta";
  }
  if (tipo === "pix") return "pix";
  if (tipo.startsWith("boleto")) return "boleto";
  if (tipo.startsWith("cartao")) return "cartao";
  if (tipo.startsWith("dinheiro")) return "dinheiro";
  if (tipo.startsWith("transferencia")) return "transferencia";
  if (tipo === "outro" || tipo === "outra") return "outro";

  // Fallback compatível com a restrição SQL sem interromper a geração de um mês inteiro.
  return "outro";
}

const primeiroDia = (ano: number, mes: number) =>
  `${ano}-${String(mes).padStart(2, "0")}-01`;

function dataVencimento(competencia: string, dia: unknown) {
  const d = Math.min(Math.max(Number(dia || 10), 1), 28);
  return `${competencia.slice(0, 8)}${String(d).padStart(2, "0")}`;
}

function competenciaAtualSaoPaulo() {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const ano = partes.find((parte) => parte.type === "year")?.value;
  const mes = partes.find((parte) => parte.type === "month")?.value;
  return ano && mes ? `${ano}-${mes}` : mesAtualBrasil();
}

function atualizarSituacaoAtraso(mensalidade: MensalidadeRow) {
  // O mês corrente e os futuros ficam Em aberto na apresentação, mesmo que
  // exista um status antigo de atraso salvo para essa competência. Não grava
  // essa normalização de volta no banco.
  const competencia = String(mensalidade.competencia || "").slice(0, 7);
  if (
    competencia &&
    competencia >= competenciaAtualSaoPaulo() &&
    mensalidade?.situacao === "em_atraso"
  ) {
    return { ...mensalidade, situacao: "em_aberto" };
  }

  if (mensalidade?.situacao !== "em_aberto" || !mensalidade?.data_vencimento) {
    return mensalidade;
  }

  // A competência corrente permanece Em aberto durante todo o mês,
  // mesmo que o dia de vencimento configurado já tenha passado.
  if (competencia && competencia >= competenciaAtualSaoPaulo()) {
    return mensalidade;
  }

  const texto = normalizarTexto(
    `${mensalidade.motivo || ""} ${mensalidade.observacoes || ""}`
  );

  // Registros marcados como S.S. continuam identificados como S.S.
  if (texto.includes("s.s") || texto.includes("sem saldo") || texto.includes("sem_saldo")) {
    return mensalidade;
  }

  const vencimento = new Date(`${String(mensalidade.data_vencimento).slice(0, 10)}T23:59:59`);
  if (Number.isNaN(vencimento.getTime())) return mensalidade;

  if (vencimento.getTime() < Date.now()) {
    return { ...mensalidade, situacao: "em_atraso" };
  }

  return mensalidade;
}

function escolherConfiguracao(
  configuracoes: ConfiguracaoMensalidadeRow[],
  tipoSocio: string | null | undefined,
  competencia: string
) {
  return (configuracoes || [])
    .filter(
      (c: ConfiguracaoMensalidadeRow) =>
        String(c.tipo_socio || "") === String(tipoSocio || "") &&
        c.ativo !== false &&
        String(c.vigencia_inicio || "0000-00-00") <= competencia
    )
    .sort((a: ConfiguracaoMensalidadeRow, b: ConfiguracaoMensalidadeRow) =>
      String(b.vigencia_inicio || "").localeCompare(
        String(a.vigencia_inicio || "")
      )
    )[0];
}


function normalizarBanco(valor: unknown) {
  return normalizarTexto(valor)
    .replace(/banco\s+do\s+brasil/g, "bb")
    .replace(/banco\s+banrisul/g, "banrisul");
}

function ehCobrancaBoleto(valor: unknown) {
  return normalizarTexto(valor).replace(/[\s-]+/g, "_").startsWith("boleto");
}

function encontrarContaSicredi(contas: ContaBancariaResumo[]) {
  return (contas || []).find((conta) =>
    normalizarBanco(`${conta.nome || ""} ${conta.banco || ""}`).includes("sicredi")
  ) || null;
}

function chaveTarifa(
  tipoPagamento: unknown,
  contaBancaria: ContaBancariaResumo | null
) {
  const tipo = normalizarTexto(tipoPagamento);

  if (tipo.startsWith("boleto")) return "boleto";

  const aliases: Record<string, string> = {
    banrisul: "banrisul",
    bergs: "banrisul",
    debito_banrisul: "banrisul",
    "debito banrisul": "banrisul",
    sicredi: "sicredi",
    debito_sicredi: "sicredi",
    "debito sicredi": "sicredi",
    bb: "bb",
    banco_do_brasil: "bb",
    debito_bb: "bb",
    debito_banco_do_brasil: "bb",
    "debito banco do brasil": "bb",
    boleto: "boleto",
    pix: "pix",
    botero: "pix",
    dinheiro: "dinheiro",
    transferencia: "transferencia",
    outro: "outro",
  };

  if (aliases[tipo]) return aliases[tipo];

  // No cadastro, Banrisul/Sicredi/BB ficam como "debito_em_conta".
  // A tarifa correta vem da instituição da conta bancária vinculada.
  if (
    tipo === "debito_em_conta" ||
    tipo === "debito em conta" ||
    tipo === "debito"
  ) {
    const banco = normalizarBanco(
      `${contaBancaria?.nome || ""} ${contaBancaria?.banco || ""}`
    );

    if (banco.includes("banrisul") || banco.includes("bergs")) {
      return "banrisul";
    }
    if (banco.includes("sicredi")) {
      return "sicredi";
    }
    if (banco === "bb" || banco.includes("bb") || banco.includes("banco do brasil")) {
      return "bb";
    }
  }

  return tipo;
}

function valorTarifa(
  tarifas: ConfiguracaoTarifaRow[],
  tipoPagamento: unknown,
  contaBancaria: ContaBancariaResumo | null
) {
  const chave = chaveTarifa(tipoPagamento, contaBancaria);
  if (!chave) return 0;

  const tarifa = (tarifas || []).find(
    (t: ConfiguracaoTarifaRow) =>
      normalizarTexto(t.tipo_pagamento) === chave &&
      t.ativo !== false
  );

  return Number(tarifa?.valor_tarifa || 0);
}

function diasDeAtraso(
  vencimento: string | null,
  dataReferencia: string
) {
  if (!vencimento) return 0;

  const inicio = new Date(`${vencimento.slice(0, 10)}T00:00:00`);
  const fim = new Date(`${dataReferencia.slice(0, 10)}T00:00:00`);

  if (Number.isNaN(inicio.getTime()) || Number.isNaN(fim.getTime())) {
    return 0;
  }

  const diferenca = Math.floor(
    (fim.getTime() - inicio.getTime()) / 86400000
  );

  return Math.max(0, diferenca);
}

function calcularCobranca(
  valorBase: number,
  dataVencimentoAtual: string | null,
  dataReferencia: string,
  tarifa: number,
  regra: RegraCobrancaRow | null
) {
  const dias = diasDeAtraso(dataVencimentoAtual, dataReferencia);
  const tolerancia = Number(regra?.dias_tolerancia || 0);
  const diasCobrados = Math.max(0, dias - tolerancia);

  let multa = 0;
  let juros = 0;

  if (diasCobrados > 0) {
    if (regra?.multa_tipo === "valor") {
      multa = Number(regra?.multa_valor || 0);
    } else {
      multa =
        valorBase * (Number(regra?.multa_valor || 0) / 100);
    }

    const jurosValor = Number(regra?.juros_valor || 0);

    switch (regra?.juros_tipo) {
      case "percentual_dia":
        juros =
          valorBase *
          (jurosValor / 100) *
          diasCobrados;
        break;
      case "valor_dia":
        juros = jurosValor * diasCobrados;
        break;
      case "valor_mes":
        juros =
          jurosValor *
          Math.ceil(diasCobrados / 30);
        break;
      case "percentual_mes":
      default:
        juros =
          valorBase *
          (jurosValor / 100) *
          (diasCobrados / 30);
        break;
    }
  }

  let desconto = 0;
  if (regra?.desconto_tipo === "percentual") {
    desconto =
      valorBase *
      (Number(regra?.desconto_valor || 0) / 100);
  } else {
    desconto = Number(regra?.desconto_valor || 0);
  }

  const total = Math.max(
    0,
    valorBase + tarifa + multa + juros - desconto
  );

  return {
    dias_atraso: dias,
    multa: Number(multa.toFixed(2)),
    juros: Number(juros.toFixed(2)),
    desconto: Number(desconto.toFixed(2)),
    tarifa_pagamento: Number(tarifa.toFixed(2)),
    total_cobrado: Number(total.toFixed(2)),
  };
}

export async function GET(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status }
    );
  }

  try {
    const url = new URL(request.url);
    const ano = Number(
      url.searchParams.get("ano") || new Date().getFullYear()
    );
    const mes = Number(url.searchParams.get("mes") || 0);
    const socioId = String(url.searchParams.get("socio_id") || "").trim();

    const db = getServiceClient();

    const mesesParam = url.searchParams.get("meses");
    const mesesInformados = mesesParam
      ? mesesParam.split(",").map((valor) => Number(valor.trim()))
      : [];
    if (mesesParam && (
      mesesInformados.length === 0 ||
      mesesInformados.some((valor) => !Number.isInteger(valor) || valor < 1 || valor > 12)
    )) {
      return NextResponse.json({ error: "Lista de meses inválida." }, { status: 400 });
    }
    const mesesSelecionados = [...new Set(mesesInformados)];

    // A seleção de vários meses passa a usar uma única chamada HTTP. Como
    // 12 competências podem ultrapassar o limite padrão de 1.000 linhas do
    // Supabase, a rota pagina internamente sem truncar o histórico.
    const TAMANHO_PAGINA = 1000;
    const buscarPaginaMensalidades = (inicio: number) => {
      let consulta = db
        .from("mensalidades")
        .select("*")
        .gte("competencia", `${ano}-01-01`)
        .lt("competencia", `${ano + 1}-01-01`)
        .order("competencia", { ascending: true })
        .order("id", { ascending: true })
        .range(inicio, inicio + TAMANHO_PAGINA - 1);

      if (mesesSelecionados.length > 0) {
        consulta = consulta.in(
          "competencia",
          mesesSelecionados.map((numeroMes) => primeiroDia(ano, numeroMes))
        );
      } else if (mes >= 1 && mes <= 12) {
        consulta = consulta.eq("competencia", primeiroDia(ano, mes));
      }

      // Ao abrir o histórico de um associado, filtrar no banco pelo socio_id.
      if (socioId) consulta = consulta.eq("socio_id", socioId);
      return consulta;
    };

    // Consultas independentes são feitas em paralelo; só as páginas adicionais
    // de mensalidades (quando necessárias) são buscadas em sequência.
    const [
      sociosResult,
      mensalidadesResult,
      configuracoesResult,
      tarifasResult,
      cobrancasResult,
      contasResult,
    ] = await Promise.all([
      db
        .from("socios")
        .select(
          "id,matricula,nome,cpf,categoria,tipo_socio,responsavel_id,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,situacao,situacao_financeira,data_associacao"
        )
        .order("nome"),
      buscarPaginaMensalidades(0),
      db
        .from("configuracoes_mensalidades")
        .select("*")
        .order("vigencia_inicio", { ascending: false }),
      db
        .from("configuracoes_tarifas_mensalidades")
        .select("*")
        .order("tipo_pagamento"),
      db
        .from("configuracoes_cobranca_mensalidades")
        .select("*")
        .eq("ativo", true)
        .order("created_at", { ascending: false })
        .limit(1),
      db
        .from("contas_bancarias")
        .select("id,nome,banco")
        .eq("ativo", true)
        .order("nome"),
    ]);

    const { data: socios, error: erroSocios } = sociosResult;
    const { data: mensalidades, error: erroMensalidades } = mensalidadesResult;
    const { data: configuracoes, error: erroConfiguracoes } = configuracoesResult;
    const { data: tarifas, error: erroTarifas } = tarifasResult;
    const { data: cobrancas, error: erroCobrancas } = cobrancasResult;
    const { data: contas, error: erroContas } = contasResult;

    if (erroSocios) throw erroSocios;
    if (erroMensalidades) throw erroMensalidades;

    const mensalidadesCompletas: MensalidadeRow[] = [...((mensalidades || []) as MensalidadeRow[])];
    for (let inicio = TAMANHO_PAGINA; (mensalidades || []).length === TAMANHO_PAGINA; inicio += TAMANHO_PAGINA) {
      const { data: pagina, error: erroPagina } = await buscarPaginaMensalidades(inicio);
      if (erroPagina) throw erroPagina;
      mensalidadesCompletas.push(...((pagina || []) as MensalidadeRow[]));
      if ((pagina || []).length < TAMANHO_PAGINA) break;
    }

    if (erroConfiguracoes) throw erroConfiguracoes;
    if (erroTarifas) throw erroTarifas;
    if (erroCobrancas) throw erroCobrancas;
    if (erroContas) throw erroContas;

    const [vinculosAcordoResult, acordosAtivosResult] = await Promise.all([
      db.from("acordos_mensalidades_itens").select("mensalidade_id,acordo_id").eq("ativo", true),
      db.from("acordos_mensalidades").select("id").eq("situacao", "ativo"),
    ]);
    if (vinculosAcordoResult.error) throw vinculosAcordoResult.error;
    if (acordosAtivosResult.error) throw acordosAtivosResult.error;
    const idsAcordosVigentes = new Set((acordosAtivosResult.data || []).map((a) => String(a.id)));
    const mensalidadesEmAcordo = new Set((vinculosAcordoResult.data || [])
      .filter((v) => idsAcordosVigentes.has(String(v.acordo_id)))
      .map((v) => String(v.mensalidade_id)));

    const primeiraCompetenciaPagaPorSocio = await carregarMapaPrimeiraCompetenciaPaga(
      db,
      (socios || []).map((s: SocioMensalidadeRow) => s.id),
    );
    const sociosComDataReferencia = (socios || []).map((s: SocioMensalidadeRow) => ({
      ...s,
      // Campo calculado apenas para esta resposta: não altera o cadastro real.
      data_associacao: dataAssociacaoPelaPrimeiraMensalidadePaga(
        s.data_associacao,
        primeiraCompetenciaPagaPorSocio.get(String(s.id)),
      ),
    }));
    const mapaSocios = new Map<string, SocioMensalidadeRow>(
      sociosComDataReferencia.map((s: SocioMensalidadeRow): [string, SocioMensalidadeRow] => [String(s.id), s])
    );

    const mapaContas = new Map<string, ContaBancariaResumo>(
      ((contas || []) as ContaBancariaResumo[]).map((conta) => [String(conta.id), conta])
    );

    const mensalidadesComSocio = mensalidadesCompletas.map((m: MensalidadeRow) => {
      const mensalidadeAtualizada = atualizarSituacaoAtraso(m);
      const socio = mapaSocios.get(String(m.socio_id)) || null;
      const emAcordo = mensalidadesEmAcordo.has(String(m.id));

      // Lançamentos ainda em aberto acompanham a forma de cobrança atual do
      // associado. A tarifa antiga permanece somente nos pagamentos já feitos
      // e no histórico; trocar de débito bancário para boleto não deve manter
      // a tarifa do banco anterior.
      if (
        socio?.tipo_pagamento &&
        (mensalidadeAtualizada.situacao === "em_aberto" || mensalidadeAtualizada.situacao === "em_atraso")
      ) {
        const contaTarifaId = socio.conta_bancaria_id || mensalidadeAtualizada.conta_pagadora_id || null;
        const contaTarifa = contaTarifaId ? mapaContas.get(String(contaTarifaId)) || null : null;
        const tarifaAtual = valorTarifa(
          (tarifas || []) as ConfiguracaoTarifaRow[],
          socio.tipo_pagamento,
          contaTarifa,
        );
        const valorBase = Number(mensalidadeAtualizada.valor_base ?? mensalidadeAtualizada.valor ?? 0);
        const multa = Number(mensalidadeAtualizada.multa || 0);
        const juros = Number(mensalidadeAtualizada.juros || 0);
        const desconto = Number(mensalidadeAtualizada.desconto || 0);

        return {
          ...mensalidadeAtualizada,
          em_acordo: emAcordo,
          tipo_pagamento: tipoPagamentoPersistivel(socio.tipo_pagamento),
          tarifa_pagamento: Number(tarifaAtual.toFixed(2)),
          total_cobrado: Number(Math.max(0, valorBase + tarifaAtual + multa + juros - desconto).toFixed(2)),
          // Boleto não usa a conta de débito antiga do associado. O destino
          // do recebimento será escolhido como Sicredi (ou manualmente) na baixa.
          conta_pagadora_id: ehCobrancaBoleto(socio.tipo_pagamento)
            ? null
            : socio.conta_bancaria_id || mensalidadeAtualizada.conta_pagadora_id || null,
          socio,
        };
      }

      return { ...mensalidadeAtualizada, em_acordo: emAcordo, socio };
    });

    return NextResponse.json({
      socios: sociosComDataReferencia,
      mensalidades: mensalidadesComSocio,
      configuracoes: configuracoes || [],
      tarifas: tarifas || [],
      cobranca: cobrancas?.[0] || null,
    });
  } catch (e) {
    return NextResponse.json(
      {
        error:
          e instanceof Error
            ? e.message
            : "Erro ao carregar mensalidades.",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) {
    return NextResponse.json(
      { error: auth.error },
      { status: auth.status }
    );
  }

  try {
    const body = await request.json();
    const db = getServiceClient();
    const acao = String(body.acao || body.action || "");

    /*
     * =====================================================
     * PRÉVIA DA COMPETÊNCIA
     * =====================================================
     */
    if (acao === "previsualizar" || acao === "preview") {
      const ano = Number(body.ano);
      const mes = Number(body.mes);

      if (
        !Number.isInteger(ano) ||
        !Number.isInteger(mes) ||
        mes < 1 ||
        mes > 12
      ) {
        return NextResponse.json(
          { error: "Ano ou competência inválidos." },
          { status: 400 }
        );
      }

      const competencia = primeiroDia(ano, mes);
      const { data: socios, error: erroSocios } = await db
        .from("socios")
        .select(
          "id,nome,matricula,categoria,tipo_socio,responsavel_id,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,situacao,ativo,data_associacao"
        )
        .order("nome");

      if (erroSocios) throw erroSocios;
      const primeiraCompetenciaPagaPorSocio = await carregarMapaPrimeiraCompetenciaPaga(
        db,
        (socios || []).map((s: SocioMensalidadeRow) => s.id),
      );

      let cobraveis = (socios || []).filter(socioElegivelParaMensalidade);

      // A prévia pode ser global ou restrita aos associados marcados na tela.
      // A mesma lista de IDs é aplicada na confirmação para evitar gerar outros.
      const socioIdsSelecionados = Array.isArray(body.socio_ids)
        ? body.socio_ids.map((id: unknown) => String(id)).filter(Boolean)
        : [];
      if (socioIdsSelecionados.length > 0) {
        const permitidos = new Set(socioIdsSelecionados);
        cobraveis = cobraveis.filter((s: SocioMensalidadeRow) => permitidos.has(String(s.id)));
      }

      const { data: configuracoes, error: erroConfiguracoes } =
        await db
          .from("configuracoes_mensalidades")
          .select("*")
          .eq("ativo", true)
          .order("vigencia_inicio", { ascending: false });

      if (erroConfiguracoes) throw erroConfiguracoes;

      const { data: tarifas, error: erroTarifas } = await db
        .from("configuracoes_tarifas_mensalidades")
        .select("*")
        .eq("ativo", true);

      const { data: contasBancarias, error: erroContas } = await db
        .from("contas_bancarias")
        .select("id,nome,banco")
        .eq("ativo", true)
        .order("nome");

      if (erroContas) throw erroContas;

      const mapaContas = new Map<string, ContaBancariaResumo>(
        (contasBancarias || []).map((c: ContaBancariaResumo): [string, ContaBancariaResumo] => [String(c.id), c])
      );

      if (erroTarifas) throw erroTarifas;

      const { data: cobrancas, error: erroCobrancas } = await db
        .from("configuracoes_cobranca_mensalidades")
        .select("*")
        .eq("ativo", true)
        .order("created_at", { ascending: false })
        .limit(1);

      if (erroCobrancas) throw erroCobrancas;

      const regraCobranca = cobrancas?.[0] || null;

      // Respeita a data de entrada do associado e o vencimento configurado.
      // No mês da associação, se entrou depois do dia de vencimento, começa no mês seguinte.
      cobraveis = cobraveis.filter((s: SocioMensalidadeRow) => {
        const config = escolherConfiguracao(configuracoes || [], s.tipo_socio, competencia);
        const dia = config?.dia_vencimento ? Number(config.dia_vencimento) : Number(s.dia_vencimento || 10);
        return competenciaPermitidaPelaAssociacao(
          s.data_associacao,
          competencia,
          dia,
          primeiraCompetenciaPagaPorSocio.get(String(s.id)),
        );
      });

      const { data: existentes, error: erroExistentes } = await db
        .from("mensalidades")
        .select("socio_id")
        .eq("competencia", competencia);

      if (erroExistentes) throw erroExistentes;

      const idsExistentes = new Set<string>(
        (existentes || []).map((x: { socio_id: string }) => String(x.socio_id))
      );
      const { data: reservadas, error: erroReservadas } = await db
        .from("acordos_mensalidades_competencias")
        .select("socio_id")
        .eq("competencia", competencia)
        .eq("ativo", true);
      if (erroReservadas) throw erroReservadas;
      const idsReservados = new Set((reservadas || []).map((x: { socio_id: string }) => String(x.socio_id)));

      const novos: ItemPreviaMensalidade[] = cobraveis
        .filter((s: SocioMensalidadeRow) => !idsExistentes.has(String(s.id)) && !idsReservados.has(String(s.id)))
        .map((s: SocioMensalidadeRow) => {
          const config = escolherConfiguracao(
            configuracoes || [],
            s.tipo_socio,
            competencia
          );

          const valor = valorMensalidadeEfetivo(s, config);

          const dia = config?.dia_vencimento
            ? Number(config.dia_vencimento)
            : Number(s.dia_vencimento || 10);

          const tipoPagamento = s.tipo_pagamento || null;
          const vencimento = dataVencimento(competencia, dia);
          const contaBancaria = s.conta_bancaria_id ? mapaContas.get(String(s.conta_bancaria_id)) || null : null;
          const tarifa = valorTarifa(tarifas || [], tipoPagamento, contaBancaria);
          const calculado = calcularCobranca(
            valor,
            vencimento,
            competencia,
            tarifa,
            regraCobranca
          );

          return {
            id: s.id,
            nome: s.nome || null,
            matricula: s.matricula ?? null,
            categoria: s.categoria ?? null,
            valor_base: Number(valor.toFixed(2)),
            tarifa_pagamento: calculado.tarifa_pagamento,
            multa: calculado.multa,
            juros: calculado.juros,
            desconto: calculado.desconto,
            total_cobrado: calculado.total_cobrado,
            tipo_pagamento: tipoPagamento,
            conta_pagadora_id: s.conta_bancaria_id || null,
            data_vencimento: vencimento,
          };
        });

      const soma = (campo: string) =>
        Number(
          novos
            .reduce(
              (total: number, item: ItemPreviaMensalidade) =>
                total + Number(item[campo] || 0),
              0
            )
            .toFixed(2)
        );

      return NextResponse.json({
        ok: true,
        competencia,
        total_cobraveis: cobraveis.length,
        ja_existentes: cobraveis.filter((s: SocioMensalidadeRow) =>
          idsExistentes.has(String(s.id))
        ).length,
        quantidade_nova: novos.length,
        valor_base: soma("valor_base"),
        tarifa_pagamento: soma("tarifa_pagamento"),
        multa: soma("multa"),
        juros: soma("juros"),
        desconto: soma("desconto"),
        total_cobrado: soma("total_cobrado"),
        itens: novos,
      });
    }

    /*
     * =====================================================
     * GERAR COMPETÊNCIA
     * =====================================================
     */
    if (acao === "gerar" || acao === "gerar_mes" || acao === "gerar_lote") {
      const ano = Number(body.ano);
      const mesesSolicitados: number[] = Array.isArray(body.meses)
        ? body.meses.map((valor: unknown) => Number(valor))
        : [Number(body.mes)];
      const meses = [...new Set(mesesSolicitados)].sort((a, b) => a - b);

      if (
        !Number.isInteger(ano) ||
        meses.length === 0 ||
        meses.length > 12 ||
        meses.some((numeroMes) => !Number.isInteger(numeroMes) || numeroMes < 1 || numeroMes > 12)
      ) {
        return NextResponse.json(
          { error: "Ano ou competências inválidos." },
          { status: 400 }
        );
      }

      const competencias = meses.map((numeroMes) => primeiroDia(ano, numeroMes));

      // Dados comuns a todas as competências são carregados uma única vez.
      // Isso evita repetir cinco consultas para cada mês selecionado.
      const [
        sociosResult,
        configuracoesResult,
        tarifasResult,
        contasResult,
        cobrancasResult,
        existentesResult,
      ] = await Promise.all([
        db
          .from("socios")
          .select(
            "id,nome,categoria,tipo_socio,responsavel_id,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,situacao,ativo,data_associacao"
          ),
        db
          .from("configuracoes_mensalidades")
          .select("*")
          .eq("ativo", true)
          .order("vigencia_inicio", { ascending: false }),
        db
          .from("configuracoes_tarifas_mensalidades")
          .select("*")
          .eq("ativo", true),
        db
          .from("contas_bancarias")
          .select("id,nome,banco")
          .eq("ativo", true),
        db
          .from("configuracoes_cobranca_mensalidades")
          .select("*")
          .eq("ativo", true)
          .order("created_at", { ascending: false })
          .limit(1),
        db
          .from("mensalidades")
          .select("socio_id,competencia")
          .in("competencia", competencias)
          .order("competencia", { ascending: true })
          .order("socio_id", { ascending: true })
          .range(0, 999),
      ]);

      if (sociosResult.error) throw sociosResult.error;
      if (configuracoesResult.error) throw configuracoesResult.error;
      if (tarifasResult.error) throw tarifasResult.error;
      if (contasResult.error) throw contasResult.error;
      if (cobrancasResult.error) throw cobrancasResult.error;
      if (existentesResult.error) throw existentesResult.error;

      const socios = (sociosResult.data || []) as SocioMensalidadeRow[];
      const primeiraCompetenciaPagaPorSocio = await carregarMapaPrimeiraCompetenciaPaga(
        db,
        socios.map((socio) => socio.id),
      );
      const configuracoes = (configuracoesResult.data || []) as ConfiguracaoMensalidadeRow[];
      const configuracoesPorTipo = new Map<string, ConfiguracaoMensalidadeRow[]>();
      configuracoes.filter((item) => item.ativo !== false).forEach((item) => {
        const tipo = String(item.tipo_socio || "");
        const grupo = configuracoesPorTipo.get(tipo) || [];
        grupo.push(item);
        configuracoesPorTipo.set(tipo, grupo);
      });
      configuracoesPorTipo.forEach((grupo) =>
        grupo.sort((a, b) => String(b.vigencia_inicio || "").localeCompare(String(a.vigencia_inicio || "")))
      );
      const configuracaoParaCompetencia = (tipoSocio: string | null | undefined, competencia: string) =>
        configuracoesPorTipo
          .get(String(tipoSocio || ""))
          ?.find((item) => String(item.vigencia_inicio || "0000-00-00") <= competencia);
      const tarifas = (tarifasResult.data || []) as ConfiguracaoTarifaRow[];
      const contasBancarias = (contasResult.data || []) as ContaBancariaResumo[];
      const regraCobranca = cobrancasResult.data?.[0] || null;
      const cobraveisBase = socios.filter(socioElegivelParaMensalidade);

      // Quando o administrador seleciona associados, restringimos o lote aos
      // mesmos IDs; sem seleção explícita, preservamos a geração global.
      const socioIdsSelecionados = Array.isArray(body.socio_ids)
        ? body.socio_ids.map((id: unknown) => String(id)).filter(Boolean)
        : [];
      const socioIdsPermitidos = socioIdsSelecionados.length > 0
        ? new Set(socioIdsSelecionados)
        : null;
      const cobraveisFiltrados = socioIdsPermitidos
        ? cobraveisBase.filter((socio) => socioIdsPermitidos.has(String(socio.id)))
        : cobraveisBase;

      const mapaContas = new Map<string, ContaBancariaResumo>(
        contasBancarias.map((conta): [string, ContaBancariaResumo] => [String(conta.id), conta])
      );
      const sociosPorId = new Map<string, SocioMensalidadeRow>(
        cobraveisFiltrados.map((socio): [string, SocioMensalidadeRow] => [String(socio.id), socio])
      );
      const registrosExistentes: Array<{ socio_id: string; competencia: string }> = [
        ...((existentesResult.data || []) as Array<{ socio_id: string; competencia: string }>),
      ];
      const TAMANHO_PAGINA_GERACAO = 1000;
      for (
        let inicio = TAMANHO_PAGINA_GERACAO;
        (existentesResult.data || []).length === TAMANHO_PAGINA_GERACAO;
        inicio += TAMANHO_PAGINA_GERACAO
      ) {
        const { data: pagina, error: erroPagina } = await db
          .from("mensalidades")
          .select("socio_id,competencia")
          .in("competencia", competencias)
          .order("competencia", { ascending: true })
          .order("socio_id", { ascending: true })
          .range(inicio, inicio + TAMANHO_PAGINA_GERACAO - 1);
        if (erroPagina) throw erroPagina;
        registrosExistentes.push(...((pagina || []) as Array<{ socio_id: string; competencia: string }>));
        if ((pagina || []).length < TAMANHO_PAGINA_GERACAO) break;
      }

      const existentes = new Set<string>(
        registrosExistentes.map((registro) =>
          `${String(registro.competencia).slice(0, 10)}|${String(registro.socio_id)}`
        )
      );
      const { data: competenciasReservadas, error: erroCompetenciasReservadas } = await db
        .from("acordos_mensalidades_competencias")
        .select("socio_id,competencia")
        .eq("ativo", true)
        .in("competencia", competencias);
      if (erroCompetenciasReservadas) throw erroCompetenciasReservadas;
      const reservadasPorAcordo = new Set(
        (competenciasReservadas || []).map((item: { socio_id: string; competencia: string }) =>
          `${String(item.competencia).slice(0, 10)}|${String(item.socio_id)}`
        )
      );

      // A elegibilidade por data de associação é avaliada separadamente para
      // cada competência, inclusive quando o lote contém vários meses.
      const cobraveisPorCompetencia = new Map<string, SocioMensalidadeRow[]>();
      const chavesCobraveis = new Set<string>();
      for (const competencia of competencias) {
        const cobraveisDoMes = cobraveisFiltrados.filter((socio) => {
          const config = configuracaoParaCompetencia(socio.tipo_socio, competencia);
          const dia = config?.dia_vencimento
            ? Number(config.dia_vencimento)
            : Number(socio.dia_vencimento || 10);
          return competenciaPermitidaPelaAssociacao(
            socio.data_associacao,
            competencia,
            dia,
            primeiraCompetenciaPagaPorSocio.get(String(socio.id)),
          );
        });
        cobraveisPorCompetencia.set(competencia, cobraveisDoMes);
        cobraveisDoMes.forEach((socio) => chavesCobraveis.add(`${competencia}|${String(socio.id)}`));
      }

      // Corrige os valores individuais existentes em aberto/atraso em uma
      // única leitura. Pagamentos, isenções e históricos continuam intocados.
      let atualizacoesIndividuais = 0;
      const sociosIndividuais = [...sociosPorId.values()].filter(usaValorIndividual);
      if (sociosIndividuais.length > 0) {
        const consultaAbertos = (inicio: number) => db
          .from("mensalidades")
          .select("id,socio_id,competencia,situacao,valor,valor_base,tarifa_pagamento,multa,juros,desconto")
          .in("competencia", competencias)
          .in("situacao", ["em_aberto", "em_atraso"])
          .order("competencia", { ascending: true })
          .order("id", { ascending: true })
          .range(inicio, inicio + TAMANHO_PAGINA_GERACAO - 1);
        const { data: primeiraPaginaAbertos, error: erroAbertos } = await consultaAbertos(0);
        if (erroAbertos) throw erroAbertos;
        const lancamentosAbertos: MensalidadeRow[] = [
          ...((primeiraPaginaAbertos || []) as MensalidadeRow[]),
        ];
        for (
          let inicio = TAMANHO_PAGINA_GERACAO;
          (primeiraPaginaAbertos || []).length === TAMANHO_PAGINA_GERACAO;
          inicio += TAMANHO_PAGINA_GERACAO
        ) {
          const { data: pagina, error: erroPagina } = await consultaAbertos(inicio);
          if (erroPagina) throw erroPagina;
          lancamentosAbertos.push(...((pagina || []) as MensalidadeRow[]));
          if ((pagina || []).length < TAMANHO_PAGINA_GERACAO) break;
        }

        const atualizacoes = lancamentosAbertos.flatMap((lancamento: MensalidadeRow) => {
          const competencia = String(lancamento.competencia || "").slice(0, 10);
          const chave = `${competencia}|${String(lancamento.socio_id)}`;
          if (!chavesCobraveis.has(chave)) return [];
          const socioIndividual = sociosPorId.get(String(lancamento.socio_id));
          if (!socioIndividual || !usaValorIndividual(socioIndividual)) return [];

          const valorCorreto = Number(Number(socioIndividual.valor_mensalidade || 0).toFixed(2));
          const valorAtual = Number(lancamento.valor_base ?? lancamento.valor ?? 0);
          if (Math.abs(valorAtual - valorCorreto) < 0.005) return [];

          const tarifa = Number(lancamento.tarifa_pagamento || 0);
          const multa = Number(lancamento.multa || 0);
          const juros = Number(lancamento.juros || 0);
          const desconto = Number(lancamento.desconto || 0);
          const total = Math.max(0, valorCorreto + tarifa + multa + juros - desconto);
          return [{
            id: lancamento.id,
            patch: {
              valor: valorCorreto,
              valor_base: valorCorreto,
              total_cobrado: Number(total.toFixed(2)),
            },
          }];
        });

        // Atualizações são independentes; executamos em pequenos grupos para
        // reduzir latência sem disparar centenas de requisições simultâneas.
        const TAMANHO_CONCORRENCIA = 10;
        for (let inicio = 0; inicio < atualizacoes.length; inicio += TAMANHO_CONCORRENCIA) {
          const grupo = atualizacoes.slice(inicio, inicio + TAMANHO_CONCORRENCIA);
          const resultados = await Promise.all(grupo.map((item) =>
            db
              .from("mensalidades")
              .update(item.patch)
              .eq("id", item.id)
              .in("situacao", ["em_aberto", "em_atraso"])
          ));
          const falha = resultados.find((resultado) => resultado.error);
          if (falha?.error) throw falha.error;
          atualizacoesIndividuais += grupo.length;
        }
      }

      const novos: NovaMensalidadeRow[] = [];
      const quantidadePorCompetencia: Record<string, number> = {};
      for (const competencia of competencias) {
        const cobraveisDoMes = cobraveisPorCompetencia.get(competencia) || [];
        const novosDoMes = cobraveisDoMes
          .filter((socio) => !existentes.has(`${competencia}|${String(socio.id)}`) && !reservadasPorAcordo.has(`${competencia}|${String(socio.id)}`))
          .map((socio) => {
            const config = configuracaoParaCompetencia(socio.tipo_socio, competencia);
            const valor = valorMensalidadeEfetivo(socio, config);
            const dia = config?.dia_vencimento
              ? Number(config.dia_vencimento)
              : Number(socio.dia_vencimento || 10);
            const tipoPagamentoOriginal = socio.tipo_pagamento || null;
            const tipoPagamento = tipoPagamentoPersistivel(tipoPagamentoOriginal);
            const vencimento = dataVencimento(competencia, dia);
            const contaBancaria = socio.conta_bancaria_id
              ? mapaContas.get(String(socio.conta_bancaria_id)) || null
              : null;
            const tarifa = valorTarifa(tarifas, tipoPagamentoOriginal, contaBancaria);
            const calculado = calcularCobranca(valor, vencimento, competencia, tarifa, regraCobranca);

            return {
              socio_id: socio.id,
              competencia,
              valor,
              valor_base: valor,
              tarifa_pagamento: calculado.tarifa_pagamento,
              multa: calculado.multa,
              juros: calculado.juros,
              desconto: calculado.desconto,
              total_cobrado: calculado.total_cobrado,
              dias_atraso: calculado.dias_atraso,
              data_vencimento: vencimento,
              situacao: valor === 0 ? "isento" : "em_aberto",
              tipo_pagamento: tipoPagamento,
              conta_pagadora_id: socio.conta_bancaria_id || null,
            };
          });

        quantidadePorCompetencia[competencia] = novosDoMes.length;
        novos.push(...novosDoMes);
      }

      // Inserção mantém lotes de 50 para respeitar limites de payload/timeout.
      const TAMANHO_LOTE = 50;
      let repetidasIgnoradas = 0;
      for (let inicio = 0; inicio < novos.length; inicio += TAMANHO_LOTE) {
        const lote = novos.slice(inicio, inicio + TAMANHO_LOTE);
        const { error: erroInsert } = await db.from("mensalidades").insert(lote);
        if (erroInsert) {
          // 23505 = índice único mensalidade_unica_por_socio_mes: outra geração
          // simultânea já criou alguns registros. Insere um a um, pulando só os repetidos.
          if (erroInsert.code !== "23505") {
            throw new Error(
              `Erro ao gerar o lote ${Math.floor(inicio / TAMANHO_LOTE) + 1}: ${erroInsert.message}`
            );
          }
          for (const item of lote) {
            const { error: erroItem } = await db.from("mensalidades").insert(item);
            if (!erroItem) continue;
            if (erroItem.code === "23505") { repetidasIgnoradas += 1; continue; }
            throw new Error(`Erro ao gerar a mensalidade: ${erroItem.message}`);
          }
        }
      }

      const criadas = novos.length - repetidasIgnoradas;
      const competenciasTexto = competencias.map((competencia) => `${competencia.slice(5, 7)}/${competencia.slice(0, 4)}`);
      return NextResponse.json({
        ok: true,
        criadas,
        atualizadas_individuais: atualizacoesIndividuais,
        por_competencia: quantidadePorCompetencia,
        competencias,
        message: criadas > 0
          ? `${criadas} mensalidade(s) gerada(s) para ${competenciasTexto.join(", ")}.`
          : "Nenhuma nova mensalidade foi gerada. Os registros já existem ou ainda não são devidos pela data de associação.",
      });
    }

    /*
     * =====================================================
     * BAIXA EM LOTE
     * =====================================================
     */
    if (acao === "baixar") {
      const ids: string[] = Array.isArray(body.ids)
        ? body.ids.map((id: unknown) => String(id))
        : [];

      if (ids.length === 0) {
        return NextResponse.json(
          { error: "Selecione ao menos uma mensalidade." },
          { status: 400 }
        );
      }

      const dataPagamento =
        body.data_pagamento ||
        hojeBrasil();
      const tipoPagamento = String(body.tipo_pagamento || "").trim() || null;
      const comprovanteUrl =
        body.comprovante_url === undefined
          ? null
          : body.comprovante_url || null;
      const observacoesPagamento =
        body.observacoes === undefined ? null : body.observacoes || null;

      const FORMAS_PAGAMENTO_PERMITIDAS = new Set([
        "pix",
        "dinheiro",
        "transferencia",
        "debito_em_conta",
        "boleto",
        "cartao",
        "outro",
        "banrisul",
        "sicredi",
        "bb",
      ]);

      if (tipoPagamento && !FORMAS_PAGAMENTO_PERMITIDAS.has(tipoPagamento)) {
        return NextResponse.json(
          { error: `Forma de pagamento inválida: ${tipoPagamento}.` },
          { status: 400 }
        );
      }

      const { data: registros, error: erroBusca } = await db
        .from("mensalidades")
        .select("id,socio_id,competencia,situacao,valor,valor_base,data_vencimento,tipo_pagamento,conta_pagadora_id,comprovante_url,observacoes")
        .in("id", ids);

      if (erroBusca) throw erroBusca;

      const idsJaPagos: string[] = (registros || [])
        .filter((x: MensalidadeRow) => x.situacao === "pago")
        .map((x: MensalidadeRow) => String(x.id));

      const idsParaBaixar = ids.filter(
        (id: string) => !idsJaPagos.includes(id)
      );

      if (idsParaBaixar.length === 0) {
        return NextResponse.json({
          ok: true,
          baixadas: 0,
          message: "As mensalidades selecionadas já estão pagas.",
        });
      }

      const { data: tarifas, error: erroTarifas } = await db
        .from("configuracoes_tarifas_mensalidades")
        .select("*")
        .eq("ativo", true);

      const { data: contasBancarias, error: erroContas } = await db
        .from("contas_bancarias")
        .select("id,nome,banco")
        .eq("ativo", true);

      if (erroContas) throw erroContas;

      const mapaContas = new Map<string, ContaBancariaResumo>(
        (contasBancarias || []).map((c: ContaBancariaResumo): [string, ContaBancariaResumo] => [String(c.id), c])
      );

      if (erroTarifas) throw erroTarifas;

      const { data: cobrancas, error: erroCobrancas } = await db
        .from("configuracoes_cobranca_mensalidades")
        .select("*")
        .eq("ativo", true)
        .order("created_at", { ascending: false })
        .limit(1);

      if (erroCobrancas) throw erroCobrancas;

      const regraCobranca = cobrancas?.[0] || null;

      // Recupera a conta vinculada ao associado para que a baixa também
      // gere automaticamente a entrada correspondente no fluxo financeiro.
      const socioIds: string[] = Array.from(
        new Set((registros || []).map((r: MensalidadeRow) => String(r.socio_id)))
      ) as string[];

      const { data: sociosBaixa, error: erroSociosBaixa } = await db
        .from("socios")
        .select("id,nome,matricula,conta_bancaria_id,tipo_pagamento,responsavel_id,data_associacao,dia_vencimento")
        .in("id", socioIds);

      if (erroSociosBaixa) throw erroSociosBaixa;

      const mapaSociosBaixa = new Map<string, SocioMensalidadeRow>(
        (sociosBaixa || []).map((s: SocioMensalidadeRow): [string, SocioMensalidadeRow] => [String(s.id), s])
      );
      const primeiraCompetenciaPagaBaixa = await carregarMapaPrimeiraCompetenciaPaga(db, socioIds);

      const registrosParaBaixar = (registros || []).filter((r: MensalidadeRow) =>
        idsParaBaixar.includes(String(r.id))
      );

      const anteriorAssociacao = registrosParaBaixar.find((registro: MensalidadeRow) => {
        const socio = mapaSociosBaixa.get(String(registro.socio_id));
        return mensalidadeRegistroAnteriorAAssociacao(
          socio?.data_associacao,
          registro.competencia,
          registro.data_vencimento,
          socio?.dia_vencimento,
          primeiraCompetenciaPagaBaixa.get(String(registro.socio_id)),
        );
      });
      if (anteriorAssociacao) {
        const socio = mapaSociosBaixa.get(String(anteriorAssociacao.socio_id));
        return NextResponse.json(
          { error: `A competência ${String(anteriorAssociacao.competencia || "").slice(0, 7)} é anterior à data de associação de ${socio?.nome || "um dos associados"}. Nenhuma mensalidade deste lote foi baixada.` },
          { status: 409 },
        );
      }

      // Não permite marcar como pago sem uma conta de destino definida.
      const contaRecebimentoSelecionada = String(body.conta_recebimento_id || "").trim();
      const contaSicredi = encontrarContaSicredi((contasBancarias || []) as ContaBancariaResumo[]);
      if (
        contaRecebimentoSelecionada &&
        !mapaContas.has(contaRecebimentoSelecionada)
      ) {
        return NextResponse.json(
          { error: "A conta de recebimento selecionada não existe ou está inativa. Atualize a lista de contas e tente novamente." },
          { status: 400 }
        );
      }

      const formaPagamentoOriginalDoRegistro = (registro: MensalidadeRow) => {
        const socio = mapaSociosBaixa.get(String(registro.socio_id));
        return tipoPagamento || socio?.tipo_pagamento || registro.tipo_pagamento || "dinheiro";
      };

      const contaDestinoDoRegistro = (registro: MensalidadeRow) => {
        const socio = mapaSociosBaixa.get(String(registro.socio_id));
        const formaPagamentoAtual = formaPagamentoOriginalDoRegistro(registro);

        if (contaRecebimentoSelecionada) return contaRecebimentoSelecionada;
        if (ehCobrancaBoleto(formaPagamentoAtual)) return contaSicredi?.id || null;
        return registro.conta_pagadora_id || socio?.conta_bancaria_id || null;
      };

      const semConta = registrosParaBaixar.filter((registro: MensalidadeRow) =>
        !contaDestinoDoRegistro(registro)
      );

      if (semConta.length > 0) {
        const existemBoletosSemContaSicredi = semConta.some((registro: MensalidadeRow) =>
          ehCobrancaBoleto(formaPagamentoOriginalDoRegistro(registro))
        );
        const nomes = semConta
          .map((r: MensalidadeRow) => mapaSociosBaixa.get(String(r.socio_id))?.nome || r.socio_id)
          .join(", ");

        return NextResponse.json(
          {
            error: existemBoletosSemContaSicredi
              ? `Não encontrei uma conta Sicredi ativa para receber o(s) boleto(s). Selecione outra conta de recebimento na baixa ou cadastre a conta Sicredi. Associado(s): ${nomes}.`
              : `Não foi possível registrar a entrada financeira. Cadastre a conta bancária de: ${nomes}.`,
          },
          { status: 400 }
        );
      }

      // Verifica se existe uma entrada financeira ainda ativa para cada
      // mensalidade. Entradas conciliadas que já possuem estorno vinculado
      // permanecem no histórico, mas não podem bloquear uma nova baixa.
      const { data: movimentosExistentes, error: erroMovimentosExistentes } =
        await db
          .from("movimentacoes_financeiras")
          .select("id,origem_id")
          .eq("origem_tipo", "mensalidade")
          .in("origem_id", idsParaBaixar);

      if (erroMovimentosExistentes) throw erroMovimentosExistentes;

      const { data: estornosRelacionados, error: erroEstornosRelacionados } = await db
        .from("movimentacoes_financeiras")
        .select("id,origem_id,observacoes")
        .eq("origem_tipo", "estorno_mensalidade")
        .in("origem_id", idsParaBaixar);

      if (erroEstornosRelacionados) throw erroEstornosRelacionados;

      // Tarifas têm uma chave única própria (tarifa_mensalidade, origem_id).
      // Precisamos preservar e arquivar a tarifa do ciclo estornado também,
      // senão a próxima baixa consegue inserir a receita mas falha ao inserir
      // a nova tarifa bancária.
      const { data: tarifasExistentes, error: erroTarifasExistentes } = await db
        .from("movimentacoes_financeiras")
        .select("id,origem_id,valor,conciliado")
        .eq("origem_tipo", "tarifa_mensalidade")
        .in("origem_id", idsParaBaixar);

      if (erroTarifasExistentes) throw erroTarifasExistentes;

      // Cada estorno registra o ID exato da entrada neutralizada. Guardamos
      // também a mensalidade que teve ciclo estornado para recuperar legados.
      const idsMovimentosEstornados = new Set<string>();
      const idsMensalidadesComEstornoReferenciado = new Set<string>();
      for (const estorno of estornosRelacionados || []) {
        const referencia = String(estorno.observacoes || "").match(/Estorno da entrada financeira ([a-zA-Z0-9-]+)\./);
        if (referencia?.[1]) {
          idsMovimentosEstornados.add(referencia[1]);
          if (estorno.origem_id) idsMensalidadesComEstornoReferenciado.add(String(estorno.origem_id));
        }
      }

      // Migra logicamente entradas de estornos antigos: o lançamento original
      // continua no Financeiro, mas deixa de ocupar a chave única
      // (origem_tipo, origem_id) reservada para a próxima baixa da mensalidade.
      // Isso corrige estornos conciliados realizados antes desta proteção.
      const movimentosJaEstornados = (movimentosExistentes || []).filter(
        (movimento: MovimentoMensalidadeRow) => idsMovimentosEstornados.has(String(movimento.id))
      );
      for (const movimento of movimentosJaEstornados) {
        const { data: arquivado, error: erroArquivamento } = await db
          .from("movimentacoes_financeiras")
          .update({ origem_tipo: "mensalidade_estornada" })
          .eq("id", movimento.id)
          .eq("origem_tipo", "mensalidade")
          .select("id")
          .maybeSingle();

        if (erroArquivamento) throw erroArquivamento;
        if (!arquivado) {
          const { data: estado, error: erroEstado } = await db
            .from("movimentacoes_financeiras")
            .select("origem_tipo")
            .eq("id", movimento.id)
            .maybeSingle();
          if (erroEstado) throw erroEstado;
          if (estado?.origem_tipo !== "mensalidade_estornada") {
            throw new Error("Não foi possível liberar a referência financeira da baixa já estornada. Nenhum novo recebimento foi registrado.");
          }
        }
      }

      const movimentosAtivos = (movimentosExistentes || []).filter(
        (movimento: MovimentoMensalidadeRow) => !idsMovimentosEstornados.has(String(movimento.id))
      );
      const idsComEntrada = new Set(
        movimentosAtivos.map((m: MovimentoMensalidadeRow) => String(m.origem_id))
      );

      const registrosComEntrada = registrosParaBaixar.filter((r: MensalidadeRow) =>
        idsComEntrada.has(String(r.id))
      );

      if (registrosComEntrada.length > 0) {
        const nomes = registrosComEntrada
          .map((r: MensalidadeRow) => mapaSociosBaixa.get(String(r.socio_id))?.nome || r.socio_id)
          .join(", ");

        return NextResponse.json(
          {
            error: `Já existe entrada financeira ativa para: ${nomes}. A baixa foi interrompida para evitar duplicidade.`,
          },
          { status: 409 }
        );
      }

      // Se o ciclo já foi estornado e sua receita não está mais ativa,
      // arquivamos também a tarifa antiga. O registro continua visível no
      // Financeiro como despesa histórica, mas libera a chave única para a
      // tarifa da nova baixa.
      const idsSemEntradaAtivaComEstorno = new Set(
        idsParaBaixar.filter((mensalidadeId: string) =>
          idsMensalidadesComEstornoReferenciado.has(mensalidadeId) && !idsComEntrada.has(mensalidadeId)
        )
      );
      const tarifasLegadasEstornadas = (tarifasExistentes || []).filter(
        (tarifa: MovimentoMensalidadeRow) => idsSemEntradaAtivaComEstorno.has(String(tarifa.origem_id))
      );
      const idsTarifasArquivadas = new Set<string>();

      for (const tarifa of tarifasLegadasEstornadas) {
        const { data: tarifaArquivada, error: erroArquivamentoTarifa } = await db
          .from("movimentacoes_financeiras")
          .update({ origem_tipo: "tarifa_mensalidade_estornada" })
          .eq("id", tarifa.id)
          .eq("origem_tipo", "tarifa_mensalidade")
          .select("id")
          .maybeSingle();

        if (erroArquivamentoTarifa) throw erroArquivamentoTarifa;
        if (tarifaArquivada) idsTarifasArquivadas.add(String(tarifa.id));
        else {
          const { data: estadoTarifa, error: erroEstadoTarifa } = await db
            .from("movimentacoes_financeiras")
            .select("origem_tipo")
            .eq("id", tarifa.id)
            .maybeSingle();
          if (erroEstadoTarifa) throw erroEstadoTarifa;
          if (estadoTarifa?.origem_tipo !== "tarifa_mensalidade_estornada") {
            throw new Error("Não foi possível liberar a tarifa do ciclo estornado. Nenhuma nova baixa foi registrada.");
          }
          idsTarifasArquivadas.add(String(tarifa.id));
        }
      }

      // Uma tarifa já vinculada à mensalidade não deve, por si só, bloquear
      // a baixa. Ela pode ser um lançamento de uma tentativa anterior que
      // falhou antes de confirmar a mensalidade. No processamento abaixo,
      // reaproveitamos esse lançamento e atualizamos seu valor somente se
      // ainda não estiver conciliado, preservando movimentos já conciliados.

      // Validar todo o lote antes de alterar qualquer registro evita uma
      // baixa parcial quando uma das mensalidades está com valor inválido.
      const mensalidadeComValorInvalido = registrosParaBaixar.find((registro: MensalidadeRow) => {
        const valor = Number(registro.valor_base ?? registro.valor ?? 0);
        return !Number.isFinite(valor) || valor <= 0;
      });

      if (mensalidadeComValorInvalido) {
        return NextResponse.json(
          {
            error: `A mensalidade ${String(mensalidadeComValorInvalido.competencia || "").slice(0, 7)} está com valor zerado ou inválido. Corrija o valor antes de registrar o pagamento. Nenhuma mensalidade deste lote foi baixada.`,
          },
          { status: 400 }
        );
      }

      for (const registro of registrosParaBaixar) {
        const socio = mapaSociosBaixa.get(String(registro.socio_id));
        const tipoPagamentoOriginal = formaPagamentoOriginalDoRegistro(registro);
        const formaPagamento = tipoPagamentoPersistivel(tipoPagamentoOriginal) || "dinheiro";
        const contaId = contaDestinoDoRegistro(registro);

        // A tarifa segue a forma de cobrança atual (ou a exceção informada
        // nesta baixa), não a conta em que o dinheiro foi recebido. Para
        // débito em conta, a instituição vem do banco vinculado ao associado.
        const contaTarifaId = socio?.conta_bancaria_id || registro.conta_pagadora_id || null;
        const contaTarifa = contaTarifaId ? mapaContas.get(String(contaTarifaId)) || null : null;

        const valorBase = Number(
          registro.valor_base ?? registro.valor ?? 0
        );

        const tarifaExistente = (tarifasExistentes || []).find(
          (tarifa: MovimentoMensalidadeRow) => String(tarifa.origem_id) === String(registro.id)
        );
        const tarifaConfiguradaAtual = valorTarifa(
          tarifas || [],
          tipoPagamentoOriginal,
          contaTarifa
        );

        // Se já existe uma tarifa não conciliada vinculada a esta mensalidade,
        // sincronizamos seu valor com o cadastro bancário atual e a reutilizamos.
        // Se já foi conciliada, preservamos o valor efetivamente registrado no
        // Financeiro para não reescrever histórico bancário.
        let tarifaParaCalculo = tarifaConfiguradaAtual;
        if (tarifaExistente) {
          if (tarifaExistente.conciliado) {
            tarifaParaCalculo = Number(tarifaExistente.valor ?? tarifaConfiguradaAtual);
          } else if (Number(tarifaExistente.valor || 0) !== tarifaConfiguradaAtual) {
            const { error: erroAtualizacaoTarifa } = await db
              .from("movimentacoes_financeiras")
              .update({ valor: tarifaConfiguradaAtual })
              .eq("id", tarifaExistente.id)
              .eq("origem_tipo", "tarifa_mensalidade");

            if (erroAtualizacaoTarifa) throw erroAtualizacaoTarifa;
          }
        }

        const calculado = calcularCobranca(
          valorBase,
          registro.data_vencimento || null,
          String(dataPagamento),
          tarifaParaCalculo,
          regraCobranca
        );

        // Registra primeiro os movimentos financeiros. A mensalidade só muda
        // para PAGO depois que a receita e, quando aplicável, a tarifa forem
        // gravadas com sucesso. Assim um erro de índice único não deixa um
        // pagamento sem entrada correspondente no Financeiro.
        const { data: entradaCriada, error: erroEntrada } = await db
          .from("movimentacoes_financeiras")
          .insert({
            conta_bancaria_id: contaId,
            conta_destino_id: null,
            grupo_transferencia: null,
            tipo: "entrada",
            categoria: "Mensalidade",
            descricao: `Mensalidade ${registro.competencia ? String(registro.competencia).slice(0, 7) : ""} - ${socio?.nome || "Associado"}`,
            // A receita da Sociedade é o valor-base da mensalidade, sem somar
            // a tarifa bancária cobrada do associado.
            valor: Number(valorBase || 0),
            data_movimentacao: dataPagamento,
            forma_pagamento: formaPagamento,
            origem_tipo: "mensalidade",
            origem_id: registro.id,
            socio_id: registro.socio_id,
            dependente_id: null,
            created_by: auth.usuario.id,
            comprovante_url: comprovanteUrl,
            conciliado: false,
            data_conciliacao: null,
            observacoes: observacoesPagamento,
          })
          .select("id")
          .single();

        if (erroEntrada) throw erroEntrada;
        if (!entradaCriada?.id) {
          throw new Error("A receita não retornou um identificador financeiro. A mensalidade permaneceu sem baixa.");
        }

        let tarifaCriadaId: string | null = null;
        if (calculado.tarifa_pagamento > 0 && !tarifaExistente) {
          const { data: tarifaCriada, error: erroTarifa } = await db
            .from("movimentacoes_financeiras")
            .insert({
              conta_bancaria_id: contaId,
              conta_destino_id: null,
              grupo_transferencia: null,
              tipo: "saida",
              categoria: "Tarifa bancária",
              descricao: `Tarifa ${formaPagamento} - Mensalidade ${registro.competencia ? String(registro.competencia).slice(0, 7) : ""} - ${socio?.nome || "Associado"}`,
              valor: Number(calculado.tarifa_pagamento || 0),
              data_movimentacao: dataPagamento,
              forma_pagamento: formaPagamento,
              origem_tipo: "tarifa_mensalidade",
              origem_id: registro.id,
              socio_id: registro.socio_id,
              dependente_id: null,
              created_by: auth.usuario.id,
              comprovante_url: null,
              conciliado: false,
              data_conciliacao: null,
              observacoes: "Tarifa bancária repassada ao associado.",
            })
            .select("id")
            .single();

          if (erroTarifa || !tarifaCriada?.id) {
            const detalheErroTarifa = erroTarifa?.message || "a resposta não trouxe o identificador da tarifa";
            const { error: erroLimpezaEntrada } = await db
              .from("movimentacoes_financeiras")
              .delete()
              .eq("id", entradaCriada.id);
            if (erroLimpezaEntrada) {
              throw new Error(`A tarifa bancária não foi registrada (${detalheErroTarifa}) e a limpeza da receita provisória também falhou (${erroLimpezaEntrada.message}). Confira o Financeiro antes de tentar novamente.`);
            }
            if (erroTarifa) throw erroTarifa;
            throw new Error("A tarifa bancária não retornou um identificador. A receita provisória foi removida e a mensalidade permaneceu em aberto.");
          }
          tarifaCriadaId = String(tarifaCriada.id);
        }

        // Só confirma a mensalidade após todos os movimentos terem sido
        // gravados. O filtro de situação evita que duas requisições concorrentes
        // confirmem a mesma competência.
        const { data: baixaConfirmada, error: erroBaixa } = await db
          .from("mensalidades")
          .update({
            situacao: "pago",
            data_pagamento: dataPagamento,
            tipo_pagamento: formaPagamento,
            valor_base: valorBase,
            tarifa_pagamento: calculado.tarifa_pagamento,
            multa: calculado.multa,
            juros: calculado.juros,
            desconto: calculado.desconto,
            total_cobrado: calculado.total_cobrado,
            dias_atraso: calculado.dias_atraso,
            comprovante_url: comprovanteUrl,
            observacoes: observacoesPagamento,
          })
          .eq("id", registro.id)
          .in("situacao", ["em_aberto", "em_atraso"])
          .select("id")
          .maybeSingle();

        if (erroBaixa || !baixaConfirmada) {
          const errosLimpeza: string[] = [];
          if (tarifaCriadaId) {
            const { error } = await db.from("movimentacoes_financeiras").delete().eq("id", tarifaCriadaId);
            if (error) errosLimpeza.push(`tarifa: ${error.message}`);
          }
          const { error: erroLimpezaEntrada } = await db
            .from("movimentacoes_financeiras")
            .delete()
            .eq("id", entradaCriada.id);
          if (erroLimpezaEntrada) errosLimpeza.push(`entrada: ${erroLimpezaEntrada.message}`);

          if (errosLimpeza.length > 0) {
            throw new Error(`A mensalidade não foi confirmada. A compensação dos movimentos precisa de conferência: ${errosLimpeza.join("; ")}.`);
          }
          if (erroBaixa) throw erroBaixa;

          const { data: estadoAtual, error: erroEstadoAtual } = await db
            .from("mensalidades")
            .select("situacao")
            .eq("id", registro.id)
            .maybeSingle();
          if (erroEstadoAtual) throw erroEstadoAtual;
          if (estadoAtual?.situacao === "pago") {
            throw new Error(`A mensalidade ${String(registro.competencia || "").slice(0, 7)} já foi registrada por outra operação. Nenhum movimento duplicado foi mantido.`);
          }
          throw new Error("Não foi possível confirmar a baixa. Os movimentos provisórios foram removidos e a mensalidade permaneceu em aberto.");
        }

      }

      return NextResponse.json({
        ok: true,
        baixadas: idsParaBaixar.length,
        ignoradas: idsJaPagos.length,
        message:
          `${idsParaBaixar.length} mensalidade(s) baixada(s).`,
      });
    }

    /*
     * =====================================================
     * ESTORNAR BAIXA
     * =====================================================
     * Reabre a mensalidade e remove a entrada financeira vinculada
     * quando ela ainda não foi conciliada. Se a entrada já estiver
     * conciliada, preservamos o histórico e lançamos uma saída de
     * estorno para neutralizar o efeito no caixa.
     */
    if (acao === "estornar") {
      const id = String(body.id || "").trim();

      if (!id) {
        return NextResponse.json(
          { error: "Mensalidade não informada." },
          { status: 400 }
        );
      }

      const { data: mensalidade, error: erroMensalidade } = await db
        .from("mensalidades")
        .select("id,socio_id,competencia,situacao,data_pagamento,tipo_pagamento,comprovante_url,observacoes,total_cobrado,valor,conta_pagadora_id")
        .eq("id", id)
        .maybeSingle();

      if (erroMensalidade) throw erroMensalidade;

      if (!mensalidade) {
        return NextResponse.json(
          { error: "Mensalidade não encontrada." },
          { status: 404 }
        );
      }

      if (mensalidade.situacao !== "pago") {
        return NextResponse.json(
          { error: "Esta mensalidade não está baixada como paga." },
          { status: 400 }
        );
      }

      const { data: movimentos, error: erroMovimentos } = await db
        .from("movimentacoes_financeiras")
        .select("id,conta_bancaria_id,tipo,valor,conciliado,origem_tipo,origem_id,descricao,observacoes")
        .eq("origem_tipo", "mensalidade")
        .eq("origem_id", id);

      if (erroMovimentos) throw erroMovimentos;

      const { data: estornosExistentes, error: erroEstornos } = await db
        .from("movimentacoes_financeiras")
        .select("id,observacoes")
        .eq("origem_tipo", "estorno_mensalidade")
        .eq("origem_id", id);

      if (erroEstornos) throw erroEstornos;

      // Permite novos ciclos de baixa/estorno: cada estorno neutraliza apenas
      // a entrada original indicada no histórico, sem repetir estornos antigos.
      const idsMovimentosEstornados = new Set<string>();
      for (const estorno of estornosExistentes || []) {
        const referencia = String(estorno.observacoes || "").match(/Estorno da entrada financeira ([a-zA-Z0-9-]+)\./);
        if (referencia?.[1]) idsMovimentosEstornados.add(referencia[1]);
      }

      const movimentosAtivos = (movimentos || []).filter(
        (movimento: MovimentoMensalidadeRow) => !idsMovimentosEstornados.has(String(movimento.id))
      );
      const pendentes = movimentosAtivos.filter(
        (movimento: MovimentoMensalidadeRow) => movimento.conciliado !== true
      );
      const conciliados = movimentosAtivos.filter(
        (movimento: MovimentoMensalidadeRow) => movimento.conciliado === true
      );

      // Entradas ainda pendentes podem ser removidas sem perder
      // conciliação/histórico bancário. Isso faz o valor desaparecer
      // imediatamente do quadro de Entradas, como no caso do Aldoir.
      for (const movimento of pendentes) {
        const { error } = await db
          .from("movimentacoes_financeiras")
          .delete()
          .eq("id", movimento.id);

        if (error) throw error;
      }

      // Se já foi conciliada, preservamos a entrada original no histórico.
      // Ela recebe uma origem arquivada (mensalidade_estornada), liberando a
      // chave única para uma nova baixa sem excluir ou alterar valor/conta/data.
      for (const movimento of conciliados) {
        const { data: estornoCriado, error: erroEstornoCriado } = await db
          .from("movimentacoes_financeiras")
          .insert({
            conta_bancaria_id: movimento.conta_bancaria_id,
            conta_destino_id: null,
            grupo_transferencia: null,
            tipo: "saida",
            categoria: "Estorno de Mensalidade",
            descricao: `Estorno de mensalidade ${String(mensalidade.competencia || "").slice(0, 7)}`,
            valor: Number(movimento.valor || mensalidade.total_cobrado || mensalidade.valor || 0),
            data_movimentacao: hojeBrasil(),
            forma_pagamento: mensalidade.tipo_pagamento || null,
            origem_tipo: "estorno_mensalidade",
            origem_id: id,
            socio_id: mensalidade.socio_id || null,
            dependente_id: null,
            created_by: auth.usuario.id,
            comprovante_url: null,
            conciliado: false,
            data_conciliacao: null,
            observacoes: `Estorno da entrada financeira ${movimento.id}.`,
          })
          .select("id")
          .single();

        if (erroEstornoCriado) throw erroEstornoCriado;

        const { data: origemArquivada, error: erroArquivamentoOrigem } = await db
          .from("movimentacoes_financeiras")
          .update({ origem_tipo: "mensalidade_estornada" })
          .eq("id", movimento.id)
          .eq("origem_tipo", "mensalidade")
          .select("id")
          .maybeSingle();

        if (erroArquivamentoOrigem || !origemArquivada) {
          // Compensação: não deixamos um débito de estorno isolado se a
          // entrada original não puder ser arquivada.
          await db
            .from("movimentacoes_financeiras")
            .delete()
            .eq("id", estornoCriado.id);

          if (erroArquivamentoOrigem) throw erroArquivamentoOrigem;
          throw new Error("Não foi possível arquivar a entrada original do estorno. A mensalidade continua como paga.");
        }
      }

      // A tarifa também possui índice único por mensalidade. Mantemos o débito
      // bancário histórico, mas mudamos apenas sua origem lógica para liberar
      // uma nova tarifa quando a mensalidade for baixada novamente.
      const { data: tarifasDaMensalidade, error: erroTarifasDaMensalidade } = await db
        .from("movimentacoes_financeiras")
        .select("id")
        .eq("origem_tipo", "tarifa_mensalidade")
        .eq("origem_id", id);

      if (erroTarifasDaMensalidade) throw erroTarifasDaMensalidade;

      const idsTarifasDaMensalidade = (tarifasDaMensalidade || []).map((tarifa: { id: string }) => String(tarifa.id));
      if (idsTarifasDaMensalidade.length > 0) {
        const { data: tarifasArquivadas, error: erroArquivamentoTarifas } = await db
          .from("movimentacoes_financeiras")
          .update({ origem_tipo: "tarifa_mensalidade_estornada" })
          .in("id", idsTarifasDaMensalidade)
          .eq("origem_tipo", "tarifa_mensalidade")
          .select("id");

        if (erroArquivamentoTarifas) throw erroArquivamentoTarifas;
        if ((tarifasArquivadas || []).length !== idsTarifasDaMensalidade.length) {
          throw new Error("Não foi possível arquivar todas as tarifas da baixa estornada. Confira o Financeiro antes de tentar novamente.");
        }
      }

      const observacaoAnterior = String(mensalidade.observacoes || "").trim();
      const observacaoEstorno = `Pagamento estornado em ${new Date().toLocaleDateString("pt-BR")} — aguardando nova baixa.`;
      const observacoes = observacaoAnterior
        ? `${observacaoAnterior}\n${observacaoEstorno}`
        : observacaoEstorno;

      const { error: erroUpdate } = await db
        .from("mensalidades")
        .update({
          situacao: "em_aberto",
          data_pagamento: null,
          tipo_pagamento: null,
          comprovante_url: null,
          observacoes,
        })
        .eq("id", id);

      if (erroUpdate) throw erroUpdate;

      return NextResponse.json({
        ok: true,
        mensagemId: id,
        entradas_removidas: pendentes.length,
        estornos_conciliados: conciliados.length,
        tarifas_arquivadas: (tarifasDaMensalidade || []).length,
        message: "Pagamento estornado com sucesso. O histórico financeiro foi preservado e a mensalidade voltou para Em aberto.",
      });
    }

    /*
     * =====================================================
     * MARCAR SEM SALDO (S.S.)
     * =====================================================
     * S.S. é exclusivo para cobranças por débito em conta ou boleto.
     * PIX, dinheiro, transferência e demais formas permanecem em aberto/atraso.
     */
    if (acao === "marcar_sem_saldo") {
      // Permite registrar S.S. diretamente no histórico individual quando a
      // competência ainda não foi gerada. Cria apenas o lançamento desse sócio.
      const socioVirtualId = String(body.socio_id || "").trim();
      const competenciaVirtual = String(body.competencia || "").slice(0, 10);

      if (socioVirtualId && /^\d{4}-\d{2}-01$/.test(competenciaVirtual)) {
        const { data: socioVirtual, error: erroSocioVirtual } = await db
          .from("socios")
          .select("id,nome,categoria,tipo_socio,responsavel_id,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,situacao,ativo,data_associacao")
          .eq("id", socioVirtualId)
          .maybeSingle();

        if (erroSocioVirtual) throw erroSocioVirtual;
        const primeiraCompetenciaPagaVirtual = socioVirtual
          ? (await carregarMapaPrimeiraCompetenciaPaga(db, [socioVirtual.id])).get(String(socioVirtual.id))
          : undefined;
        if (!socioVirtual || !socioElegivelParaMensalidade(socioVirtual)) {
          return NextResponse.json(
            { error: "Este associado não está elegível para cobrança de mensalidade." },
            { status: 400 }
          );
        }

        const pagamentoAssociado = normalizarTexto(socioVirtual.tipo_pagamento || "").replace(/[\s-]+/g, "_");
        const contaIdVirtual = String(socioVirtual.conta_bancaria_id || "").trim();
        const permiteSSVirtual =
          pagamentoAssociado === "boleto" ||
          (Boolean(contaIdVirtual) && [
            "debito_em_conta",
            "debito",
            "debito_em_conta_bancaria",
            "banrisul",
            "sicredi",
            "bb",
            "banco_do_brasil",
          ].includes(pagamentoAssociado));

        if (!permiteSSVirtual) {
          return NextResponse.json(
            { error: "S.S. é permitido somente para débito em conta com banco vinculado ou boleto." },
            { status: 400 }
          );
        }

        const { data: existenteVirtual, error: erroExistenteVirtual } = await db
          .from("mensalidades")
          .select("id,situacao,competencia,data_vencimento")
          .eq("socio_id", socioVirtualId)
          .eq("competencia", competenciaVirtual)
          .maybeSingle();

        if (erroExistenteVirtual) throw erroExistenteVirtual;

        if (existenteVirtual?.situacao === "pago" || existenteVirtual?.situacao === "isento") {
          return NextResponse.json(
            { error: "Esta competência já está paga ou isenta e não pode ser marcada como S.S." },
            { status: 400 }
          );
        }

        if (mensalidadeRegistroAnteriorAAssociacao(
          socioVirtual.data_associacao,
          competenciaVirtual,
          existenteVirtual?.data_vencimento,
          socioVirtual.dia_vencimento,
          primeiraCompetenciaPagaVirtual,
        )) {
          return NextResponse.json(
            { error: "Esta competência é anterior à data de associação e não pode ser marcada como S.S." },
            { status: 409 },
          );
        }

        if (existenteVirtual?.id) {
          const { error: erroUpdateVirtual } = await db
            .from("mensalidades")
            .update({
              situacao: "em_aberto",
              data_pagamento: null,
              motivo: "S.S",
              observacoes: "S.S — Sem saldo",
            })
            .eq("id", existenteVirtual.id);

          if (erroUpdateVirtual) throw erroUpdateVirtual;
        } else {
          const { data: configuracoesVirtual, error: erroConfigsVirtual } = await db
            .from("configuracoes_mensalidades")
            .select("*")
            .eq("ativo", true)
            .order("vigencia_inicio", { ascending: false });
          if (erroConfigsVirtual) throw erroConfigsVirtual;

          const { data: tarifasVirtual, error: erroTarifasVirtual } = await db
            .from("configuracoes_tarifas_mensalidades")
            .select("*")
            .eq("ativo", true);
          if (erroTarifasVirtual) throw erroTarifasVirtual;

          const { data: contaVirtual, error: erroContaVirtual } = await db
            .from("contas_bancarias")
            .select("id,nome,banco")
            .eq("id", contaIdVirtual)
            .maybeSingle();
          if (erroContaVirtual) throw erroContaVirtual;

          const { data: cobrancasVirtual, error: erroCobrancasVirtual } = await db
            .from("configuracoes_cobranca_mensalidades")
            .select("*")
            .eq("ativo", true)
            .order("created_at", { ascending: false })
            .limit(1);
          if (erroCobrancasVirtual) throw erroCobrancasVirtual;

          const configVirtual = escolherConfiguracao(
            configuracoesVirtual || [],
            socioVirtual.tipo_socio,
            competenciaVirtual
          );
          const valorVirtual = valorMensalidadeEfetivo(socioVirtual, configVirtual);
          const diaVirtual = configVirtual?.dia_vencimento
            ? Number(configVirtual.dia_vencimento)
            : Number(socioVirtual.dia_vencimento || 10);
          if (!competenciaPermitidaPelaAssociacao(
            socioVirtual.data_associacao,
            competenciaVirtual,
            diaVirtual,
            primeiraCompetenciaPagaVirtual,
          )) {
            return NextResponse.json({ error: "Esta competência é anterior à data de associação e não pode ser marcada como S.S." }, { status: 409 });
          }
          const vencimentoVirtual = dataVencimento(competenciaVirtual, diaVirtual);
          const tipoPagamentoOriginalVirtual = socioVirtual.tipo_pagamento || null;
          const tipoPagamentoVirtual = tipoPagamentoPersistivel(tipoPagamentoOriginalVirtual);
          const tarifaVirtual = valorTarifa(
            tarifasVirtual || [],
            tipoPagamentoOriginalVirtual,
            contaVirtual || null
          );
          const calculadoVirtual = calcularCobranca(
            valorVirtual,
            vencimentoVirtual,
            competenciaVirtual,
            tarifaVirtual,
            cobrancasVirtual?.[0] || null
          );

          const { error: erroInsertVirtual } = await db
            .from("mensalidades")
            .insert({
              socio_id: socioVirtualId,
              competencia: competenciaVirtual,
              valor: valorVirtual,
              valor_base: valorVirtual,
              tarifa_pagamento: calculadoVirtual.tarifa_pagamento,
              multa: calculadoVirtual.multa,
              juros: calculadoVirtual.juros,
              desconto: calculadoVirtual.desconto,
              total_cobrado: calculadoVirtual.total_cobrado,
              dias_atraso: calculadoVirtual.dias_atraso,
              data_vencimento: vencimentoVirtual,
              situacao: "em_aberto",
              tipo_pagamento: tipoPagamentoVirtual,
              conta_pagadora_id: socioVirtual.conta_bancaria_id || null,
              motivo: "S.S",
              observacoes: "S.S — Sem saldo",
            });
          if (erroInsertVirtual) throw erroInsertVirtual;
        }

        return NextResponse.json({
          ok: true,
          marcadas: 1,
          message: "Competência registrada como S.S. — Sem saldo.",
        });
      }

      const ids: string[] = Array.isArray(body.ids)
        ? body.ids.map((id: unknown) => String(id)).filter(Boolean)
        : [];

      if (ids.length === 0) {
        return NextResponse.json(
          { error: "Selecione ao menos uma mensalidade." },
          { status: 400 }
        );
      }

      const { data: registros, error: erroBusca } = await db
        .from("mensalidades")
        .select("id,socio_id,competencia,data_vencimento,situacao,tipo_pagamento,conta_pagadora_id")
        .in("id", ids);

      if (erroBusca) throw erroBusca;

      const registrosEncontrados = registros || [];
      const socioIds: string[] = Array.from(
        new Set(registrosEncontrados.map((r: MensalidadeRow) => String(r.socio_id)).filter(Boolean))
      ) as string[];

      const { data: sociosSS, error: erroSociosSS } = await db
        .from("socios")
        .select("id,tipo_pagamento,conta_bancaria_id,data_associacao,dia_vencimento")
        .in("id", socioIds);

      if (erroSociosSS) throw erroSociosSS;

      const mapaSociosSS = new Map<string, SocioMensalidadeRow>(
        (sociosSS || []).map((s: SocioMensalidadeRow): [string, SocioMensalidadeRow] => [String(s.id), s])
      );
      const primeiraCompetenciaPagaSS = await carregarMapaPrimeiraCompetenciaPaga(db, socioIds);
      const mensalidadeAnteriorAssociacao = registrosEncontrados.find((r: MensalidadeRow) => {
        const socio = mapaSociosSS.get(String(r.socio_id));
        return mensalidadeRegistroAnteriorAAssociacao(
          socio?.data_associacao,
          r.competencia,
          r.data_vencimento,
          socio?.dia_vencimento,
          primeiraCompetenciaPagaSS.get(String(r.socio_id)),
        );
      });
      if (mensalidadeAnteriorAssociacao) {
        return NextResponse.json({ error: "Esta competência é anterior à data de associação e não pode ser marcada como S.S." }, { status: 409 });
      }

      function cobrancaPermiteSS(registro: MensalidadeRow) {
        const socio = mapaSociosSS.get(String(registro.socio_id));
        const pagamentoAssociado = normalizarTexto(socio?.tipo_pagamento || "").replace(/[\s-]+/g, "_");
        const pagamentoRegistro = normalizarTexto(registro.tipo_pagamento || "").replace(/[\s-]+/g, "_");
        const pagamento = pagamentoAssociado || pagamentoRegistro;
        const contaId = String(
          registro.conta_pagadora_id || socio?.conta_bancaria_id || ""
        ).trim();

        if (pagamento === "boleto") return true;

        if (
          pagamento === "debito_em_conta" ||
          pagamento === "debito" ||
          pagamento === "debito_em_conta_bancaria" ||
          pagamento === "banrisul" ||
          pagamento === "sicredi" ||
          pagamento === "bb" ||
          pagamento === "banco_do_brasil"
        ) {
          return Boolean(contaId);
        }

        return false;
      }

      const inelegiveis = registrosEncontrados.filter(
        (r: MensalidadeRow) => !cobrancaPermiteSS(r)
      );

      if (inelegiveis.length > 0) {
        const nomes = inelegiveis
          .map((r: MensalidadeRow) => {
            const socio = mapaSociosSS.get(String(r.socio_id));
            return socio?.nome || r.id;
          })
          .join(", ");

        return NextResponse.json(
          {
            error:
              `S.S. é permitido somente para débito em conta ou boleto. Não foi possível marcar: ${nomes}.`,
          },
          { status: 400 }
        );
      }

      const idsElegiveis = registrosEncontrados
        .filter((r: MensalidadeRow) => r.situacao !== "pago" && r.situacao !== "isento")
        .map((r: MensalidadeRow) => String(r.id));

      if (idsElegiveis.length === 0) {
        return NextResponse.json({
          ok: true,
          marcadas: 0,
          message: "Nenhuma mensalidade elegível para marcar como S.S.",
        });
      }

      const { error: erroUpdate } = await db
        .from("mensalidades")
        .update({
          situacao: "em_aberto",
          data_pagamento: null,
          motivo: "S.S",
          observacoes: "S.S — Sem saldo",
        })
        .in("id", idsElegiveis);

      if (erroUpdate) throw erroUpdate;

      return NextResponse.json({
        ok: true,
        marcadas: idsElegiveis.length,
        message: `${idsElegiveis.length} mensalidade(s) marcada(s) como S.S. — Sem saldo.`,
      });
    }

    /*
     * =====================================================
     * DESFAZER MARCAÇÃO S.S. — SEM SALDO
     * =====================================================
     * Remove somente os marcadores criados pela ação S.S. Não altera
     * situação, vencimento, forma de cobrança, valores ou movimentos.
     */
    if (acao === "desfazer_sem_saldo") {
      const id = String(body.id || "").trim();
      if (!id) {
        return NextResponse.json(
          { error: "Mensalidade não informada." },
          { status: 400 }
        );
      }

      const { data: registro, error: erroBusca } = await db
        .from("mensalidades")
        .select("id,situacao,motivo,observacoes")
        .eq("id", id)
        .maybeSingle();

      if (erroBusca) throw erroBusca;
      if (!registro) {
        return NextResponse.json(
          { error: "Mensalidade não encontrada." },
          { status: 404 }
        );
      }
      if (registro.situacao === "pago" || registro.situacao === "isento") {
        return NextResponse.json(
          { error: "Somente uma mensalidade em aberto marcada como S.S pode ter essa marcação removida." },
          { status: 409 }
        );
      }

      const motivo = normalizarTexto(registro.motivo || "");
      const observacoes = normalizarTexto(registro.observacoes || "");
      const motivoEhSS = motivo === "s.s" || motivo === "ss";
      const observacaoEhSS =
        observacoes === "s.s — sem saldo" || observacoes === "s.s - sem saldo";

      if (!motivoEhSS && !observacaoEhSS) {
        return NextResponse.json(
          { error: "Esta mensalidade não possui uma marcação S.S ativa para desfazer." },
          { status: 409 }
        );
      }

      const patch: Record<string, unknown> = {};
      if (motivoEhSS) patch.motivo = null;
      if (observacaoEhSS) patch.observacoes = null;

      const { error: erroUpdate } = await db
        .from("mensalidades")
        .update(patch)
        .eq("id", id)
        .neq("situacao", "pago")
        .neq("situacao", "isento");

      if (erroUpdate) throw erroUpdate;

      return NextResponse.json({
        ok: true,
        message: "Marcação S.S removida. A mensalidade permanece em aberto e será exibida como Em aberto ou Atrasada conforme o vencimento. Nenhuma movimentação financeira foi alterada.",
      });
    }

    /*
     * =====================================================
     * ATUALIZAR MENSALIDADE
     * =====================================================
     */
    if (acao === "atualizar") {
      const id = String(body.id || "");

      if (!id) {
        return NextResponse.json(
          { error: "Mensalidade não informada." },
          { status: 400 }
        );
      }

      const patch: Record<string, unknown> = {};
      const campos = [
        "situacao",
        "valor",
        "data_pagamento",
        "tipo_pagamento",
        "observacoes",
        "motivo",
        "data_ocorrencia",
      ];

      for (const campo of campos) {
        if (body[campo] !== undefined) {
          patch[campo] = body[campo] === "" ? null : body[campo];
        }
      }

      const { error } = await db
        .from("mensalidades")
        .update(patch)
        .eq("id", id);

      if (error) throw error;

      return NextResponse.json({
        ok: true,
        message: "Mensalidade atualizada.",
      });
    }

    /*
     * =====================================================
     * EDITAR TARIFA
     * =====================================================
     */
    if (acao === "tarifa_editar") {
      const tipoPagamento = String(body.tipo_pagamento || "").trim();

      if (!tipoPagamento) {
        return NextResponse.json(
          { error: "Forma de pagamento não informada." },
          { status: 400 }
        );
      }

      const dados = {
        tipo_pagamento: tipoPagamento,
        nome:
          String(body.nome || "").trim() ||
          tipoPagamento,
        valor_tarifa: Number(body.valor_tarifa || 0),
        ativo: body.ativo !== false,
        updated_at: new Date().toISOString(),
      };

      if (dados.valor_tarifa < 0) {
        return NextResponse.json(
          { error: "A tarifa não pode ser negativa." },
          { status: 400 }
        );
      }

      const { data, error } = await db
        .from("configuracoes_tarifas_mensalidades")
        .upsert(dados, { onConflict: "tipo_pagamento" })
        .select()
        .single();

      if (error) throw error;

      return NextResponse.json({
        ok: true,
        tarifa: data,
        message: "Tarifa atualizada com sucesso.",
      });
    }

    /*
     * =====================================================
     * EDITAR REGRAS DE COBRANÇA
     * =====================================================
     */
    if (acao === "cobranca_editar") {
      const dados = {
        nome:
          String(body.nome || "Configuração padrão").trim() ||
          "Configuração padrão",
        multa_tipo:
          body.multa_tipo === "valor"
            ? "valor"
            : "percentual",
        multa_valor: Number(body.multa_valor || 0),
        juros_tipo: [
          "percentual_dia",
          "percentual_mes",
          "valor_dia",
          "valor_mes",
        ].includes(String(body.juros_tipo))
          ? String(body.juros_tipo)
          : "percentual_mes",
        juros_valor: Number(body.juros_valor || 0),
        desconto_tipo:
          body.desconto_tipo === "percentual"
            ? "percentual"
            : "valor",
        desconto_valor: Number(body.desconto_valor || 0),
        dias_tolerancia: Math.max(
          0,
          Number(body.dias_tolerancia || 0)
        ),
        ativo: true,
        updated_at: new Date().toISOString(),
      };

      if (
        dados.multa_valor < 0 ||
        dados.juros_valor < 0 ||
        dados.desconto_valor < 0
      ) {
        return NextResponse.json(
          { error: "Os valores de cobrança não podem ser negativos." },
          { status: 400 }
        );
      }

      const id = String(body.id || "");

      if (id) {
        const { data, error } = await db
          .from("configuracoes_cobranca_mensalidades")
          .update(dados)
          .eq("id", id)
          .select()
          .single();

        if (error) throw error;

        return NextResponse.json({
          ok: true,
          cobranca: data,
          message: "Regras de cobrança atualizadas com sucesso.",
        });
      }

      const { data: existentesCobranca, error: erroBuscaCobranca } =
        await db
          .from("configuracoes_cobranca_mensalidades")
          .select("id")
          .eq("ativo", true)
          .order("created_at", { ascending: false })
          .limit(1);

      if (erroBuscaCobranca) throw erroBuscaCobranca;

      if (existentesCobranca?.[0]?.id) {
        const { data, error } = await db
          .from("configuracoes_cobranca_mensalidades")
          .update(dados)
          .eq("id", existentesCobranca[0].id)
          .select()
          .single();

        if (error) throw error;

        return NextResponse.json({
          ok: true,
          cobranca: data,
          message: "Regras de cobrança atualizadas com sucesso.",
        });
      }

      const { data, error } = await db
        .from("configuracoes_cobranca_mensalidades")
        .insert(dados)
        .select()
        .single();

      if (error) throw error;

      return NextResponse.json({
        ok: true,
        cobranca: data,
        message: "Regras de cobrança criadas com sucesso.",
      });
    }

    /*
     * =====================================================
     * CRIAR CONFIGURAÇÃO
     * =====================================================
     */
    if (acao === "config_criar") {
      const tipoSocio = String(body.tipo_socio || "").trim();
      const nome = String(body.nome || "").trim();
      const valor = Number(body.valor || 0);
      const vigenciaInicio = String(
        body.vigencia_inicio ||
          hojeBrasil()
      );

      if (!tipoSocio || !nome) {
        return NextResponse.json(
          { error: "Informe o tipo e o nome da mensalidade." },
          { status: 400 }
        );
      }

      const { data, error } = await db
        .from("configuracoes_mensalidades")
        .insert({
          tipo_socio: tipoSocio,
          nome,
          valor,
          vigencia_inicio: vigenciaInicio,
          ativo: true,
        })
        .select()
        .single();

      if (error) throw error;

      return NextResponse.json({
        ok: true,
        config: data,
        message: "Configuração criada com sucesso.",
      });
    }

    /*
     * =====================================================
     * EDITAR CONFIGURAÇÃO
     * =====================================================
     */
    if (acao === "config_editar") {
      const id = String(body.id || "");

      if (!id) {
        return NextResponse.json(
          { error: "Configuração não informada." },
          { status: 400 }
        );
      }

      const dados: Record<string, unknown> = {};

      if (body.tipo_socio !== undefined) {
        dados.tipo_socio = body.tipo_socio;
      }
      if (body.nome !== undefined) {
        dados.nome = body.nome;
      }
      if (body.valor !== undefined) {
        dados.valor = Number(body.valor || 0);
      }
      if (body.vigencia_inicio !== undefined) {
        dados.vigencia_inicio = body.vigencia_inicio;
      }

      dados.updated_at = new Date().toISOString();

      const { data, error } = await db
        .from("configuracoes_mensalidades")
        .update(dados)
        .eq("id", id)
        .select()
        .single();

      if (error) throw error;

      return NextResponse.json({
        ok: true,
        config: data,
        message: "Configuração atualizada com sucesso.",
      });
    }

    return NextResponse.json(
      { error: "Operação inválida." },
      { status: 400 }
    );
  } catch (e) {
    return NextResponse.json(
      { error: mensagemErroOperacao(e) },
      { status: 500 }
    );
  }
}
