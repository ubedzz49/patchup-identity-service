import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { HttpError, isAdmin, requireAdmin, requireCaller, requireInternal } from "./http/auth.js";
import { internalCall } from "./http/internal-client.js";
import { inTx } from "./db/pool.js";
import {
  attemptsLeft,
  autoResult,
  CALL_MINUTES,
  joinWindowOpen,
  MAX_EXPERT_NO_SHOWS,
  overdue,
  resultAllowed,
  validateCallTime,
  type CallResult,
} from "./domain/verify-call.js";

const NOTIFY = process.env.NOTIFY_SERVICE_URL ?? "http://notify-service:4004";
const MEETING = process.env.MEETING_SERVICE_URL ?? "http://meeting-service:4003";

const ist = (d: Date) =>
  d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function callView(r: any) {
  return {
    id: r.id,
    expertId: r.expert_id,
    scheduledAt: r.scheduled_at,
    status: r.status,
    adminJoinedAt: r.admin_joined_at,
    expertJoinedAt: r.expert_joined_at,
    resolvedBy: r.resolved_by,
    resolvedAt: r.resolved_at,
    minutes: CALL_MINUTES,
  };
}

// what an expert (or the admin) sees about the call step of verification
export async function verifySummary(db: pg.Pool | pg.PoolClient, expertId: string) {
  const [calls, p] = await Promise.all([
    db.query("SELECT * FROM verify_calls WHERE expert_id = $1 ORDER BY scheduled_at DESC LIMIT 20", [expertId]),
    db.query("SELECT verify_no_shows FROM expert_profiles WHERE user_id = $1", [expertId]),
  ]);
  const noShows = p.rows[0]?.verify_no_shows ?? 0;
  const next = calls.rows.find((c) => c.status === "scheduled");
  return {
    next: next ? callView(next) : null,
    held: calls.rows.some((c) => c.status === "held"),
    noShows,
    attemptsLeft: attemptsLeft(noShows),
    maxNoShows: MAX_EXPERT_NO_SHOWS,
    history: calls.rows.map(callView),
  };
}

