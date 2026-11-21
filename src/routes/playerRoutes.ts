import express from "express";                 // Import express
import { checkNicknameAvailability, getMyPlayerCard, getPlayerCard, updateMyProfile } from "../controllers/playerController";
import {
  acknowledgeMyNotifications,
  getMyAchievements,
  getMyNotifications,
  getMyTitles,
  setMyTitle,
} from "../controllers/progressionController";
import {
  followPlayer,
  getFollowState,
  getMyFollowers,
  getMyFollowing,
  unfollowPlayer,
} from "../controllers/followController";
import {
  getDailyRewards,
  getHistory,
  postAcknowledge,
  postCheckIn,
  postRedeem,
} from "../controllers/dailyRewardsController";
import {
  getMyProfessional,
  getMyProfessionalNotifications,
  postMyProfessionalAcknowledge,
  putMyMedalDisplay,
} from "../controllers/professionalController";
import { authenticateUser } from "../middleware/authMiddleware"; // Authentication middleware
import { socialLimiter } from "../middleware/rateLimiter";       // Per-user limit

const router = express.Router();               // Create a new router instance

// A player's own card needs a valid token. authenticateUser runs first so the
// limiter can key on the user id. The card reads only the database and cached
// prices, never market data, so it does not carry the market data limiter.
router.use(authenticateUser, socialLimiter);

// GET /players/me/card - the signed-in player's Player Card
router.get("/me/card", getMyPlayerCard);

// PATCH /players/me - change your own bio, first name, avatar and username
router.patch("/me", updateMyProfile);

// GET /players/nickname-availability?nickname=... - is this username free?
router.get("/nickname-availability", checkNicknameAvailability);

// Player titles: the collection, and choosing the active one
router.get("/me/titles", getMyTitles);
router.put("/me/title", setMyTitle);

// Game achievements: the collection with each one's state and progress
router.get("/me/achievements", getMyAchievements);

// Unseen unlock notices and the pending title ceremony, and marking them seen
router.get("/me/progression/notifications", getMyNotifications);
router.post("/me/progression/acknowledge", acknowledgeMyNotifications);

// Following: your own lists, and following or unfollowing another player
// Daily rewards: login streak, daily XP and capital growth (src/rewards)
router.get("/me/daily-rewards", getDailyRewards);
router.post("/me/daily-rewards/check-in", postCheckIn);
router.post("/me/daily-rewards/acknowledge", postAcknowledge);
router.get("/me/daily-rewards/history", getHistory);
router.post("/me/daily-rewards/:rewardId/redeem", postRedeem);

// Professional achievements and medals (stage 2)
router.get("/me/professional", getMyProfessional);
router.get("/me/professional/notifications", getMyProfessionalNotifications);
router.post("/me/professional/acknowledge", postMyProfessionalAcknowledge);
router.put("/me/medals/display", putMyMedalDisplay);

router.get("/me/following", getMyFollowing);
router.get("/me/followers", getMyFollowers);
// Another player's card, as anyone sees it (percentages only).
router.get("/:id/card", getPlayerCard);
router.get("/:id/follow", getFollowState);
router.put("/:id/follow", followPlayer);
router.delete("/:id/follow", unfollowPlayer);

export default router;                         // Export the router
