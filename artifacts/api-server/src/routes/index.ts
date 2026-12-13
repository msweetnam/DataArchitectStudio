import { Router, type IRouter } from "express";
import healthRouter from "./health";
import modelsRouter from "./models";
import diagramsRouter from "./diagrams";
import targetsRouter from "./targets";
import settingsRouter from "./settings";
import compareRouter from "./compare";
import sourcesRouter from "./sources";
import demandRouter from "./demand";
import designRouter from "./design";
import jobsRouter from "./jobs";

const router: IRouter = Router();

router.use(healthRouter);
router.use(modelsRouter);
router.use(diagramsRouter);
router.use(targetsRouter);
router.use(settingsRouter);
router.use(compareRouter);
router.use(sourcesRouter);
router.use(demandRouter);
router.use(designRouter);
router.use(jobsRouter);

export default router;
