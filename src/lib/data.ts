import "server-only";

import { isDemoMode } from "@/lib/env";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  tiposDeConversaoDaCarteira,
  tiposDeConversaoDoCliente,
} from "@/lib/ads/conversao-do-cliente";
import { buildTrend, previousPeriod, sumMetrics } from "@/lib/metrics/kpi";
import { buildGoalProgress, periodElapsed } from "@/lib/metrics/goals";
import {
  goalExecutedFrom,
  goalMetricFor,
  type GoalMetric,
  type GoalMetricKey,
} from "@/lib/metrics/goal-metric";
import {
  dataNoBrasil,
  diaDaSemanaNoBrasil,
  inicioDoDiaBR,
  intervaloDoMes,
  mesCorrenteBR,
  segundaDestaSemana,
} from "@/lib/date-br";
import type {
  AdCreative,
  AdPlatform,
  AgencyContract,
  Client,
  ClientFinancials,
  ClientGoal,
  ClientSegment,
  DailyMetric,
  FinancialTransaction,
  MonthlySummary,
  OptimizationEntry,
  Profile,
  RecurringExpense,
  ReportHistory,
  ReportTemplate,
  SocialAccount,
  SocialPostComment,
  SocialPostTarget,
  SocialPostWithRelations,
  TaskWithRelations,
} from "@/types/database";

/**
 * Camada de acesso a dados (DAL).
 *
 * Ponto único onde a aplicação lê do banco. Duas razões:
 *
 *  1. Alternância demo/real fica isolada aqui — nenhuma página precisa
 *     saber se existe Supabase configurado.
 *  2. Toda leitura passa pelo cliente com RLS. Não há caminho "por
 *     fora": o filtro de permissão é do Postgres, não da aplicação, e
 *     por isso não dá para esquecer de aplicá-lo numa query nova.
 *
 * Em demo, os filtros de permissão são simulados em memória para que a
 * diferença entre admin e colaborador seja visível na interface.
 */

/* ------------------------------------------------------------------ */
/* Clientes                                                            */
/* ------------------------------------------------------------------ */

/**
 * Contas da carteira.
 *
 * ENCERRADAS FICAM DE FORA por padrão. Um contrato cancelado não some do
 * sistema — o histórico continua inteiro e a conta é reaberta em um
 * clique —, mas ele também não pode continuar dividindo espaço com
 * quem está sendo operado hoje. Quem quer vê-las pede explicitamente
 * (`/clientes/encerrados`).
 */
export async function getClients(
  agency?: string,
  opts?: { onlyChurned?: boolean; search?: string; segment?: ClientSegment },
): Promise<Client[]> {
  const churn = opts?.onlyChurned ?? false;
  const busca = opts?.search?.trim() ?? "";
  const segmento = opts?.segment;

  if (isDemoMode) {
    const termo = busca.toLowerCase();
    return demoFiltrados(churn, agency, termo, segmento);
  }

  const supabase = await createSupabaseServerClient();
  let query = supabase.from("clients").select("*").order("name");

  query = churn
    ? query.eq("status", "churned")
    : query.neq("status", "churned");

  /* Filtro no BANCO, não em memória: os totais do topo somam sobre esta
     mesma lista, então filtrar depois faria os cards mostrarem uma
     carteira e o resumo somar outra. */
  if (agency) query = query.eq("agency_partner", agency);

  /* Busca no BANCO. Filtrar em memória traria as 46 linhas para depois
     jogar 45 fora, e — pior — os totais somados sobre a lista completa
     discordariam do que a tela mostra.

     `%` escapado: um nome com `%` viraria curinga e devolveria a
     carteira inteira. */
  if (busca) {
    const termo = busca.replace(/[%_]/g, (c) => `\\${c}`);
    query = query.ilike("name", `%${termo}%`);
  }

  if (segmento) query = query.eq("segment", segmento);

  const { data, error } = await query;

  if (error) throw error;
  return (data ?? []) as Client[];
}

/** Espelha em memória o filtro que o Postgres faz, para o modo demo. */
async function demoFiltrados(
  churn: boolean,
  agency: string | undefined,
  termo: string,
  segmento: ClientSegment | undefined,
): Promise<Client[]> {
  const { demoClients } = await import("@/lib/mock/data");
  return demoClients
    .filter((c) => (churn ? c.status === "churned" : c.status !== "churned"))
    .filter((c) => !agency || c.agency_partner === agency)
    .filter((c) => !termo || c.name.toLowerCase().includes(termo))
    .filter((c) => !segmento || c.segment === segmento);
}

