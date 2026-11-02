/**
 * Revisão antes do render (config pipeline.reviewBeforeRender). Nada aqui publica.
 *   npm run review -- list                  execuções esperando revisão (ou aprovadas e ainda não renderizadas)
 *   npm run review -- status <runId>        estado de uma execução
 *   npm run review -- approve <runId>       aprova (não renderiza, não publica)
 *   npm run review -- render <runId>        renderiza só o estágio 06 de uma execução aprovada
 *   npm run review -- discard <runId>       desiste da execução (nunca será renderizada)
 * Códigos de saída: 0 ok, 1 erro, 2 já há um render desta execução em andamento.
 */
import { paths } from "../src/orchestrator/lib/config.js";
import { approveReview, discardReview, listReviews, loadReviewRun, readRenderState, ReviewError } from "../src/orchestrator/lib/review.js";
import { renderApproved } from "../src/orchestrator/lib/reviewRender.js";
import { redactSecrets } from "../src/orchestrator/lib/redact.js";

const USAGE = "Uso: npm run review -- list | status <runId> | approve <runId> | render <runId> | discard <runId>";

async function main(): Promise<void> {
  const [command, runId, ...extra] = process.argv.slice(2);
  if (!command || extra.length > 0) throw new ReviewError(USAGE);
  if (command === "list") {
    const items = await listReviews();
    if (items.length === 0) console.log("Nenhuma execução esperando revisão.");
    for (const i of items) console.log(`${i.runId}  ${i.status === "awaiting" ? "aguardando revisão" : "aprovada, falta renderizar"}  ${i.title ?? "(sem título)"}`);
    return;
  }
  if (!runId) throw new ReviewError(USAGE);
  switch (command) {
    case "status": {
      const ctx = await loadReviewRun(runId, paths.renderOutput);
      const render = await readRenderState(ctx.runDir);
      const review = ctx.rejection ? "reprovada/descartada" : ctx.review ? (ctx.review.status === "awaiting" ? "aguardando revisão" : "revisão aprovada") : "sem revisão (modo automático)";
      console.log(`${runId}: ${review}${ctx.render ? "; já renderizada" : ""}${render ? `; render: ${render.state}${render.message ? ` (${render.message})` : ""}` : ""}`);
      return;
    }
    case "approve": {
      const ctx = await approveReview(runId);
      console.log(
        `Execução ${runId} aprovada (${ctx.review?.approvedAt ?? ""}). Nada foi renderizado nem publicado. ` +
          `Para renderizar: npm run review -- render ${runId} (ou npm run stage -- 06-renderVideo --run ${runId}, ` +
          `ou npm run pipeline -- --resume ${runId} para seguir também com 07 e 08, que só publicam se o upload estiver ligado).`,
      );
      return;
    }
    case "render":
      await renderApproved(runId);
      console.log(`Render da execução ${runId} concluído. Nada foi publicado; para seguir com 07 e 08: npm run pipeline -- --resume ${runId}`);
      return;
    case "discard":
      await discardReview(runId);
      console.log(`Execução ${runId} descartada: não será renderizada.`);
      return;
    default:
      throw new ReviewError(USAGE);
  }
}

main().catch((error: unknown) => {
  console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
  process.exitCode = error instanceof ReviewError && error.message.startsWith("Já há um render") ? 2 : 1;
});
