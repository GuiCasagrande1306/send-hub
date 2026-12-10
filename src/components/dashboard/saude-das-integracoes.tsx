import Link from "next/link";
import { PlugZap } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  getIntegracoesComProblema,
  type IntegracaoComProblema,
} from "@/lib/data";
import { formatDate } from "@/lib/format";
import { PLATFORM_LABELS } from "@/lib/metrics/kpi";

/* =====================================================================
   Saúde das integrações — o que parou de trazer número
   ---------------------------------------------------------------------
   Varredura da carteira em 10/12/2026: 28 de 40 clientes com o Meta em
   `auth_expired` (alguém trocou a senha do Facebook, o que invalida de
   uma vez todo token daquele usuário) e o Google da Biank vencido desde
   09/10. O cron falhava todo dia desde então e o painel seguia
   mostrando os números da última sincronização boa, com a mesma cara de
   dado fresco. O erro existia, gravado em `sync_error` — só que dentro
   do modal de Configurar, que ninguém abre para ver métrica.

   SOME QUANDO ESTÁ TUDO EM DIA. Cartão de "nenhum problema" ensina a
   pular o bloco, e aí ele deixa de ser visto justamente no dia em que
   tem conteúdo.
   ===================================================================== */

const MOTIVO: Record<
  IntegracaoComProblema["motivo"],
  { texto: string; acao: string }
> = {
  token: { texto: "Token expirado", acao: "Reconectar" },
  conta: { texto: "Conta de anúncio não escolhida", acao: "Escolher conta" },
  erro: { texto: "Erro na coleta", acao: "Ver integração" },
  parada: { texto: "Sem dados novos há mais de 2 dias", acao: "Ver integração" },
};

export async function SaudeDasIntegracoes() {
  const integracoes = await getIntegracoesComProblema();

  if (integracoes.length === 0) return null;

  return (
    <section className="surface-card mt-6 p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <PlugZap className="size-4 text-negative" />
        Integrações com problema
      </h2>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Enquanto isto estiver aqui, os números destas contas estão parados no
        último dia que sincronizou — inclusive no relatório.
      </p>

      <ul className="mt-4 flex flex-col divide-y divide-hairline">
        {integracoes.map((i) => (
          <li
            key={`${i.slug}-${i.plataforma}`}
            className="flex items-center gap-3 py-2.5 first:pt-0"
          >
            <div className="min-w-0 flex-1">
              <Link
                href={`/clientes/${i.slug}`}
                className="block truncate text-sm font-medium hover:underline"
              >
                {i.clienteNome}
              </Link>
              <span className="text-2xs text-muted-foreground">
                {PLATFORM_LABELS[i.plataforma]} ·{" "}
                <span className="text-negative">{MOTIVO[i.motivo].texto}</span>
                {" · "}
                {i.ate
                  ? `último dado ${formatDate(i.ate)}`
                  : "nunca sincronizou"}
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              nativeButton={false}
              render={<Link href={`/clientes/${i.slug}?configurar=1`} />}
            >
              {MOTIVO[i.motivo].acao}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
