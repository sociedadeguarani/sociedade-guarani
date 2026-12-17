import { NextResponse } from "next/server";
import { getServiceClient, requireRoles } from "@/lib/guaraniAuth";
import { classificarStatusFinanceiroCarteirinha, dataHojeBrasil, normalizarPoliticaInadimplencia, POLITICA_INADIMPLENCIA_PADRAO, type PoliticaInadimplencia } from "@/lib/politicaInadimplencia";
import { mensalidadeRegistroAnteriorAAssociacao, obterPrimeiraCompetenciaPaga } from "@/lib/competenciaAssociacao";

// The selected column list is built dynamically according to permissions.
// Narrow the fields used by the family and financial calculations below.
type MensalidadeCarteirinha = {
  socio_id: string | null;
  competencia: string | null;
  data_vencimento: string | null;
  situacao: string | null;
  valor: number | string | null;
};

type SocioCarteirinha = {
  [campo: string]: unknown;
  id: string;
  matricula?: string | null;
  nome?: string | null;
  cpf?: string | null;
  situacao?: string | null;
  responsavel_id?: string | null;
  possui_mensalidade?: boolean | null;
  data_associacao?: string | null;
  dia_vencimento?: number | string | null;
  financeiro_status?: string;
  dias_atraso?: number;
  meses_atraso?: number;
  meses_atencao?: number;
  meses_bloqueio?: number;
};

type DependenteCarteirinha = {
  [campo: string]: unknown;
  id: string;
  socio_id: string;
  matricula?: string | null;
  nome?: string | null;
  cpf?: string | null;
  data_nascimento?: string | null;
  exame_medico_validade?: string | null;
  parentesco?: string | null;
  telefone?: string | null;
  whatsapp?: string | null;
  email?: string | null;
  ativo?: boolean | null;
  foto_url?: string | null;
  observacoes?: string | null;
  migrado_para_socio_id?: string | null;
  valor_mensalidade?: number | string | null;
  dia_vencimento?: number | string | null;
  tipo_pagamento?: string | null;
  situacao_financeira?: string | null;
  data_ultimo_pagamento?: string | null;
  possui_mensalidade?: boolean | null;
};

type TemporadaCarteirinha = {
  [campo: string]: unknown;
  id: string;
  tipo?: string | null;
  modalidade?: string | null;
  codigo?: string | null;
  matricula?: string | null;
  inicio?: string | null;
  fim?: string | null;
  situacao?: string | null;
  responsavel_nome?: string | null;
  responsavel_cpf?: string | null;
  responsavel_telefone?: string | null;
  responsavel_email?: string | null;
  valor_total?: number | string | null;
};

type ParticipanteTemporadaCarteirinha = {
  [campo: string]: unknown;
  id: string;
  temporada_id: string;
  socio_id?: string | null;
  papel?: string | null;
  matricula?: string | null;
  nome?: string | null;
  cpf?: string | null;
  telefone?: string | null;
  parentesco?: string | null;
  foto_url?: string | null;
  exame_medico_validade?: string | null;
};

