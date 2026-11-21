import express, { RequestHandler } from "express";
import { authenticateUser } from "../middleware/authMiddleware";
import { socialLimiter } from "../middleware/rateLimiter";
import { arenaView } from "../arena/service";

/* The Arena (src/arena). Shows other players' portfolios, so a valid token
   is required, and the social read limit applies. */
const router = express.Router();
router.use(authenticateUser, socialLimiter);

// GET /arena - the season, the ladder, the viewer's groups, the boards,
// Discover and the Hall of Fame. Percentages only.
const getArena: RequestHandler = async (req, res, next) => {
  try {
    res.json(await arenaView((req as any).user.id));
  } catch (error) {
    next(error);
  }
};
router.get("/", getArena);

export default router;
