import { sceneIoDisplay } from "../../../lib/sceneIoDisplay";
import { IoCardBody } from "../../../shared/ui/IoCardBody";
import type { GpuMeasureModule } from "./gpuMeasureRegistry";

const create: GpuMeasureModule["create"] = (card, ctx) => ({
  className: "scene-card-" + card.kind,
  width: ctx.widthOf(card),
  node: ctx.build.kinds ? <IoCardBody display={sceneIoDisplay(card, ctx.build.kinds.cards, ctx.build.cardsById, ctx.build.kinds.edges)} /> : null,
  readExtra: element => ({
    headerHeight: element.querySelector<HTMLElement>(".scene-card-hd")?.offsetHeight ?? 0,
    chipWidth: element.querySelector<HTMLElement>(".scene-portnode-val")?.offsetWidth ?? 0,
  }),
});

export const inputMeasure: GpuMeasureModule = { kind: "input", create };
export const outputMeasure: GpuMeasureModule = { kind: "output", create };