function isPago(situacao: unknown) {
  const status = String(situacao || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return ["pago", "paga", "paid", "quitado", "quitada", "recebido", "recebida", "baixado", "baixada", "confirmado", "confirmada", "compensado", "compensada", "isento", "isenta", "cancelado", "cancelada"].includes(status);
}

async function carregarPolitica(supabase: ReturnType<typeof getServiceClient>): Promise<PoliticaInadimplencia> {
  try {
    const { data, error } = await supabase
      .from("configuracoes_acessos")
      .select("meses_atencao,meses_bloqueio")
      .eq("id", 1)
      .maybeSingle();
    if (error) {
      console.error("Usando política padrão nas carteirinhas:", error.message);
      return POLITICA_INADIMPLENCIA_PADRAO;
    }
    return normalizarPoliticaInadimplencia(data || POLITICA_INADIMPLENCIA_PADRAO);
  } catch (error) {
    console.error("Falha ao carregar política nas carteirinhas:", error);
    return POLITICA_INADIMPLENCIA_PADRAO;
  }
}

function statusPorMensalidades(mensalidades: MensalidadeCarteirinha[], hoje: string) {
  const porPessoaECompetencia = new Map<string, MensalidadeCarteirinha[]>();

  // Uma competência só fica em atraso se nenhum lançamento da competência
  // estiver quitado. Isso evita contar novembro novamente quando há registros
  // duplicados/legados e um deles já foi pago.
  for (const mensalidade of mensalidades) {
    const id = String(mensalidade.socio_id || "");
    const competencia = String(mensalidade.competencia || mensalidade.data_vencimento || "").slice(0, 7);
    if (!id || !/^\d{4}-\d{2}$/.test(competencia)) continue;
    const chave = `${id}:${competencia}`;
    const lista = porPessoaECompetencia.get(chave) || [];
    lista.push(mensalidade);
    porPessoaECompetencia.set(chave, lista);
  }

  const mapa = new Map<string, { competencias: Set<string>; dias: number; valor: number }>();
  for (const [chave, itens] of porPessoaECompetencia) {
    if (itens.some((item) => isPago(item.situacao))) continue;
    const competencia = chave.slice(chave.indexOf(":") + 1);
    const vencimentoInformado = String(itens.find((item) => item.data_vencimento)?.data_vencimento || "").slice(0, 10);
    const vencimento = vencimentoInformado || (competencia < hoje.slice(0, 7) ? `${competencia}-01` : "");
    if (!vencimento || vencimento >= hoje) continue;

    const id = chave.slice(0, chave.indexOf(":"));
    const atual = mapa.get(id) || { competencias: new Set<string>(), dias: 0, valor: 0 };
    atual.competencias.add(competencia);
    atual.valor += Math.max(0, ...itens.map((item) => Number(item.valor || 0)));

    const venc = new Date(`${vencimento}T00:00:00`);
    const h = new Date(`${hoje}T00:00:00`);
    if (!Number.isNaN(venc.getTime())) {
      atual.dias = Math.max(atual.dias, Math.max(0, Math.floor((h.getTime() - venc.getTime()) / 86400000)));
    }
    mapa.set(id, atual);
  }

  return new Map(Array.from(mapa.entries()).map(([id, item]) => [id, {
    quantidade: item.competencias.size,
    dias: item.dias,
    valor: item.valor,
  }]));
}
function statusFinanceiro(quantidade: number, dias: number, politica: PoliticaInadimplencia, temHistorico = true) {
  // Sem cobranças geradas não é possível concluir que a pessoa está em dia.
  const financeiro_status = temHistorico
    ? classificarStatusFinanceiroCarteirinha(quantidade, politica)
    : "sem_lancamentos";

  return {
    financeiro_status,
    dias_atraso: dias,
    meses_atraso: quantidade,
    meses_atencao: politica.meses_atencao,
    meses_bloqueio: politica.meses_bloqueio,
  };
}

function emLotes<T>(lista: T[], tamanho = 100): T[][] {
  const lotes: T[][] = [];

  for (let i = 0; i < lista.length; i += tamanho) {
    lotes.push(lista.slice(i, i + tamanho));
  }

  return lotes;
}

const TAMANHO_PAGINA_CADASTROS = 1000;

type ResultadoPagina<T> = {
  data: T[] | null;
  error: { message: string } | null;
};

/**
 * Lê todas as páginas de uma consulta sem depender do limite máximo do PostgREST.
 * A consulta precisa manter uma ordenação estável antes de aplicar range().
 */
async function consultarTodas<T>(
  consultarPagina: (inicio: number, fim: number) => Promise<ResultadoPagina<T>>,
): Promise<T[]> {
  const registros: T[] = [];

  for (let inicio = 0; ; inicio += TAMANHO_PAGINA_CADASTROS) {
    const { data, error } = await consultarPagina(
      inicio,
      inicio + TAMANHO_PAGINA_CADASTROS - 1,
    );
    if (error) throw new Error(error.message);

    const pagina = data || [];
    registros.push(...pagina);
    if (pagina.length < TAMANHO_PAGINA_CADASTROS) break;
  }

  return registros;
}

function dataHoje() {
  return dataHojeBrasil();
}

function temporadaValida(temporada: TemporadaCarteirinha) {
  const hoje = dataHoje();
  const situacao = String(temporada?.situacao || "").toLowerCase();
  const inicio = String(temporada?.inicio || "").slice(0, 10);
  const fim = String(temporada?.fim || "").slice(0, 10);

  if (["cancelada", "encerrada"].includes(situacao)) return false;
  if (inicio && inicio > hoje) return false;
  if (fim && fim < hoje) return false;
  return true;
}

export async function GET(request: Request) {
  const modoDependentes = new URL(request.url).searchParams.get("modo") === "dependentes";
  const auth = await requireRoles(
    request,
    ["administrador", "administrador_master", "funcionario", "funcionario_inventario", "associado"],
    "menu.carteirinhas"
  );

  if ("response" in auth) return auth.response;

  try {
    const supabase = getServiceClient();
    const permissoes = Array.isArray(auth.usuario.permissoes) ? auth.usuario.permissoes : [];
    const podeVerFinanceiro = auth.usuario.perfil === "administrador_master" || permissoes.includes("socios.ver_financeiro");
    const podeVerExameMedico = auth.usuario.perfil === "administrador_master" || permissoes.includes("socios.ver_exame_medico");
    const politicaInadimplencia = podeVerFinanceiro
      ? await carregarPolitica(supabase)
      : POLITICA_INADIMPLENCIA_PADRAO;
    const hoje = dataHojeBrasil();

    const colunasBase = [
      "id", "matricula", "nome", "cpf", "categoria", "tipo_socio", "situacao",
      "data_associacao", "foto_url", "inicio_temporada", "fim_temporada", "responsavel_id", "parentesco",
    ];
    if (podeVerExameMedico) colunasBase.push("exame_medico_validade");
    if (podeVerFinanceiro) colunasBase.push("possui_mensalidade", "valor_mensalidade", "dia_vencimento");
    const base = colunasBase.join(",");

    const todosSocios = await consultarTodas<SocioCarteirinha>(async (inicio, fim) => {
      const { data, error } = await supabase
        .from("socios")
        .select(base)
        .order("nome")
        .order("id")
        .range(inicio, fim);
      return {
        data: (data || []) as unknown as SocioCarteirinha[],
        error,
      };
    });

    let socios: SocioCarteirinha[] = todosSocios;

    if (auth.usuario.perfil === "associado") {
      const proprio = todosSocios.find((socio) => String(socio.id) === String(auth.usuario.socio_id));
      if (proprio) {
        const familia = new Set<string>([String(proprio.id)]);
        let mudou = true;

        while (mudou) {
          mudou = false;
          for (const socio of todosSocios) {
            if (
              socio.responsavel_id &&
              familia.has(String(socio.responsavel_id)) &&
              !familia.has(String(socio.id))
            ) {
              familia.add(String(socio.id));
              mudou = true;
            }
          }
        }

        socios = todosSocios.filter((socio) => familia.has(String(socio.id)));
      } else {
        socios = [];
      }
    }

    const ids = socios
      .map((s) => s.id)
      .filter(Boolean)
      .map(String);

    let mensalidades: MensalidadeCarteirinha[] = [];
    const sociosComHistorico = new Set<string>();

    // Busca em lotes paralelos para reduzir a espera da tela. Mantém paginação
    // por lote para não perder históricos acima do limite do PostgREST.
    if (podeVerFinanceiro) {
      const lotes = emLotes(ids, 200);
      const resultados = await Promise.all(lotes.map(async (lote) => {
        const registrosLote: MensalidadeCarteirinha[] = [];
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await supabase
            .from("mensalidades")
            .select("id,socio_id,data_vencimento,competencia,situacao,valor")
            .in("socio_id", lote)
            .order("data_vencimento", { ascending: true })
            .order("id", { ascending: true })
            .range(offset, offset + 999);
          if (error) throw error;
          const pagina = data || [];
          registrosLote.push(...pagina);
          if (pagina.length < 1000) break;
        }
        return registrosLote;
      }));
      for (const lote of resultados) mensalidades.push(...lote);
    }

    const sociosPorIdFinanceiro = new Map(socios.map((s) => [String(s.id), s]));
    const mensalidadesPorSocio = new Map<string, MensalidadeCarteirinha[]>();
    for (const mensalidade of mensalidades) {
      const id = String(mensalidade.socio_id || "");
      if (!id) continue;
      const historico = mensalidadesPorSocio.get(id) || [];
      historico.push(mensalidade);
      mensalidadesPorSocio.set(id, historico);
    }
    const primeiraCompetenciaPagaPorSocio = new Map<string, string>();
    for (const [id, historico] of mensalidadesPorSocio) {
      const primeira = obterPrimeiraCompetenciaPaga(historico);
      if (primeira) primeiraCompetenciaPagaPorSocio.set(id, primeira);
    }
    for (const mensalidade of mensalidades) {
      const idSocio = String(mensalidade.socio_id || "");
      const socio = sociosPorIdFinanceiro.get(idSocio);
      const competencia = String(mensalidade.competencia || mensalidade.data_vencimento || "").slice(0, 7);
      if (idSocio && !mensalidadeRegistroAnteriorAAssociacao(
        socio?.data_associacao,
        competencia,
        mensalidade.data_vencimento,
        socio?.dia_vencimento,
        primeiraCompetenciaPagaPorSocio.get(idSocio),
      )) sociosComHistorico.add(idSocio);
    }
    mensalidades = mensalidades.filter((mensalidade) => {
      const idSocio = String(mensalidade.socio_id || "");
      const socio = sociosPorIdFinanceiro.get(idSocio);
      const competencia = String(mensalidade.competencia || mensalidade.data_vencimento || "").slice(0, 7);
      return !mensalidadeRegistroAnteriorAAssociacao(
        socio?.data_associacao,
        competencia,
        mensalidade.data_vencimento,
        socio?.dia_vencimento,
        primeiraCompetenciaPagaPorSocio.get(idSocio),
      );
    });
    // Mensalidades vinculadas a acordos ativos não podem manter o bloqueio
    // financeiro original na carteirinha. Enquanto o acordo estiver em dia,
    // o associado permanece liberado; parcelas do acordo vencidas voltam a
    // aplicar o bloqueio, conforme a regra da portaria.
    let mensalidadesParaCalculo = mensalidades;
    let parcelasAcordoAtrasadasPorSocio = new Map<string, { quantidade: number; dias: number; valor: number }>();
    if (podeVerFinanceiro && ids.length) {
      const [vinculosResult, acordosResult] = await Promise.all([
        supabase.from("acordos_mensalidades_itens")
          .select("mensalidade_id,acordo_id").eq("ativo", true),
        supabase.from("acordos_mensalidades")
          .select("id,socio_id").in("socio_id", ids).eq("situacao", "ativo"),
      ]);
      if (vinculosResult.error) throw vinculosResult.error;
      if (acordosResult.error) throw acordosResult.error;
      const acordosAtivos = acordosResult.data || [];
      const idsAcordosAtivos = new Set(acordosAtivos.map((a) => String(a.id)));
      const mensalidadesEmAcordo = new Set((vinculosResult.data || [])
        .filter((v) => idsAcordosAtivos.has(String(v.acordo_id)))
        .map((v) => String(v.mensalidade_id)));
      mensalidadesParaCalculo = mensalidades.filter((m) => !mensalidadesEmAcordo.has(String((m as MensalidadeCarteirinha & { id?: string }).id || "")));

      if (acordosAtivos.length) {
        const { data: parcelasAtrasadas, error: parcelasError } = await supabase
          .from("acordos_mensalidades_parcelas")
          .select("acordo_id,valor,data_vencimento")
          .in("acordo_id", [...idsAcordosAtivos])
          .eq("situacao", "em_aberto")
          .lt("data_vencimento", hoje);
        if (parcelasError) throw parcelasError;
        const socioPorAcordo = new Map(acordosAtivos.map((a) => [String(a.id), String(a.socio_id)]));
        const acumulado = new Map<string, { quantidade: number; dias: number; valor: number }>();
        for (const parcela of parcelasAtrasadas || []) {
          const socioId = socioPorAcordo.get(String(parcela.acordo_id));
          if (!socioId) continue;
          const atual = acumulado.get(socioId) || { quantidade: 0, dias: 0, valor: 0 };
          atual.quantidade += 1;
          atual.valor += Number(parcela.valor || 0);
          const vencimento = String(parcela.data_vencimento || "").slice(0, 10);
          if (vencimento) {
            const dias = Math.max(0, Math.floor((new Date(`${hoje}T00:00:00`).getTime() - new Date(`${vencimento}T00:00:00`).getTime()) / 86400000));
            atual.dias = Math.max(atual.dias, dias);
          }
          acumulado.set(socioId, atual);
        }
        parcelasAcordoAtrasadasPorSocio = acumulado;
      }
    }
    const atrasosOriginaisPorSocio = podeVerFinanceiro ? statusPorMensalidades(mensalidadesParaCalculo, hoje) : new Map();
    const atrasosPorSocio = new Map<string, { quantidade: number; dias: number; valor: number }>(atrasosOriginaisPorSocio as Map<string, { quantidade: number; dias: number; valor: number }>);
    for (const [socioId, parcelas] of parcelasAcordoAtrasadasPorSocio) {
      const atual = atrasosPorSocio.get(socioId) || { quantidade: 0, dias: 0, valor: 0 };
      atrasosPorSocio.set(socioId, {
        quantidade: atual.quantidade + parcelas.quantidade,
        dias: Math.max(atual.dias, parcelas.dias),
        valor: atual.valor + parcelas.valor,
      });
    }
    // A matrícula familiar é uma segunda forma de vínculo: A = titular, B = cônjuge.
    // Alguns cadastros antigos não têm responsavel_id ou mantêm possui_mensalidade=true
    // por legado; o cônjuge familiar deve mesmo assim herdar o financeiro do titular.
    const socioPorMatricula = new Map(
      socios.map((s) => [String(s.matricula || "").trim().toUpperCase(), s])
    );
    const resultado = socios.map((s) => {
      if (!podeVerFinanceiro) return { ...s, financeiro_status: "restrito" };
      const matricula = String(s.matricula || "").trim().toUpperCase();
      const ehConjugeFamiliar = matricula.endsWith("B");
      const matriculaTitular = ehConjugeFamiliar ? `${matricula.slice(0, -1)}A` : "";
      const titularPorMatricula = ehConjugeFamiliar ? socioPorMatricula.get(matriculaTitular) : null;
      const responsavelId = s.responsavel_id || titularPorMatricula?.id || null;
      // Sócios dependentes com mensalidade própria pagam por conta própria;
      // cônjuges familiares e dependentes sem cobrança própria herdam do responsável.
      const herdaAtrasoResponsavel = ehConjugeFamiliar || (Boolean(responsavelId) && s.possui_mensalidade !== true);
      const alvoId = String(herdaAtrasoResponsavel ? responsavelId : s.id);
      const atraso = atrasosPorSocio.get(alvoId) || { quantidade: 0, dias: 0, valor: 0 };
      return {
        ...s,
        ...statusFinanceiro(atraso.quantidade, atraso.dias, politicaInadimplencia, sociosComHistorico.has(alvoId)),
      };
    });

    // Os dependentes familiares agora ficam na tabela public.dependentes.
    // A tabela socios contém somente quem possui matrícula própria.
    const colunasDependente = [
      "id", "socio_id", "matricula", "nome", "cpf", "data_nascimento", "exame_medico_validade", "parentesco",
      "telefone", "whatsapp", "email", "ativo", "created_at", "updated_at", "foto_url", "observacoes",
      "migrado_para_socio_id",
    ];
    if (podeVerFinanceiro) colunasDependente.push(
      "possui_mensalidade", "valor_mensalidade", "dia_vencimento", "tipo_pagamento", "situacao_financeira", "data_ultimo_pagamento",
    );
    // A coluna de rastreamento da migração é adicionada por uma migração SQL
    // separada. Enquanto o banco ainda não a tiver (por exemplo, em publicação
    // parcial), as carteirinhas e a tela Dependentes devem continuar funcionando.
    const consultarDependentesPagina = async (
      colunas: string[],
      inicio: number,
      fim: number,
    ): Promise<ResultadoPagina<DependenteCarteirinha>> => {
      let query = supabase
        .from("dependentes")
        .select(colunas.join(","))
        .order("nome")
        .order("id")
        .range(inicio, fim);

      if (!modoDependentes) {
        query = query.eq("ativo", true);
      }

      // Associado comum vê somente sua família. Administradores e funcionários
      // podem consultar todos os dependentes.
      if (auth.usuario.perfil === "associado") {
        query = query.eq("socio_id", auth.usuario.socio_id);
      }

      const { data, error } = await query;
      return {
        data: (data || []) as unknown as DependenteCarteirinha[],
        error,
      };
    };

    const consultarDependentesTodas = (colunas: string[]) =>
      consultarTodas<DependenteCarteirinha>((inicio, fim) =>
        consultarDependentesPagina(colunas, inicio, fim)
      );

    let dependentesDb: DependenteCarteirinha[];
    try {
      dependentesDb = await consultarDependentesTodas(colunasDependente);
    } catch (error) {
      if (!/migrado_para_socio_id/i.test(error instanceof Error ? error.message : String(error))) throw error;
      console.warn(
        "A coluna dependentes.migrado_para_socio_id ainda não existe; carregando em modo compatível até aplicar a migração SQL."
      );
      const colunasCompatibilidade = colunasDependente.filter((coluna) => coluna !== "migrado_para_socio_id");
      dependentesDb = await consultarDependentesTodas(colunasCompatibilidade);
    }

    const sociosPorId = new Map(resultado.map((s) => [String(s.id), s]));
    // Evita imprimir duas carteirinhas para a mesma pessoa quando um cadastro
    // legado existe simultaneamente em socios e dependentes. A matrícula própria
    // é a chave mais confiável; CPF normalizado serve como segunda proteção.
    const matriculasSocios = new Set(
      resultado.map((s) => String(s.matricula || "").trim().toUpperCase()).filter(Boolean)
    );
    const cpfsSocios = new Set(
      resultado.map((s) => String(s.cpf || "").replace(/\D/g, "")).filter((cpf) => cpf.length === 11)
    );
    const dependentesAtivosParaCarteirinha = ((dependentesDb || []) as unknown as DependenteCarteirinha[])
      // Cadastros promovidos para sócio permanecem no banco para histórico,
      // mas a carteirinha deve ser emitida somente pelo registro em socios.
      .filter((d) => !d.migrado_para_socio_id)
      .filter((d) => {
        const matricula = String(d.matricula || "").trim().toUpperCase();
        const cpf = String(d.cpf || "").replace(/\D/g, "");
        if (matricula && matriculasSocios.has(matricula)) return false;
        if (cpf.length === 11 && cpfsSocios.has(cpf)) return false;
        return true;
      });
    // Alias com nome histórico mantido para os testes de regressão e clareza
    // na etapa de deduplicação por matrícula/CPF.
    const dependentesSemDuplicidade = dependentesAtivosParaCarteirinha;

    const dependentes = dependentesSemDuplicidade.map((d) => {
      const titular = sociosPorId.get(String(d.socio_id));
      const titularId = String(d.socio_id || "");
      const status: { financeiro_status: string; dias_atraso?: number; meses_atraso?: number; meses_atencao?: number; meses_bloqueio?: number } = !podeVerFinanceiro
        ? { financeiro_status: "restrito" }
        : titular
          ? {
              financeiro_status: titular.financeiro_status || "em_dia",
              dias_atraso: titular.dias_atraso || 0,
              meses_atraso: titular.meses_atraso || 0,
              meses_atencao: titular.meses_atencao || politicaInadimplencia.meses_atencao,
              meses_bloqueio: titular.meses_bloqueio || politicaInadimplencia.meses_bloqueio,
            }
          : { financeiro_status: "restrito", dias_atraso: 0 };

      return {
        id: String(d.id),
        socio_id: titularId,
        migrado_para_socio_id: d.migrado_para_socio_id || null,
        matricula: d.matricula || null,
        nome: d.nome,
        cpf: d.cpf || null,
        parentesco: d.parentesco || null,
        data_nascimento: d.data_nascimento || null,
        telefone: d.telefone || d.whatsapp || null,
        whatsapp: d.whatsapp || null,
        email: d.email || null,
        created_at: d.created_at || null,
        updated_at: d.updated_at || null,
        ...(podeVerFinanceiro ? {
          valor_mensalidade: Number(d.valor_mensalidade || 0),
          dia_vencimento: d.dia_vencimento == null ? null : Number(d.dia_vencimento),
          tipo_pagamento: d.tipo_pagamento || null,
          data_ultimo_pagamento: d.data_ultimo_pagamento || null,
          possui_mensalidade: d.possui_mensalidade === true,
          situacao: d.ativo === false ? "Inativo" : "Ativo",
          ...status,
        } : {
          situacao: d.ativo === false ? "Inativo" : "Ativo",
          financeiro_status: "restrito",
        }),
        observacoes: d.observacoes || null,
        // Situação efetiva: um dependente familiar não pode aparecer ativo
        // quando o titular está inativo, mesmo que a flag própria seja true.
        ativo: d.ativo !== false && String(titular?.situacao || "").trim().toLowerCase() !== "inativo",
        foto_url: d.foto_url || null,
        exame_medico_validade: podeVerExameMedico ? (d.exame_medico_validade || null) : null,
        titular_nome: titular?.nome || null,
        titular_matricula: titular?.matricula || null,
        ...(!podeVerFinanceiro ? {} : {
          dias_atraso: status.dias_atraso,
          meses_atraso: status.meses_atraso,
          meses_atencao: status.meses_atencao,
          meses_bloqueio: status.meses_bloqueio,
        }),
        responsavel_id: titularId,
      };
    });

    // Temporadas são independentes de `socios`: o responsável pode comprar
    // uma temporada sem possuir cadastro de sócio. A carteirinha da temporada
    // usa a matrícula TE e não cria/duplica registro em `socios`.
    let temporadas: Array<Record<string, unknown>> = [];

    if (auth.usuario.perfil !== "associado" && !modoDependentes) {
      const colunasTemporada = ["id", "tipo", "modalidade", "codigo", "matricula", "inicio", "fim", "situacao", "responsavel_nome", "responsavel_cpf", "responsavel_telefone", "responsavel_email"];
      if (podeVerFinanceiro) colunasTemporada.push("valor_total");
      const { data: temporadasDb, error: temporadasError } = await supabase
        .from("temporadas")
        .select(colunasTemporada.join(","))
        .order("inicio", { ascending: false })
        .limit(1000);

      if (temporadasError) throw temporadasError;

      const temporadasRegistros = (temporadasDb || []) as unknown as TemporadaCarteirinha[];
      const idsTemporadas = temporadasRegistros.map((t) => String(t.id));

      const participantesDb: ParticipanteTemporadaCarteirinha[] = [];
      for (const lote of emLotes(idsTemporadas, 100)) {
        if (!lote.length) continue;

        const colunasParticipante = ["id", "temporada_id", "socio_id", "papel", "matricula", "nome", "cpf", "telefone", "parentesco", "foto_url"];
        if (podeVerExameMedico) colunasParticipante.push("exame_medico_validade");
        const { data, error } = await supabase
          .from("temporadas_participantes")
          .select(colunasParticipante.join(","))
          .in("temporada_id", lote)
          .order("papel", { ascending: true })
          .order("nome", { ascending: true });

        if (error) throw error;
        participantesDb.push(...((data || []) as unknown as ParticipanteTemporadaCarteirinha[]));
      }

      const participantesPorTemporada = new Map<string, ParticipanteTemporadaCarteirinha[]>();

      for (const participante of participantesDb) {
        const key = String(participante.temporada_id);
        const lista = participantesPorTemporada.get(key) || [];
        lista.push(participante);
        participantesPorTemporada.set(key, lista);
      }

      temporadas = temporadasRegistros
        .filter(temporadaValida)
        .map((t) => ({
          id: String(t.id),
          tipo: t.tipo,
          modalidade: t.modalidade,
          codigo: t.codigo || null,
          matricula: t.matricula || null,
          inicio: t.inicio || null,
          fim: t.fim || null,
          ...(podeVerFinanceiro ? { valor_total: Number(t.valor_total || 0) } : {}),
          situacao: podeVerFinanceiro ? (t.situacao || "pendente") : "restrito",
          responsavel_nome: t.responsavel_nome || null,
          responsavel_cpf: t.responsavel_cpf || null,
          responsavel_telefone: t.responsavel_telefone || null,
          responsavel_email: t.responsavel_email || null,
          participantes: participantesPorTemporada.get(String(t.id)) || [],
        }));
    }

    return NextResponse.json({
      socios: resultado,
      dependentes,
      temporadas,
      politicaInadimplencia,
      statusResponsaveis: Object.fromEntries(resultado.map((s) => [String(s.id), s.financeiro_status || "restrito"])),
      camposVisiveis: { financeiro: podeVerFinanceiro, exameMedico: podeVerExameMedico },
    });
  } catch (error) {
    console.error("GET /api/carteirinhas:", error);

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Erro ao carregar carteirinhas.",
      },
      { status: 500 }
    );
  }
}
