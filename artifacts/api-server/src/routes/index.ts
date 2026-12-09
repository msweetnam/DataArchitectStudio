import { Router, type IRouter } from "express";
import healthRouter from "./health";
import modelsRouter from "./models";
import diagramsRouter from "./diagrams";
import targetsRouter from "./targets";
import settingsRouter from "./settings";
import compareRouter from "./compare";

const router: IRouter = Router();

router.use(healthRouter);
router.use(modelsRouter);
router.use(diagramsRouter);
router.use(targetsRouter);
router.use(settingsRouter);
router.use(compareRouter);

export default router;
