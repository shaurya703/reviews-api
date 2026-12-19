import express, { type ErrorRequestHandler } from "express";
import { reviewsRouter, type ReviewsRouterDeps } from "./routes/reviews";

export function createApp(deps: ReviewsRouterDeps) {
  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.use("/reviews", reviewsRouter(deps));

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "route not found" } });
  });

  // Express 5 forwards rejected promises from async handlers here.
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    console.error("[api] unhandled error:", err);
    res.status(500).json({ error: { code: "internal_error", message: "something went wrong" } });
  };
  app.use(onError);

  return app;
}