export async function getClientBySlug(slug: string): Promise<Client | null> {
  if (isDemoMode) {
    const { demoClients } = await import("@/lib/mock/data");
    return demoClients.find((c) => c.slug === slug) ?? null;
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("clients")
    .select("*")
    .eq("slug", slug)
    .maybeSingle();

  return (data as Client) ?? null;
}

/* ------------------------------------------------------------------ */
/* Métricas                                                            */
/* ------------------------------------------------------------------ */

export async function getMetrics(
  clientId: string,
  start: string,
  end: string,
): Promise<DailyMetric[]> {
  if (isDemoMode) {
    const { demoMetrics } = await import("@/lib/mock/data");
    return demoMetrics.filter(
      (m) =>
        m.client_id === clientId &&
        m.metric_date >= start &&
        m.metric_date <= end,
    );
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("daily_metrics")
    .select("*")
    .eq("client_id", clientId)
    .gte("metric_date", start)
    .lte("metric_date", end)
    .order("metric_date");

  if (error) throw error;
  return (data ?? []) as DailyMetric[];
}

/**
 * Métricas do período + do período anterior equivalente.
 * Uma chamada só, porque todo card de KPI precisa da comparação — pedir
 * separado dobraria o número de round-trips da página.
 */
/* =====================================================================
   Métricas da carteira inteira, em UMA consulta paginada
   ---------------------------------------------------------------------
   `getMetrics` busca um cliente por vez, e quem monta o painel chama
   dentro de um laço. Medido em produção em 22/09/2026, na /performance
   com as funções já em São Paulo:

       0 clientes na tela ....  227ms   (só a base da página)
       2 clientes ...........   271ms
       39 clientes ..........  2.727ms

   O tempo acompanha o número de clientes porque são três consultas por
   cliente — período atual, período anterior e tipos de conversão. Com
   39 contas isso é 117 idas ao banco. O laço é `Promise.all`, então o
   problema não é a ordem: é a quantidade.

   PAGINA DE PROPÓSITO, e isso não é zelo excessivo. O PostgREST corta a
   resposta num teto de linhas (1.000 por padrão no Supabase) e NÃO
   avisa: devolve a página cheia como se fosse o conjunto inteiro. Uma
   consulta única para a carteira passa desse teto com facilidade —
   39 contas × 60 dias × campanhas × duas plataformas —, e sem o laço
   abaixo o painel trocaria lentidão por número errado em silêncio, que
   é um estrago pior.
   ===================================================================== */

const PAGINA = 1000;

export async function metricasDaCarteira(
  clientIds: string[],
  start: string,
  end: string,
): Promise<Map<string, DailyMetric[]>> {
  const porCliente = new Map<string, DailyMetric[]>();
  for (const id of clientIds) porCliente.set(id, []);

  if (clientIds.length === 0) return porCliente;

  if (isDemoMode) {
    const { demoMetrics } = await import("@/lib/mock/data");
    for (const m of demoMetrics) {
      if (!porCliente.has(m.client_id)) continue;
      if (m.metric_date < start || m.metric_date > end) continue;
      porCliente.get(m.client_id)!.push(m);
    }
    return porCliente;
  }

  const supabase = await createSupabaseServerClient();

  for (let offset = 0; ; offset += PAGINA) {
    const { data, error } = await supabase
      .from("daily_metrics")
      .select("*")
      .in("client_id", clientIds)
      .gte("metric_date", start)
      .lte("metric_date", end)
      /* A ordem é a mesma de `getMetrics` — quem soma não depende dela,
         mas quem desenha a linha do tempo depende. Ordenar também torna
         a paginação estável: sem ordem definida, duas páginas podem
         repetir e omitir a mesma linha. */
      .order("metric_date")
      .order("id")
      .range(offset, offset + PAGINA - 1);

    if (error) throw error;

    const linhas = (data ?? []) as DailyMetric[];
    for (const m of linhas) porCliente.get(m.client_id)?.push(m);

    if (linhas.length < PAGINA) break;
  }

  return porCliente;
}

/**
 * O mesmo recorte de `getMetricsWithComparison`, sobre linhas JÁ
 * buscadas — sem tocar no banco.
 *
 * Existe para quem busca a carteira inteira de uma vez e depois precisa
 * dos mesmos totais por cliente. Manter a aritmética aqui, e não na
 * página, é o que garante que o painel e o PDF continuem somando igual:
 * `sumMetrics` com os mesmos tipos de conversão, do mesmo jeito.
 */
export function comparacaoJaBuscada(
  linhas: DailyMetric[],
  periodo: { start: string; end: string },
  anterior: { start: string; end: string; days: number },
  tipos: string[] | undefined,
) {
  const noIntervalo = (m: DailyMetric, a: string, b: string) =>
    m.metric_date >= a && m.metric_date <= b;

  const current = linhas.filter((m) => noIntervalo(m, periodo.start, periodo.end));
  const previous = linhas.filter((m) =>
    noIntervalo(m, anterior.start, anterior.end),
  );

  return {
    current,
    previous,
    currentTotals: sumMetrics(current, tipos),
    previousTotals: sumMetrics(previous, tipos),
    period: { start: periodo.start, end: periodo.end, days: anterior.days },
    previousPeriod: anterior,
  };
}

export async function getMetricsWithComparison(
  clientId: string,
  start: string,
  end: string,
) {
  const prev = previousPeriod(start, end);

  /* Os tipos entram junto da busca: é o que faz o PAINEL mostrar o mesmo
     custo por resultado do PDF. Divergirem seria pior do que os dois
     estarem errados — o gestor abriria o relatório do cliente e veria um
     número que a tela dele nunca mostrou. */
  const [current, previous, tipos] = await Promise.all([
    getMetrics(clientId, start, end),
    getMetrics(clientId, prev.start, prev.end),
    tiposDeConversaoDoCliente(clientId),
  ]);

  return {
    current,
    previous,
    currentTotals: sumMetrics(current, tipos),
    previousTotals: sumMetrics(previous, tipos),
    period: { start, end, days: prev.days },
    previousPeriod: prev,
  };
}

export async function getCreatives(
  clientId: string,
  limit = 6,
): Promise<AdCreative[]> {
  if (isDemoMode) {
    const { demoCreatives } = await import("@/lib/mock/data");
    return demoCreatives
      .filter((c) => c.client_id === clientId && c.is_active)
      .sort((a, b) => b.spend_cents - a.spend_cents)
      .slice(0, limit);
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("ad_creatives")
    .select("*")
    .eq("client_id", clientId)
    .eq("is_active", true)
    .order("spend_cents", { ascending: false })
    .limit(limit);

  if (error) throw error;
  return (data ?? []) as AdCreative[];
}

/* ------------------------------------------------------------------ */
/* Metas                                                               */
/* ------------------------------------------------------------------ */

/** Meta vigente hoje para cada cliente acessível, indexada por client_id. */
export async function getCurrentGoals(): Promise<Map<string, ClientGoal>> {
  const today = new Date().toISOString().slice(0, 10);

  if (isDemoMode) {
    const { demoGoals } = await import("@/lib/mock/data");
    return new Map(
      demoGoals
        .filter((g) => g.period_start <= today && g.period_end >= today)
        .map((g) => [g.client_id, g]),
    );
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("client_goals")
    .select("*")
    .lte("period_start", today)
    .gte("period_end", today);

  if (error) throw error;
  return new Map((data ?? []).map((g) => [g.client_id, g as ClientGoal]));
}

/** Metas cujo período começa num mês específico, indexadas por cliente. */
async function getGoalsForMonth(
  monthStart: string,
): Promise<Map<string, ClientGoal>> {
  if (isDemoMode) {
    const { demoGoals } = await import("@/lib/mock/data");
    return new Map(
      demoGoals
        .filter((g) => g.period_start === monthStart)
        .map((g) => [g.client_id, g]),
    );
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("client_goals")
    .select("*")
    .eq("period_start", monthStart);

  return new Map((data ?? []).map((g) => [g.client_id, g as ClientGoal]));
}

/**
 * Clientes + meta vigente + o que já foi executado no período da meta.
 *
 * O executado é AGREGADO de `daily_metrics`, não lido de uma coluna —
 * é o que garante que o card não divirja do dashboard. A janela usada
 * é a da meta, não os últimos 30 dias, senão "planejado vs executado"
 * compararia períodos diferentes.
 */
export interface ClientWithGoal {
  client: Client;
  goal: ClientGoal | null;
  computedSpendCents: number;
  /** Conversões contadas — sempre presente, seja qual for a meta. */
  computedResults: number;
  computedRevenueCents: number;
  /**
   * Os mesmos totais contados só nas CAMPANHAS DE ORIGEM.
   *
   * Custo e retorno saem daqui, porque é daqui que o PDF os tira. Sem
   * isto a estação de comando mostra um número no cartão e o arquivo
   * que ela gera imprime outro — medido na carteira da Send em
   * 28/08/2026: sete das vinte contas ativas divergiam, a pior delas
   * dizendo R$22,60 onde a conta inteira dá R$48,83.
   *
   * O VOLUME NÃO USA. `computedResults` e `computedRevenueCents`
   * continuam sendo da conta inteira: o pedido que veio da campanha de
   * alcance é pedido de verdade.
   */
  computedOrigem: {
    spendCents: number;
    conversions: number;
    revenueCents: number;
  };
  /**
   * O indicador desta conta. Resolvido no servidor porque depende da
   * unidade GRAVADA na meta, não só do segmento do cliente.
   */
  metric: GoalMetric;
  /** Executado já na unidade de `metric` — o que o card exibe. */
  computedGoalValue: number;
  /** Série de gasto no período da meta, para a sparkline do card. */
  trend: number[];
  /**
   * Quantas linhas de `daily_metrics` a janela tem.
   *
   * ZERO LINHA E ZERO REAL SÃO COISAS DIFERENTES: "a conta não gastou"
   * e "este período nunca foi sincronizado" produzem o mesmo R$ 0,00, e
   * só o segundo é motivo para não enviar relatório nenhum. Sem este
   * número a estação de comando é cega na janela inicial, e um clique
   * manda ao cliente um PDF zerado afirmando que ele não investiu nada
   * no mês.
   */
  linhasDeMetrica: number;
  /**
   * A JANELA QUE FOI SOMADA — não a que alguém escolheu numa tela.
   *
   * Vem junto porque quem consome estes números precisa poder dizer de
   * que intervalo eles são. A tela de Relatórios monta com eles um texto
   * que vai para o cliente final, e sem esta informação ela rotulava a
   * mensagem com um período qualquer: "resumo dos últimos 7 dias"
   * acompanhado do gasto do mês inteiro.
   */
  period: { start: string; end: string };
  /**
   * Progresso JÁ CALCULADO no servidor.
   *
   * Não é recalculado no cliente na primeira renderização de propósito:
   * o cálculo depende de "hoje", e servidor (UTC) e navegador (UTC-3)
   * discordam sobre a data durante três horas por dia — o que produzia
   * divergência de hidratação no marcador de ritmo.
   */
  progress: ReturnType<typeof buildGoalProgress>;
}

/** Uma integração de mídia que precisa de mão humana. */
export interface IntegracaoComProblema {
  clienteNome: string;
  slug: string;
  plataforma: AdPlatform;
  motivo: "token" | "conta" | "erro" | "parada";
  /** Último dado bom. `null` = nunca sincronizou. */
  ate: string | null;
}

/**
 * Integrações de conta ativa/onboarding que pararam de trazer número.
 *
 * POR QUE ISTO PRECISOU EXISTIR. Varredura da carteira da Send em
 * 10/12/2026: 28 de 40 clientes com o Meta em `auth_expired` — alguém
 * trocou a senha do Facebook e isso invalida de uma vez todo token
 * emitido para aquele usuário. O Google da Biank estava vencido desde
 * 09/10. O cron rodava e falhava todo dia desde então, e NADA na tela
 * dizia isso: o erro ficava gravado em `sync_error`, visível só dentro
 * do modal de Configurar, que ninguém abre para ver métrica.
 *
 * O painel seguia mostrando os números da última sincronização boa com
 * a mesma cara de dado fresco. Relatório gerado nesse estado sai com
 * número velho para o cliente final, sem nada indicando isso.
 *
 * Quatro sinais, na ordem em que pedem ação: token vencido
 * (reautorizar), conta não escolhida depois do OAuth (`pending:`),
 * qualquer outro erro, e sync parado há mais de 2 dias sem erro
 * gravado — este último pega a falha que não grava motivo.
 */
export async function getIntegracoesComProblema(): Promise<
  IntegracaoComProblema[]
> {
  if (isDemoMode) return [];

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("client_integrations")
    .select(
      "platform, external_account_id, sync_error, last_synced_at, clients!inner(name, slug, status)",
    )
    .eq("is_active", true)
    .in("clients.status", ["active", "onboarding"]);

  /* Erro do banco não vira lista vazia: um bloco que some em silêncio
     diria "está tudo bem" justamente quando não dá para saber. */
  if (error) throw error;

  const limite = Date.now() - 2 * 86_400_000;
  const lista: IntegracaoComProblema[] = [];

  for (const i of (data ?? []) as unknown as {
    platform: AdPlatform;
    external_account_id: string | null;
    sync_error: string | null;
    last_synced_at: string | null;
    clients: { name: string; slug: string };
  }[]) {
    const conta = i.external_account_id ?? "";
    const motivo = conta.startsWith("pending:")
      ? "conta"
      : i.sync_error?.startsWith("[auth_expired]")
        ? "token"
        : i.sync_error
          ? "erro"
          : !i.last_synced_at || new Date(i.last_synced_at).getTime() < limite
            ? "parada"
            : null;

    if (!motivo) continue;

    lista.push({
      clienteNome: i.clients.name,
      slug: i.clients.slug,
      plataforma: i.platform,
      motivo,
      ate: i.last_synced_at,
    });
  }

  return lista.sort((a, b) =>
    a.clienteNome.localeCompare(b.clienteNome, "pt-BR"),
  );
}

/**
 * Carteira com meta e executado.
 *
 * `month` ("2026-07") fixa o período em vez de usar a meta vigente hoje.
 * Sem ele o comportamento é o de sempre: meta que cobre a data corrente.
 *
 * A janela de métrica passa a ser SEMPRE a do mês pedido, mesmo quando
 * não há meta cadastrada — foi isso que permitiu o mês passado aparecer
 * com investimento e resultados reais e o rótulo de meta vazio, em vez
 * de um card mudo.
 */
export async function getClientsWithGoals(
  month?: string,
  agency?: string,
  opts?: { onlyChurned?: boolean },
): Promise<ClientWithGoal[]> {
  const periodo = month ? intervaloDoMes(month) : null;

  /* Os tipos de conversão da CARTEIRA INTEIRA em duas consultas, antes
     do laço. Dentro dele seriam duas por conta — 70 consultas em 588ms
     contra 2 em 110ms, medido em 28/08/2026. */
  const [clients, goals, tiposPorCliente] = await Promise.all([
    getClients(agency, opts),
    periodo ? getGoalsForMonth(periodo.start) : getCurrentGoals(),
    tiposDeConversaoDaCarteira(),
  ]);

  /* A JANELA É POR CLIENTE — cada um tem o período da sua meta —, então
     a busca em lote precisa de dois passos: descobrir todas as janelas e
     depois buscar a UNIÃO delas numa consulta só, recortando cada
     cliente pela sua.

     Antes era uma consulta por cliente DENTRO do laço: 39 idas ao banco
     nesta carteira, e esta função serve /clientes, /relatorios e
     /clientes/encerrados. O laço é `Promise.all`, então o custo nunca
     foi a ordem — era a quantidade. Mesmo diagnóstico da /performance,
     medido em 22/09/2026.

     O recorte em memória dá o MESMO conjunto que `getMetrics` daria:
     ela filtra por `metric_date` entre start e end, que é o filtro
     aplicado linha a linha lá embaixo. */
  const janelas = clients.map((client) => {
    const goal = goals.get(client.id) ?? null;

    /* Com mês escolhido, a janela é o mês — não o período da meta.
       Do contrário, um mês sem meta cairia no mês corrente e o card
       mostraria número de agosto sob o rótulo de julho. */
    const start = periodo?.start ?? goal?.period_start ?? monthStartISO();
    /* NUNCA ALÉM DE HOJE, e isso é rótulo, não aritmética.
       -------------------------------------------------------------
       A meta vigente vai até o último dia do mês, então em 28/08 esta
       janela terminava em 31/08. A soma não muda — não há linha de
       dia que não aconteceu —, mas `period` é o que a estação de
       comando usa para ABRIR, e ela carimba a janela na capa do PDF e
       na mensagem do WhatsApp. Sem truncar, quem gerasse sem trocar o
       período mandaria ao cliente o mês inteiro com três dias que
       ainda não existiam: o mês fechado, anunciado antes de fechar. */
    const fimBruto = periodo?.end ?? goal?.period_end ?? todayISO();
    const hoje = todayISO();
    return { client, goal, start, end: fimBruto > hoje ? hoje : fimBruto };
  });

  const inicioDaUniao = janelas.reduce<string | null>(
    (menor, j) => (menor === null || j.start < menor ? j.start : menor),
    null,
  );
  const fimDaUniao = janelas.reduce<string | null>(
    (maior, j) => (maior === null || j.end > maior ? j.end : maior),
    null,
  );

  const metricasPorCliente =
    inicioDaUniao && fimDaUniao
      ? await metricasDaCarteira(
          clients.map((c) => c.id),
          inicioDaUniao,
          fimDaUniao,
        )
      : new Map<string, DailyMetric[]>();

  /* Sem `Promise.all`: não sobrou nada a esperar aqui dentro — o banco
     já foi consultado, uma vez, acima. */
  return janelas.map(({ client, goal, start, end }) => {
    const rows = (metricasPorCliente.get(client.id) ?? []).filter(
      (m) => m.metric_date >= start && m.metric_date <= end,
    );
    const totals = sumMetrics(rows, tiposPorCliente.get(client.id));

    /* O segmento diz o padrão; a meta gravada diz a verdade. Sem meta
       no período cai no padrão do segmento, que é o que o card sem
       meta precisa para rotular o número que mostra. */
    const metric = goalMetricFor(client.segment, goal?.results_metric);

    return {
      client,
      goal,
      metric,
      computedSpendCents: totals.spendCents,
      computedResults: totals.conversions,
      computedRevenueCents: totals.revenueCents,
      computedOrigem: {
        spendCents: totals.origem.spendCents,
        conversions: totals.origem.conversions,
        revenueCents: totals.origem.revenueCents,
      },
      computedGoalValue: goalExecutedFrom(metric, totals),
      trend: buildTrend(rows).map((p) => p.spend),
      linhasDeMetrica: rows.length,
      period: { start, end },
      progress: buildGoalProgress({
        goal,
        metric,
        computedSpendCents: totals.spendCents,
        computedConversions: totals.conversions,
        computedRevenueCents: totals.revenueCents,
      }),
    };
  });
}

/**
 * Progresso da meta de UM cliente, para a página dele.
 *
 * Existe separado de `getClientsWithGoals` porque a página do cliente
 * precisa de um, e aquela função varre a carteira inteira — 46 consultas
 * de métrica para usar uma.
 *
 * ⚠️ A JANELA É A DA META, não a do seletor de período da página. São
 * duas leituras diferentes convivendo na mesma tela: os cards do topo
 * respondem "como foram os últimos 30 dias" e mudam com o seletor; a
 * meta responde "onde este MÊS fecha" e não muda. Alimentar a projeção
 * com o total de 90 dias devolveria um número plausível e errado —
 * projetar o fechamento do mês a partir de três meses de gasto.
 */
export async function getClientGoalProgress(client: Client): Promise<{
  progress: ReturnType<typeof buildGoalProgress>;
  /** Início e fim da janela usada — a tela precisa dizer de qual mês fala. */
  period: { start: string; end: string } | null;
} | null> {
  const goals = await getCurrentGoals();
  const goal = goals.get(client.id) ?? null;

  // Sem meta não há projeção: a tela já mostra o alerta de meta ausente.
  if (!goal) return null;

  const rows = await getMetrics(client.id, goal.period_start, goal.period_end);
  const totals = sumMetrics(rows);
  const metric = goalMetricFor(client.segment, goal.results_metric);

  return {
    progress: buildGoalProgress({
      goal,
      metric,
      computedSpendCents: totals.spendCents,
      computedConversions: totals.conversions,
      computedRevenueCents: totals.revenueCents,
    }),
    period: { start: goal.period_start, end: goal.period_end },
  };
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function monthStartISO() {
  const d = new Date();
  d.setDate(1);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------ */
/* Tarefas                                                             */
/* ------------------------------------------------------------------ */

export async function getTasks(options?: {
  clientId?: string;
}): Promise<TaskWithRelations[]> {
  if (isDemoMode) {
    const { demoTasks, demoCurrentUser } = await import("@/lib/mock/data");

    // Espelha em memória o que o RLS faria: colaborador enxerga apenas
    // tarefas em que foi atribuído.
    const visible =
      demoCurrentUser.role === "admin"
        ? demoTasks
        : demoTasks.filter((t) =>
            t.assignees.some((a) => a.id === demoCurrentUser.id),
          );

    return options?.clientId
      ? visible.filter((t) => t.client_id === options.clientId)
      : visible;
  }

  const supabase = await createSupabaseServerClient();

  // O embed traz atribuídos e checklist num único round-trip. As policies
  // de RLS são aplicadas em CADA tabela do embed, inclusive nas aninhadas.
  let query = supabase
    .from("tasks")
    .select(
      `
      *,
      assignees:task_assignees(profile:profiles(*)),
      checklist:task_checklist_items(*),
      client:clients(id, name, brand_primary),
      project:projects(id, name, color)
    `,
    )
    .order("position");

  if (options?.clientId) query = query.eq("client_id", options.clientId);

  const { data, error } = await query;
  if (error) throw error;

  type AssigneeRow = { profile: Profile | null };

  // O embed devolve `[{ profile: {...} }]`; a UI quer `Profile[]`.
  return (data ?? []).map((row) => {
    const { assignees, ...task } = row as unknown as Record<string, unknown> & {
      assignees: AssigneeRow[] | null;
    };
    return {
      ...task,
      assignees: (assignees ?? [])
        .map((entry: AssigneeRow) => entry.profile)
        .filter((profile): profile is Profile => profile !== null),
    };
  }) as unknown as TaskWithRelations[];
}

export async function getTeam(): Promise<Profile[]> {
  if (isDemoMode) {
    const { demoProfiles } = await import("@/lib/mock/data");
    /* O mesmo filtro do ramo real. Sem ele o demo oferecia quem está
       aguardando liberação no seletor de responsável por tarefa — um
       comportamento que a produção não tem. */
    return demoProfiles.filter((p) => p.is_active);
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("profiles")
    .select("*")
    .eq("is_active", true)
    .order("full_name");

  return (data ?? []) as Profile[];
}

/**
 * Equipe INCLUINDO quem está inativo — só para a tela de Configurações.
 *
 * `getTeam` filtra `is_active` porque alimenta seletor de responsável:
 * ninguém deve conseguir atribuir tarefa a quem foi desligado. Mas com
 * cadastro aberto, o inativo virou também "quem está esperando
 * liberação", e com aquele filtro a fila era invisível justamente para
 * quem tem o poder de aprová-la.
 *
 * Os pendentes vêm primeiro: são a única linha desta tela que pede uma
 * decisão, e enterrá-los na ordem alfabética faria a pessoa descobrir
 * que alguém esperava dias depois.
 */
export async function getTeamAll(): Promise<Profile[]> {
  if (isDemoMode) {
    const { demoProfiles } = await import("@/lib/mock/data");
    // Mesma ordem do ramo real: pendentes primeiro.
    return [...demoProfiles].sort(
      (a, b) =>
        Number(a.is_active) - Number(b.is_active) ||
        a.full_name.localeCompare(b.full_name, "pt-BR"),
    );
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("profiles")
    .select("*")
    .order("is_active", { ascending: true })
    .order("full_name");

  return (data ?? []) as Profile[];
}

/* ------------------------------------------------------------------ */
/* Relatórios                                                          */
/* ------------------------------------------------------------------ */

export interface ReportSetupRow {
  id: string;
  name: string;
  logoUrl: string | null;
  brandPrimary: string | null;
  /** Telefone ou JID de grupo. `null` = sem destino cadastrado. */
  whatsappPhone: string | null;
  /** Dia do mês do envio automático, 1–28. */
  reportDay: number | null;
  reportEnabled: boolean;
  /** Resumo semanal em texto — cadência própria, sem PDF. */
  weeklyEnabled: boolean;
  /** Dia do envio semanal: 1=segunda … 7=domingo. */
  weeklyDay: number;
}

/**
 * Quem está pronto para receber relatório automático — e quem não está.
 *
 * Existe porque o agendamento morava SÓ no formulário de cada cliente,
 * um diálogo por vez. Com 47 contas, o resultado medido em 08/08/2026
 * era: 0 com envio ligado, 0 com dia definido, 7 com WhatsApp. O cron
 * nunca teve o que preparar, e a fila de envio nascia vazia todo dia
 * sem que nada na tela dissesse por quê.
 *
 * Só contas ATIVAS: configurar envio para quem cancelou é trabalho que
 * o job vai ignorar.
 */
export async function getReportSetup(): Promise<ReportSetupRow[]> {
  const clients = await getClients();

  return clients
    .filter((c) => c.status === "active")
    .map((c) => ({
      id: c.id,
      name: c.name,
      logoUrl: c.logo_url,
      brandPrimary: c.brand_primary,
      whatsappPhone: c.whatsapp_phone,
      reportDay: c.report_day,
      reportEnabled: c.report_enabled,
      weeklyEnabled: c.weekly_report_enabled,
      weeklyDay: c.weekly_report_day,
    }));
}

export async function getReportTemplates(): Promise<ReportTemplate[]> {
  if (isDemoMode) {
    const { demoTemplates } = await import("@/lib/mock/data");
    return demoTemplates;
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("report_templates")
    .select("*")
    .eq("is_archived", false)
    .order("name");

  return (data ?? []) as ReportTemplate[];
}

/** Template do segmento do cliente, com queda para o genérico. */
export async function getTemplateForClient(
  client: Client,
): Promise<ReportTemplate | null> {
  const templates = await getReportTemplates();

  /* Só o segmento decide. O encadeamento antigo caía num
     `templates[0]` quando não achava — depois que os templates
     genéricos deixaram de existir, isso significava mandar ao cliente
     um PDF de OUTRO nicho, sem erro nenhum. Devolver null faz o
     chamador falhar com mensagem, que é o comportamento correto:
     todo segmento tem template, e não ter é defeito de dado. */
  return (
    templates.find((t) => t.segment === client.segment && t.is_default) ??
    templates.find((t) => t.segment === client.segment) ??
    null
  );
}

export async function getReports(clientId?: string): Promise<ReportHistory[]> {
  if (isDemoMode) {
    const { demoReports } = await import("@/lib/mock/data");
    return clientId
      ? demoReports.filter((r) => r.client_id === clientId)
      : demoReports;
  }

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("report_history")
    .select("*")
    .order("created_at", { ascending: false });

  if (clientId) query = query.eq("client_id", clientId);

  const { data } = await query;
  return (data ?? []) as ReportHistory[];
}

/* ------------------------------------------------------------------ */
/* Financeiro — só admin passa pelo RLS                                */
/* ------------------------------------------------------------------ */

/**
 * Lançamentos e resumo mensal.
 *
 * Não há checagem de papel aqui: a policy `financial_admin_only` faz o
 * banco recusar. Um colaborador recebe erro de privilégio, não uma
 * lista vazia — a diferença importa, porque lista vazia sugeriria "não
 * há lançamentos".
 */
/**
 * Honorário contratado por cliente, indexado por id.
 *
 * Vive em `client_financials`, cuja policy é `app.is_admin()`. Um
 * colaborador recebe lista vazia — não erro —, então o MRR aparece
 * zerado em vez de a página quebrar. É o comportamento certo: a rota
 * `/gestao` já é de admin, e isto é a segunda barreira.
 */
export async function getClientFees(): Promise<Map<string, number>> {
  if (isDemoMode) {
    const { demoClientFinancials } = await import("@/lib/mock/data");
    return new Map(demoClientFinancials.map((f) => [f.client_id, f.monthly_fee_cents]));
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("client_financials")
    .select("client_id, monthly_fee_cents");

  return new Map(
    (data ?? []).map((f) => [f.client_id as string, f.monthly_fee_cents as number]),
  );
}

/* ---------------------------------------------------------------------
   Schema que ainda não foi aplicado

   O código sobe pelo deploy; a migration é rodada à mão no Supabase. Nos
   minutos (ou dias) entre um e outro, a tela pediria uma coluna que não
   existe.

   Sem tratamento isso vira 500 numa página de produção que o menu já
   linka — e o erro no console diz `column client_financials.billing_day
   does not exist`, que só significa alguma coisa para quem escreveu a
   migration. Virar erro TIPADO deixa a tela explicar o que fazer.
   ------------------------------------------------------------------ */

/** 42P01 = tabela não existe. 42703 = coluna não existe. */
const CODIGOS_SCHEMA_PENDENTE = new Set(["42P01", "42703"]);

export class SchemaPendenteError extends Error {
  constructor(detalhe: string) {
    super(detalhe);
    this.name = "SchemaPendenteError";
  }
}

function lancarSeSchemaPendente(error: {
  code?: string;
  message: string;
} | null): void {
  if (!error) return;
  if (CODIGOS_SCHEMA_PENDENTE.has(error.code ?? "")) {
    throw new SchemaPendenteError(error.message);
  }
  throw error;
}

/**
 * Contrato completo por cliente: honorário E dia de vencimento.
 *
 * Separado de `getClientFees` porque os consumidores são diferentes — o
 * KPI de MRR só quer o valor, a tela de recorrência precisa do dia para
 * saber quais contratos o job consegue materializar.
 */
export async function getClientFinancials(): Promise<
  Map<string, ClientFinancials>
> {
  if (isDemoMode) {
    const { demoClientFinancials } = await import("@/lib/mock/data");
    return new Map(demoClientFinancials.map((f) => [f.client_id, f]));
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("client_financials")
    .select("client_id, monthly_fee_cents, tax_id, billing_day");

  /* Diferente de `getClientFees`, que engole o erro de propósito (um
     colaborador vê MRR zerado em vez de a página quebrar): aqui a tela é
     de admin e existe PARA editar estes campos. Lista vazia por falta de
     coluna seria indistinguível de carteira sem contrato. */
  lancarSeSchemaPendente(error);

  return new Map(
    (data ?? []).map((f) => [f.client_id as string, f as ClientFinancials]),
  );
}

/**
 * Contrato de cada agência parceira. Admin apenas, via RLS.
 *
 * Devolve LISTA e não `Map` porque a tela precisa da ordem — e a ordem
 * aqui é alfabética, não por valor: a lista é lida procurando um nome,
 * não comparando honorários.
 *
 * A migration semeia uma linha por agência que já tem cliente na
 * carteira, então lista vazia significa migration pendente, não
 * "nenhuma agência" — daí `lancarSeSchemaPendente` valer aqui também.
 */
export async function getAgencyContracts(): Promise<AgencyContract[]> {
  if (isDemoMode) {
    const { demoAgencyContracts } = await import("@/lib/mock/data");
    return demoAgencyContracts;
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("agency_contracts")
    .select("agency, monthly_fee_cents, billing_day, notes")
    .order("agency");

  lancarSeSchemaPendente(error);
  return (data ?? []) as AgencyContract[];
}

/**
 * Despesas que se repetem todo mês. Admin apenas, via RLS.
 *
 * Inclui as inativas: a tela precisa mostrar o que foi desligado para
 * que dê para religar, e esconder isso faria a assinatura cancelada
 * parecer apagada.
 */
export async function getRecurringExpenses(): Promise<RecurringExpense[]> {
  if (isDemoMode) {
    const { demoRecurringExpenses } = await import("@/lib/mock/finance");
    return demoRecurringExpenses;
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("recurring_expenses")
    .select("*")
    .order("is_active", { ascending: false })
    .order("amount_cents", { ascending: false });

  lancarSeSchemaPendente(error);
  return (data ?? []) as RecurringExpense[];
}

export async function getFinancialData(months = 12): Promise<{
  transactions: FinancialTransaction[];
  monthly: MonthlySummary[];
}> {
  if (isDemoMode) {
    const { demoTransactions, demoMonthlySummary } = await import(
      "@/lib/mock/finance"
    );
    return { transactions: demoTransactions, monthly: demoMonthlySummary(months) };
  }

  const supabase = await createSupabaseServerClient();

  const since = new Date();
  since.setMonth(since.getMonth() - months);

  const [tx, summary] = await Promise.all([
    supabase
      .from("financial_transactions")
      .select("*")
      .gte("due_date", since.toISOString().slice(0, 10))
      .order("due_date", { ascending: false }),
    supabase.rpc("financial_monthly_summary", { p_months: months }),
  ]);

  if (tx.error) throw tx.error;
  if (summary.error) throw summary.error;

  return {
    transactions: (tx.data ?? []) as FinancialTransaction[],
    monthly: (summary.data ?? []) as MonthlySummary[],
  };
}

/* ------------------------------------------------------------------ */
/* Utilitários de período                                              */
/* ------------------------------------------------------------------ */

/** Últimos N dias terminando ontem (hoje ainda não fechou nas plataformas). */
export function lastNDays(n: number) {
  /* Termina ONTEM: o dia corrente ainda está sendo veiculado e entraria
     no gráfico como uma queda que não existe.

     Ancorado no fuso de São Paulo — `new Date()` no servidor da Vercel é
     UTC, e das 21h à meia-noite "ontem" lá já é hoje aqui. */
  const fim = new Date(`${dataNoBrasil()}T12:00:00-03:00`);
  fim.setUTCDate(fim.getUTCDate() - 1);

  const inicio = new Date(fim);
  inicio.setUTCDate(inicio.getUTCDate() - (n - 1));

  return { start: dataNoBrasil(inicio), end: dataNoBrasil(fim) };
}

/* ------------------------------------------------------------------ */
/* Integrações de mídia                                                */
/* ------------------------------------------------------------------ */

export interface IntegrationStatus {
  platform: "meta_ads" | "google_ads";
  connected: boolean;
  /** `pending:*` = OAuth feito, conta de anúncios ainda não escolhida. */
  externalAccountId: string | null;
  displayName: string | null;
  lastSyncedAt: string | null;
  syncError: string | null;
  /** Só 'prepaid' entra no alerta de saldo. */
  billingType: "prepaid" | "postpaid";
  /** Evento do pixel que conta como conversão. null = padrão do segmento. */
  conversionActionType: string | null;
  /** Saldo informado no painel, em centavos. null = nunca informado. */
  fundsCents: number | null;
  fundsRecordedAt: string | null;
  /**
   * Quando a autorização vence. Cópia legível de
   * `integration_secrets.expires_at` — ver a migration 41 sobre por que
   * não se lê a tabela de segredos aqui.
   *
   * `null` no Google é normal: o refresh token de lá não expira.
   */
  tokenExpiresAt: string | null;
}

/**
 * Estado das conexões de um cliente.
 *
 * Lê SÓ `client_integrations`, nunca `integration_secrets`: a tabela de
 * tokens não tem policy alguma e é inacessível fora do service_role. O
 * que a tela precisa saber é se existe conexão e para qual conta — não
 * o segredo.
 */
export async function getClientIntegrations(
  clientId: string,
): Promise<IntegrationStatus[]> {
  const plataformas = ["meta_ads", "google_ads"] as const;

  if (isDemoMode) {
    /* O Meta sai CONECTADO na demonstração, e não é enfeite: metade
       deste card — escolha da conta, conta pré-paga, evento de conversão
       e o estado das permissões do Instagram — só existe dentro do
       `status.connected`. Com as duas plataformas desligadas, a
       demonstração mostrava dois botões "Autorizar" e escondia a tela
       inteira que ela deveria demonstrar.

       O Google fica desligado de propósito, para o estado "não
       conectado" continuar visível em algum lugar. */
    return plataformas.map((platform) => ({
      platform,
      connected: platform === "meta_ads",
      externalAccountId: platform === "meta_ads" ? "act_1029384756" : null,
      displayName: platform === "meta_ads" ? "Verdi — Conta principal" : null,
      lastSyncedAt: null,
      syncError: null,
      billingType: "postpaid" as const,
      conversionActionType: null,
      fundsCents: null,
      fundsRecordedAt: null,
      /* Vence em 9 dias no demo, para o aviso de renovação aparecer —
         ele é invisível o ano inteiro e some justamente na hora de
         demonstrar. */
      tokenExpiresAt:
        platform === "meta_ads"
          ? new Date(Date.now() + 9 * 864e5).toISOString()
          : null,
    }));
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("client_integrations")
    .select(
      "platform, external_account_id, display_name, last_synced_at, sync_error, billing_type, conversion_action_type, funds_cents, funds_recorded_at, token_expires_at",
    )
    .eq("client_id", clientId);

  return plataformas.map((platform) => {
    const linha = (data ?? []).find((i) => i.platform === platform);
    return {
      platform,
      connected: Boolean(linha),
      externalAccountId: (linha?.external_account_id as string) ?? null,
      displayName: (linha?.display_name as string) ?? null,
      lastSyncedAt: (linha?.last_synced_at as string) ?? null,
      syncError: (linha?.sync_error as string) ?? null,
      billingType:
        (linha?.billing_type as "prepaid" | "postpaid") ?? "postpaid",
      conversionActionType:
        (linha?.conversion_action_type as string) ?? null,
      fundsCents: (linha?.funds_cents as number) ?? null,
      fundsRecordedAt: (linha?.funds_recorded_at as string) ?? null,
      tokenExpiresAt: (linha?.token_expires_at as string) ?? null,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Painel individual                                                   */
/* ------------------------------------------------------------------ */

export type GoalHealth = "batendo" | "atencao" | "critico";

export interface MyDashboard {
  /** Contas sob responsabilidade do usuário. */
  myClientIds: string[];
  tasksToday: number;
  tasksWeek: number;
  /** Contagem por faixa de atingimento da meta do período. */
  health: Record<GoalHealth, number>;
  /** As mais urgentes, já ordenadas: vencidas primeiro. */
  urgent: TaskWithRelations[];
}

/**
 * Resumo da operação de QUEM ESTÁ LOGADO.
 *
 * "Minha carteira" é `owner_id` OU vínculo em `client_members` — não a
 * lista de clientes visíveis. Desde que a carteira virou legível por
 * toda a equipe, `getClients()` devolve tudo para todo mundo; usá-la
 * aqui transformaria o painel pessoal num painel da agência.
 *
 * As tarefas já vêm filtradas pelo RLS: um colaborador só enxerga as
 * atribuídas a ele, então não há filtro por usuário nesta função.
 */
export async function getMyDashboard(userId: string): Promise<MyDashboard> {
  const [tasks, goals] = await Promise.all([getTasks(), getCurrentGoals()]);

  const hoje = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const hojeISO = iso(hoje);

  const emSete = new Date(hoje);
  emSete.setDate(emSete.getDate() + 7);
  const semanaISO = iso(emSete);

  const abertas = tasks.filter((t) => t.status !== "done");

  const vence = (t: TaskWithRelations) => t.due_date?.slice(0, 10) ?? null;

  const tasksToday = abertas.filter((t) => {
    const d = vence(t);
    // Atrasada conta como "de hoje": ninguém resolve amanhã o que já
    // venceu, e escondê-la faria o número mentir para menos.
    return d !== null && d <= hojeISO;
  }).length;

  const tasksWeek = abertas.filter((t) => {
    const d = vence(t);
    return d !== null && d <= semanaISO;
  }).length;

  /* Urgentes: vencidas e as com prazo mais próximo. Tarefa sem prazo
     fica fora — ela não é urgente, é indefinida, e misturar as duas
     esconderia o que realmente vence hoje. */
  const urgent = abertas
    .filter((t) => vence(t) !== null)
    .sort((a, b) => (vence(a) ?? "").localeCompare(vence(b) ?? ""))
    .slice(0, 5);

  const myClientIds = await getMyClientIds(userId);

  const { health } = await computeGoalHealth(myClientIds, goals);

  return { myClientIds, tasksToday, tasksWeek, health, urgent };
}

/**
 * Contas do usuário.
 *
 * ⚠️ `client_members` está vazia hoje: nenhuma tela atribui colaborador
 * a cliente, e a RPC de cadastro só grava `owner_id`. Por isso o OR —
 * sem ele, todo colaborador veria carteira zerada.
 */
async function getMyClientIds(userId: string): Promise<string[]> {
  if (isDemoMode) {
    const { demoClients } = await import("@/lib/mock/data");
    return demoClients.filter((c) => c.owner_id === userId).map((c) => c.id);
  }

  const supabase = await createSupabaseServerClient();

  const [{ data: proprias }, { data: vinculos }] = await Promise.all([
    supabase.from("clients").select("id").eq("owner_id", userId),
    supabase.from("client_members").select("client_id").eq("profile_id", userId),
  ]);

  return [
    ...new Set([
      ...(proprias ?? []).map((c) => c.id as string),
      ...(vinculos ?? []).map((m) => m.client_id as string),
    ]),
  ];
}

/**
 * Classifica contas por atingimento da meta do período.
 *
 * O realizado sai de `daily_metrics`, NÃO de
 * `executed_results_override`. O override é a EXCEÇÃO — existe para
 * corrigir a plataforma quando ela erra (lead que era spam, venda
 * fechada por telefone) e é nulo na esmagadora maioria dos casos. Lê-lo
 * como se fosse o valor corrente pinta toda a carteira de vermelho, com
 * um gráfico que parece plausível.
 *
 * Conta sem meta, ou com meta zero, fica FORA da contagem: ela não está
 * batendo nem falhando, e somá-la a qualquer fatia distorceria a leitura.
 */
async function computeGoalHealth(
  clientIds: string[],
  goals: Map<string, ClientGoal>,
): Promise<{ health: Record<GoalHealth, number>; criticos: string[] }> {
  const health: Record<GoalHealth, number> = {
    batendo: 0,
    atencao: 0,
    critico: 0,
  };
  const criticos: string[] = [];

  await Promise.all(
    clientIds.map(async (clientId) => {
      const goal = goals.get(clientId);
      if (!goal || goal.planned_results <= 0) return;

      const rows = await getMetrics(clientId, goal.period_start, goal.period_end);
      const feito =
        goal.executed_results_override ?? sumMetrics(rows).conversions;

      const pct = (feito / goal.planned_results) * 100;

      if (pct >= 80) health.batendo += 1;
      else if (pct >= 50) health.atencao += 1;
      else {
        health.critico += 1;
        criticos.push(clientId);
      }
    }),
  );

  return { health, criticos };
}

export interface AgencyDashboard {
  activeClients: number;
  tasksToday: number;
  tasksWeek: number;
  health: Record<GoalHealth, number>;
  /** Tarefas próximas do vencimento, com quem responde por elas. */
  urgent: TaskWithRelations[];
  /** Contas abaixo de 50% da meta — o que a diretoria precisa ver. */
  atRisk: Client[];
}

/**
 * Visão da agência inteira. Só faz sentido para admin.
 *
 * Não há filtro por usuário aqui: para um admin, `getTasks()` e
 * `getClients()` já devolvem tudo pelo RLS. A separação de perfis
 * acontece em `page.tsx`, que escolhe o painel — este módulo apenas
 * assume que quem chamou tem direito de ver.
 */
export async function getAgencyDashboard(): Promise<AgencyDashboard> {
  const [tasks, clients, goals] = await Promise.all([
    getTasks(),
    getClients(),
    getCurrentGoals(),
  ]);

  const ativos = clients.filter((c) => c.status === "active");

  const hoje = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const hojeISO = iso(hoje);

  const emSete = new Date(hoje);
  emSete.setDate(emSete.getDate() + 7);
  const semanaISO = iso(emSete);

  const abertas = tasks.filter((t) => t.status !== "done");
  const vence = (t: TaskWithRelations) => t.due_date?.slice(0, 10) ?? null;

  // Atrasada conta como "de hoje" — mesma regra do painel individual.
  const tasksToday = abertas.filter((t) => {
    const d = vence(t);
    return d !== null && d <= hojeISO;
  }).length;

  const tasksWeek = abertas.filter((t) => {
    const d = vence(t);
    return d !== null && d <= semanaISO;
  }).length;

  const urgent = abertas
    .filter((t) => vence(t) !== null)
    .sort((a, b) => (vence(a) ?? "").localeCompare(vence(b) ?? ""))
    .slice(0, 6);

  const { health, criticos } = await computeGoalHealth(
    ativos.map((c) => c.id),
    goals,
  );

  return {
    activeClients: ativos.length,
    tasksToday,
    tasksWeek,
    health,
    urgent,
    atRisk: ativos.filter((c) => criticos.includes(c.id)),
  };
}

/* ------------------------------------------------------------------ */
/* Esteira de otimizações                                              */
/* ------------------------------------------------------------------ */

export interface PipelineClient {
  client: Client;
  /** Última rodada registrada, se houver. */
  last: OptimizationEntry | null;
  /** Já foi otimizado nesta semana? */
  doneThisWeek: boolean;
  doneToday: boolean;
}

export interface OptimizationPipeline {
  clients: PipelineClient[];
  /** Dia útil de hoje (1-5), ou null no fim de semana. */
  todayWeekday: number | null;
  counts: {
    comRotina: number;
    hoje: number;
    feitosHoje: number;
    atrasados: number;
  };
}

export async function getOptimizationPipeline(): Promise<OptimizationPipeline> {
  /* Tudo no fuso de São Paulo. O servidor da Vercel roda em UTC: usar
     `new Date()` cru aqui viraria o dia às 21h, e quem registrasse uma
     rodada à noite a veria contada como amanhã. */
  const hoje = new Date();
  const hojeISO = dataNoBrasil(hoje);
  const inicioSemana = segundaDestaSemana(hoje);

  // 0=domingo e 6=sábado não são dia de esteira.
  const diaSemana = diaDaSemanaNoBrasil(hoje);
  const todayWeekday = diaSemana >= 1 && diaSemana <= 5 ? diaSemana : null;

  const clients = (await getClients()).filter(
    (c) => c.optimization_day !== null && c.status === "active",
  );

  const historico = await getOptimizationHistorySince(inicioSemana);

  const pipeline: PipelineClient[] = clients.map((client) => {
    const doCliente = historico.filter((h) => h.client_id === client.id);
    const last = doCliente[0] ?? null;

    return {
      client,
      last,
      doneThisWeek: doCliente.length > 0,
      /* `slice(0, 10)` daria a data em UTC — um registro das 22h de
         segunda apareceria como terça. Converte antes de comparar. */
      doneToday: doCliente.some(
        (h) => dataNoBrasil(h.created_at) === hojeISO,
      ),
    };
  });

  /* "Atrasado" é conta cujo dia JÁ PASSOU nesta semana e que ninguém
     tocou. Contas de dias futuros não são atraso — são agenda —, e
     contá-las transformaria o número num alarme permanente. */
  const atrasados = todayWeekday
    ? pipeline.filter(
        (p) =>
          (p.client.optimization_day ?? 0) < todayWeekday && !p.doneThisWeek,
      ).length
    : 0;

  return {
    clients: pipeline,
    todayWeekday,
    counts: {
      comRotina: pipeline.length,
      hoje: pipeline.filter((p) => p.client.optimization_day === todayWeekday)
        .length,
      feitosHoje: pipeline.filter((p) => p.doneToday).length,
      atrasados,
    },
  };
}

/** Rodadas registradas a partir de uma data, mais recentes primeiro. */
async function getOptimizationHistorySince(
  desdeISO: string,
): Promise<OptimizationEntry[]> {
  if (isDemoMode) {
    const { demoOptimizations } = await import("@/lib/mock/data");
    return demoOptimizations
      .filter((h) => dataNoBrasil(h.created_at) >= desdeISO)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("optimization_history")
    .select("*, collaborator:profiles(id, full_name)")
    .gte("created_at", inicioDoDiaBR(desdeISO))
    .order("created_at", { ascending: false });

  return (data ?? []) as unknown as OptimizationEntry[];
}

/** Histórico completo de uma conta, para a gaveta. */
export async function getClientOptimizations(
  clientId: string,
  limit = 20,
): Promise<OptimizationEntry[]> {
  if (isDemoMode) {
    const { demoOptimizations } = await import("@/lib/mock/data");
    return demoOptimizations
      .filter((h) => h.client_id === clientId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("optimization_history")
    .select("*, collaborator:profiles(id, full_name)")
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(limit);

  return (data ?? []) as unknown as OptimizationEntry[];
}

/* ------------------------------------------------------------------ */
/* Metas mensais                                                       */
/* ------------------------------------------------------------------ */

export interface MonthlyGoalStatus {
  /** "2026-08" */
  referenceMonth: string;
  goal: ClientGoal | null;
  /**
   * Precisa ser definida.
   *
   * NÃO é só "a linha não existe". `create_client_with_setup` grava uma
   * meta zerada quando o cadastro é preenchido sem orçamento — os dois
   * clientes em produção estão assim. Uma verificação por existência
   * diria que a meta está definida e o alerta nunca apareceria.
   */
  needsGoal: boolean;
}

/** Meta do mês corrente e se ela ainda precisa ser preenchida. */
export async function getMonthlyGoalStatus(
  clientId: string,
): Promise<MonthlyGoalStatus> {
  const { referencia, start } = mesCorrenteBR();

  const goal = await (async (): Promise<ClientGoal | null> => {
    if (isDemoMode) {
      const { demoGoals } = await import("@/lib/mock/data");
      return (
        demoGoals.find(
          (g) => g.client_id === clientId && g.period_start === start,
        ) ?? null
      );
    }

    const supabase = await createSupabaseServerClient();
    const { data } = await supabase
      .from("client_goals")
      .select("*")
      .eq("client_id", clientId)
      .eq("period_start", start)
      .maybeSingle();

    return (data as ClientGoal) ?? null;
  })();

  const zerada =
    !goal ||
    (goal.planned_budget_cents === 0 && Number(goal.planned_results) === 0);

  return { referenceMonth: referencia, goal, needsGoal: zerada };
}

export interface GoalHistoryEntry {
  /** "2026-07" */
  month: string;
  plannedBudgetCents: number;
  plannedResults: number;
  executedSpendCents: number;
  executedResults: number;
  /**
   * A unidade DAQUELE mês, não a de hoje.
   *
   * Uma conta que virou a meta de contagem para faturamento tem meses
   * nas duas unidades, e formatar tudo pela regra atual imprimiria
   * "R$ 1,20" onde foram 120 leads. Cada linha carrega a sua.
   */
  metricKey: GoalMetricKey;
}

/**
 * Meta contra realizado, mês a mês.
 *
 * O realizado é SOMADO de `daily_metrics`, não lido de uma coluna. É a
 * mesma decisão do card: número guardado envelhece calado quando a
 * plataforma reatribui conversão retroativamente, e aí o histórico
 * passa a contar uma história que os dados não sustentam.
 */
export async function getGoalHistory(
  clientId: string,
  limite = 12,
  segment?: ClientSegment,
): Promise<GoalHistoryEntry[]> {
  const goals = await (async (): Promise<ClientGoal[]> => {
    if (isDemoMode) {
      const { demoGoals } = await import("@/lib/mock/data");
      return demoGoals.filter((g) => g.client_id === clientId);
    }

    const supabase = await createSupabaseServerClient();
    const { data } = await supabase
      .from("client_goals")
      .select("*")
      .eq("client_id", clientId)
      .order("period_start", { ascending: false })
      .limit(limite);

    return (data ?? []) as ClientGoal[];
  })();

  return Promise.all(
    goals.map(async (g) => {
      const rows = await getMetrics(clientId, g.period_start, g.period_end);
      const totals = sumMetrics(rows);
      const metric = goalMetricFor(segment, g.results_metric);

      return {
        month: g.period_start.slice(0, 7),
        metricKey: metric.key,
        plannedBudgetCents: g.planned_budget_cents,
        plannedResults: Number(g.planned_results),
        /* Override existe para corrigir um mês em que a plataforma
           mentiu. `??` e não `||`: zero é um valor legítimo, e tratá-lo
           como ausente foi o bug que fazia toda conta parecer crítica. */
        executedSpendCents:
          g.executed_budget_cents_override ?? totals.spendCents,
        executedResults: Number(
          g.executed_results_override ?? goalExecutedFrom(metric, totals),
        ),
      };
    }),
  );
}


/* ------------------------------------------------------------------ */
/* Torre de controle — números da agência inteira                      */
/* ------------------------------------------------------------------ */

export interface AgencyOverview {
  /** Soma do gasto de todas as contas ativas no mês corrente. */
  spendCents: number;
  /** Soma das conversões contadas no mês. */
  results: number;
  /** Receita atribuída, para o retorno global. */
  revenueCents: number;
  /** Contas com meta definida e o veredito de ritmo de cada uma. */
  noRitmo: number;
  atrasadas: number;
  semMeta: number;
  /** Série diária somada — investimento contra retorno. */
  trend: { date: string; spend: number; revenue: number }[];
}

/**
 * Os números que o dono da agência olha primeiro.
 *
 * SOMADO DE `daily_metrics`, não de coluna guardada. Não existe
 * `actual_spent` nem `actual_result` em lugar nenhum deste sistema, e
 * isso é decisão: a Meta reatribui conversão retroativamente, então um
 * total congelado passa a contradizer o dashboard do cliente sem avisar.
 *
 * O ritmo usa a MESMA razão de `lib/metrics/goals.ts` — executado ÷
 * esperado para hoje, tolerância de 10%. Duplicar a regra aqui faria a
 * torre de controle e o card do cliente discordarem sobre a mesma conta.
 */
export async function getAgencyOverview(): Promise<AgencyOverview> {
  const linhas = await getClientsWithGoals();
  const { start, end } = mesCorrenteBR();

  const decorrido = periodElapsed(start, end);

  let spendCents = 0;
  let results = 0;
  let revenueCents = 0;
  let noRitmo = 0;
  let atrasadas = 0;
  let semMeta = 0;

  for (const linha of linhas) {
    spendCents += linha.computedSpendCents;
    results += linha.computedResults;
    revenueCents += linha.computedRevenueCents;

    const meta = linha.goal?.planned_results ?? 0;
    if (meta <= 0) {
      semMeta += 1;
      continue;
    }

    /* Mesmo critério da barra do card: 90% do esperado para hoje. */
    const esperado = meta * decorrido;
    const razao = esperado > 0 ? linha.computedGoalValue / esperado : 0;
    if (razao >= 0.9) noRitmo += 1;
    else atrasadas += 1;
  }

  /* Série diária: UMA consulta somando tudo, não uma por cliente. Com 46
     contas, o laço faria 46 idas ao banco só para desenhar um gráfico. */
  const trend = await getAgencyTrend(start, end);

  return { spendCents, results, revenueCents, noRitmo, atrasadas, semMeta, trend };
}

async function getAgencyTrend(
  start: string,
  end: string,
): Promise<{ date: string; spend: number; revenue: number }[]> {
  const linhas = await (async (): Promise<DailyMetric[]> => {
    if (isDemoMode) {
      const { demoMetrics } = await import("@/lib/mock/data");
      return demoMetrics.filter(
        (m) => m.metric_date >= start && m.metric_date <= end,
      );
    }

    const supabase = await createSupabaseServerClient();
    const { data } = await supabase
      .from("daily_metrics")
      .select("metric_date, spend_cents, revenue_cents")
      .gte("metric_date", start)
      .lte("metric_date", end);

    return (data ?? []) as DailyMetric[];
  })();

  const porDia = new Map<string, { spend: number; revenue: number }>();

  for (const linha of linhas) {
    const atual = porDia.get(linha.metric_date) ?? { spend: 0, revenue: 0 };
    atual.spend += linha.spend_cents;
    atual.revenue += linha.revenue_cents;
    porDia.set(linha.metric_date, atual);
  }

  return [...porDia.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    /* Reais, não centavos: o gráfico é apresentação, e o eixo em
       centavos marcaria "5.000.000" para R$ 50 mil. */
    .map(([date, v]) => ({
      date,
      spend: v.spend / 100,
      revenue: v.revenue / 100,
    }));
}

/* ------------------------------------------------------------------ */
/* Mídias sociais                                                      */
/* ------------------------------------------------------------------ */

/**
 * Pauta social da carteira.
 *
 * SEM RECORTE DE PERÍODO na consulta, e isso é uma decisão, não uma
 * omissão. O calendário navega mês a mês no navegador; buscar por mês
 * significaria um round-trip a cada seta, e — pior — os posts SEM DATA
 * ficariam de fora de todo recorte, que é justamente a pauta que mais
 * precisa aparecer. O volume comporta: 47 contas com uma dúzia de peças
 * por mês é ordem de centenas de linhas, não de milhares.
 *
 * Arquivados entram. Quem filtra é a tela, porque a aba de histórico
 * precisa deles e a policy já limitou à carteira visível.
 */
export async function getSocialPosts(options?: {
  clientId?: string;
}): Promise<SocialPostWithRelations[]> {
  if (isDemoMode) {
    const { demoSocialPosts } = await import("@/lib/mock/social");
    return options?.clientId
      ? demoSocialPosts.filter((p) => p.client_id === options.clientId)
      : demoSocialPosts;
  }

  const supabase = await createSupabaseServerClient();

  /* Os dois embeds de `profiles` precisam ser desambiguados pelo NOME DA
     CONSTRAINT: há duas chaves estrangeiras da mesma tabela para a mesma
     tabela (`created_by` e `approved_by`), e sem isso o PostgREST não
     sabe por qual seguir e devolve erro em vez de escolher uma. */
  let query = supabase
    .from("social_posts")
    .select(
      `
      *,
      targets:social_post_targets(*),
      client:clients(id, name, brand_primary, logo_url),
      author:profiles!social_posts_created_by_fkey(id, full_name, avatar_url),
      approver:profiles!social_posts_approved_by_fkey(id, full_name),
      comments:social_post_comments(count)
    `,
    )
    .order("scheduled_at", { ascending: true, nullsFirst: false });

  if (options?.clientId) query = query.eq("client_id", options.clientId);

  const { data, error } = await query;
  if (error) throw error;

  type Linha = Record<string, unknown> & { comments?: { count: number }[] };

  return (data ?? []).map((linha) => {
    const { comments, ...post } = linha as Linha;
    return {
      ...post,
      /* O embed de contagem volta como `[{ count: 3 }]` — e como `[]`
         quando não há nenhum, não como `[{ count: 0 }]`. */
      comment_count: comments?.[0]?.count ?? 0,
      targets: (post.targets ?? []) as SocialPostTarget[],
    };
  }) as unknown as SocialPostWithRelations[];
}

/** Perfis sociais cadastrados. Cadastro editorial, não conexão de API. */
export async function getSocialAccounts(
  clientId?: string,
): Promise<SocialAccount[]> {
  if (isDemoMode) {
    const { demoSocialAccounts } = await import("@/lib/mock/social");
    return clientId
      ? demoSocialAccounts.filter((a) => a.client_id === clientId)
      : demoSocialAccounts;
  }

  const supabase = await createSupabaseServerClient();
  let query = supabase.from("social_accounts").select("*").order("network");

  if (clientId) query = query.eq("client_id", clientId);

  const { data, error } = await query;
  if (error) throw error;

  return (data ?? []) as SocialAccount[];
}

/** Conversa de aprovação de um post, do mais antigo para o mais novo. */
export async function getSocialComments(
  postId: string,
): Promise<SocialPostComment[]> {
  if (isDemoMode) {
    const { demoSocialComments } = await import("@/lib/mock/social");
    return demoSocialComments
      .filter((c) => c.post_id === postId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("social_post_comments")
    .select("*, author:profiles(id, full_name, avatar_url)")
    .eq("post_id", postId)
    .order("created_at");

  if (error) throw error;
  return (data ?? []) as unknown as SocialPostComment[];
}