export function registerVerifyCalls(app: FastifyInstance, db: pg.Pool) {
  async function tell(req: FastifyRequest, expertId: string, title: string, body: string, sms: string) {
    const u = await db.query("SELECT phone FROM users WHERE id = $1", [expertId]);
    await Promise.all([
      internalCall(NOTIFY, "/internal/notifications", { body: { userIds: [expertId], kind: "verification", title, body, link: "/expert" } }),
      internalCall(NOTIFY, "/internal/sms", { body: { phone: u.rows[0].phone, template: "verify_call", body: sms } }),
    ]).catch((err) => req.log.warn({ err: err.message }, "verify call notice failed"));
  }

  // records a result; an expert miss counts, and the 5th one denies the profile
  async function resolve(req: FastifyRequest, callId: string, result: CallResult, by: "admin" | "auto") {
    const out = await inTx(db, async (tx) => {
      const c = await tx.query("UPDATE verify_calls SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1 AND status = 'scheduled' RETURNING *", [callId, result, by]);
      if (!c.rows[0]) return null;
      let denied = false;
      if (result === "expert_no_show") {
        const p = await tx.query("UPDATE expert_profiles SET verify_no_shows = verify_no_shows + 1 WHERE user_id = $1 RETURNING verify_no_shows", [c.rows[0].expert_id]);
        if (p.rows[0].verify_no_shows >= MAX_EXPERT_NO_SHOWS) {
          await tx.query(
            "UPDATE expert_profiles SET verification = 'rejected', rejection_reason = $2, verified_at = NULL WHERE user_id = $1 AND verification = 'pending'",
            [c.rows[0].expert_id, `Missed ${MAX_EXPERT_NO_SHOWS} verification calls`],
          );
          denied = true;
        }
        return { call: c.rows[0], noShows: p.rows[0].verify_no_shows as number, denied };
      }
      return { call: c.rows[0], noShows: null, denied };
    });
    if (!out) return null;
    const expertId = out.call.expert_id;
    if (out.denied) {
      await tell(req, expertId, "We couldn't verify your profile", `You missed ${MAX_EXPERT_NO_SHOWS} verification calls, so we can't approve this profile.`, "Patch Up: you missed 5 verification calls, so we can't approve your expert profile.");
    } else if (result === "expert_no_show") {
      const left = attemptsLeft(out.noShows!);
      await tell(req, expertId, "We missed you on the call", `Our team will set another time. ${left} ${left === 1 ? "chance" : "chances"} left.`, `Patch Up: we missed you on your verification call. We'll set a new time soon. ${left} left.`);
    } else if (result === "admin_no_show") {
      await tell(req, expertId, "Your verification call moved", "Sorry, our team couldn't make it. We'll set a new time soon. This doesn't count against you.", "Patch Up: sorry, we couldn't make your verification call. We'll send a new time soon. It doesn't count against you.");
    }
    return out;
  }

  app.post<{ Params: { id: string }; Body: { scheduledAt: string } }>(
    "/admin/experts/:id/verify-calls",
    { schema: { body: { type: "object", required: ["scheduledAt"], properties: { scheduledAt: { type: "string", maxLength: 40 } } } } },
    async (req) => {
      requireAdmin(req);
      const at = new Date(req.body.scheduledAt);
      const bad = validateCallTime(at, new Date());
      if (bad) throw new HttpError(400, "invalid_time", bad);
      const p = await db.query("SELECT verification, verify_no_shows FROM expert_profiles WHERE user_id = $1", [req.params.id]);
      if (!p.rows[0]) throw new HttpError(404, "not_found");
      if (p.rows[0].verification !== "pending") throw new HttpError(409, "not_pending", "Only profiles waiting for review get a call");
      let row;
      try {
        ({ rows: [row] } = await db.query("INSERT INTO verify_calls (expert_id, scheduled_at) VALUES ($1, $2) RETURNING *", [req.params.id, at]));
      } catch (err) {
        if ((err as { constraint?: string }).constraint === "verify_calls_open_idx") throw new HttpError(409, "call_open", "This expert already has a call booked");
        throw err;
      }
      await tell(
        req,
        req.params.id,
        "Your verification call is booked",
        `A ${CALL_MINUTES}-minute video call with our team on ${ist(at)}. Join from your dashboard.`,
        `Patch Up: your ${CALL_MINUTES}-minute verification call is on ${ist(at)}. Join from your dashboard.`,
      );
      return { call: callView(row) };
    },
  );

  app.get<{ Params: { id: string } }>("/admin/experts/:id/verify-calls", async (req) => {
    requireAdmin(req);
    return verifySummary(db, req.params.id);
  });

  // the admin's queue: everyone waiting for review, with their call state and the 24h target
  app.get("/admin/verify-calls", async (req) => {
    requireAdmin(req);
    const { rows } = await db.query(
      `SELECT u.id, u.name, u.role, u.religion, u.phone, p.submitted_at, p.verify_no_shows,
              c.id AS call_id, c.scheduled_at, c.admin_joined_at, c.expert_joined_at,
              EXISTS (SELECT 1 FROM verify_calls h WHERE h.expert_id = u.id AND h.status = 'held') AS held
       FROM expert_profiles p JOIN users u ON u.id = p.user_id
       LEFT JOIN verify_calls c ON c.expert_id = u.id AND c.status = 'scheduled'
       WHERE p.verification = 'pending' ORDER BY p.submitted_at ASC NULLS LAST LIMIT 200`,
    );
    const now = new Date();
    return {
      queue: rows.map((r) => ({
        expertId: r.id,
        name: r.name,
        role: r.role,
        religion: r.religion,
        phone: r.phone,
        submittedAt: r.submitted_at,
        overdue: !r.call_id && !r.held && overdue(r.submitted_at, now),
        held: r.held,
        noShows: r.verify_no_shows,
        attemptsLeft: attemptsLeft(r.verify_no_shows),
        call: r.call_id
          ? { id: r.call_id, scheduledAt: r.scheduled_at, adminJoinedAt: r.admin_joined_at, expertJoinedAt: r.expert_joined_at, joinOpen: joinWindowOpen(new Date(r.scheduled_at), now) }
          : null,
      })),
    };
  });

  app.post<{ Params: { callId: string }; Body: { result: CallResult } }>(
    "/admin/verify-calls/:callId/result",
    { schema: { body: { type: "object", required: ["result"], properties: { result: { type: "string", enum: ["held", "expert_no_show", "admin_no_show"] } } } } },
    async (req) => {
      requireAdmin(req);
      const { rows } = await db.query("SELECT * FROM verify_calls WHERE id = $1", [req.params.callId]);
      const c = rows[0];
      if (!c) throw new HttpError(404, "not_found");
      if (c.status !== "scheduled") throw new HttpError(409, "already_resolved", "This call already has a result");
      const bad = resultAllowed(req.body.result, { scheduledAt: new Date(c.scheduled_at), adminJoinedAt: c.admin_joined_at, expertJoinedAt: c.expert_joined_at }, new Date());
      if (bad) throw new HttpError(409, "not_allowed", bad);
      const out = await resolve(req, c.id, req.body.result, "admin");
      if (!out) throw new HttpError(409, "already_resolved", "This call already has a result");
      return { ok: true, denied: out.denied, summary: await verifySummary(db, c.expert_id) };
    },
  );

  // both the admin and the expert join from here; joining is the evidence of who turned up
  app.post<{ Params: { callId: string } }>("/verify-calls/:callId/join", async (req) => {
    const caller = requireCaller(req);
    const { rows } = await db.query("SELECT * FROM verify_calls WHERE id = $1", [req.params.callId]);
    const c = rows[0];
    const admin = isAdmin(caller);
    if (!c || (!admin && c.expert_id !== caller.id)) throw new HttpError(404, "not_found");
    if (c.status !== "scheduled") throw new HttpError(409, "call_closed", "This call has ended");
    if (!joinWindowOpen(new Date(c.scheduled_at), new Date())) throw new HttpError(409, "not_open", "You can join from 10 minutes before the call");
    const col = admin ? "admin_joined_at" : "expert_joined_at";
    await db.query(`UPDATE verify_calls SET ${col} = COALESCE(${col}, now()) WHERE id = $1`, [c.id]);
    const name = admin ? "Patch Up team" : ((await db.query("SELECT name FROM users WHERE id = $1", [caller.id])).rows[0]?.name ?? "Expert");
    return internalCall(MEETING, "/internal/verify-rooms/join", {
      body: { callId: c.id, identity: admin ? `admin:${caller.id}` : `expert:${caller.id}`, name, minutes: CALL_MINUTES, startedAt: c.scheduled_at },
    });
  });

  // settles calls nobody resolved (runs every minute; also callable by tests)
  async function sweep(req: FastifyRequest | null) {
    const { rows } = await db.query("SELECT * FROM verify_calls WHERE status = 'scheduled' AND scheduled_at < now() - interval '30 minutes' LIMIT 100");
    let settled = 0;
    for (const c of rows) {
      const r = autoResult({ scheduledAt: new Date(c.scheduled_at), adminJoinedAt: c.admin_joined_at, expertJoinedAt: c.expert_joined_at }, new Date());
      if (r && (await resolve(req ?? ({ log: app.log } as FastifyRequest), c.id, r, "auto"))) settled++;
    }
    return settled;
  }
  app.post("/internal/verify-calls/sweep", async (req) => {
    requireInternal(req);
    return { settled: await sweep(req) };
  });
  // test hook: move a call's time (internal only), so the 30-minute auto rule can be exercised
  app.post<{ Params: { callId: string }; Body: { scheduledAt: string } }>("/internal/verify-calls/:callId/time", async (req) => {
    requireInternal(req);
    await db.query("UPDATE verify_calls SET scheduled_at = $2 WHERE id = $1", [req.params.callId, new Date(req.body.scheduledAt)]);
    return { ok: true };
  });

  return { sweep: () => sweep(null) };
}
