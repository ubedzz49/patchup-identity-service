import crypto from "node:crypto";
import Fastify from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import { errorHandler, HttpError, isAdmin, requireAdmin, requireCaller, requireInternal } from "./http/auth.js";
import { internalCall } from "./http/internal-client.js";
import { inTx } from "./db/pool.js";
import { otpCode, sha256, signToken, verifyPassword } from "./security.js";
import { CATEGORIES, EXPERT_ROLES, LANGUAGES, MAX_RATE_PAISE, MIN_RATE_PAISE, RELIGIONS, SCHOLAR_RELIGIONS } from "./domain/catalog.js";
import { isFreeCase, outcomeColumn, ratingAverage, successRate, type Outcome } from "./domain/stats.js";
import { downloadUrl, uploadUrl } from "./s3.js";
import { registerVerifyCalls, verifySummary } from "./verify-calls.js";

const UPLOADS = process.env.UPLOADS_BUCKET ?? "patchup-uploads";
const OTP_TTL_S = 300;
const OTP_SENDS_PER_HOUR = Number(process.env.OTP_SENDS_PER_HOUR ?? 6);

function normalizePhone(raw: string): string | null {
  const d = raw.replace(/[^\d]/g, "").replace(/^91(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

const EXPERT_SELECT = `
  SELECT u.id, u.name, u.role, u.religion, u.gender, u.created_at, p.bio, p.headline, p.years_experience, p.languages, p.categories,
         p.qualification, p.rate_paise, p.verification, p.rejection_reason, p.submitted_at, p.verified_at,
         COALESCE(s.cases_taken,0) AS cases_taken, COALESCE(s.cases_closed,0) AS cases_closed, COALESCE(s.resolved,0) AS resolved,
         COALESCE(s.partly,0) AS partly, COALESCE(s.unresolved,0) AS unresolved, COALESCE(s.no_shows,0) AS no_shows,
         COALESCE(s.rating_sum,0) AS rating_sum, COALESCE(s.rating_count,0) AS rating_count
  FROM users u JOIN expert_profiles p ON p.user_id = u.id LEFT JOIN expert_stats s ON s.user_id = u.id`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function expertView(r: any) {
  const counts = { closed: r.cases_closed, resolved: r.resolved, partly: r.partly, unresolved: r.unresolved };
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    religion: r.role === "scholar" ? r.religion : null,
    gender: r.gender,
    headline: r.headline,
    bio: r.bio,
    yearsExperience: r.years_experience,
    languages: r.languages,
    categories: r.categories,
    qualification: r.qualification,
    ratePaise: r.rate_paise,
    freeCasesLeft: Math.max(0, 3 - r.cases_taken),
    verification: r.verification,
    stats: { casesTaken: r.cases_taken, ...counts, successRate: successRate(counts), noShows: r.no_shows },
    rating: { average: ratingAverage(r.rating_sum, r.rating_count), count: r.rating_count },
    memberSince: r.created_at,
  };
}

export function buildApp(db: pg.Pool, redis: Redis) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  app.setErrorHandler(errorHandler);
  app.get("/healthz", async () => ({ ok: true }));
  const notifyUrl = process.env.NOTIFY_SERVICE_URL ?? "http://notify-service:4004";

  // ---- auth
  app.post<{ Body: { phone: string } }>(
    "/auth/otp/send",
    { schema: { body: { type: "object", required: ["phone"], properties: { phone: { type: "string", maxLength: 20 } } } } },
    async (req) => {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw new HttpError(400, "invalid_phone", "Enter a 10 digit Indian mobile number");
      const sends = await redis.incr(`otp:rl:${phone}`);
      if (sends === 1) await redis.expire(`otp:rl:${phone}`, 3600);
      if (sends > OTP_SENDS_PER_HOUR) throw new HttpError(429, "too_many_codes", "Too many codes asked for. Try again in an hour.");
      const code = otpCode();
      await redis.set(`otp:${phone}`, sha256(code), "EX", OTP_TTL_S);
      await redis.del(`otp:tries:${phone}`);
      await internalCall(notifyUrl, "/internal/sms", { body: { phone, template: "otp", body: `${code} is your Patch Up code. It expires in 5 minutes. Never share it.` } }).catch((err) =>
        req.log.warn({ err: err.message }, "otp sms failed"),
      );
      // development only: the code comes back so local tests and the demo can sign in
      return { sent: true, ...(process.env.OTP_IN_RESPONSE === "true" ? { devCode: code } : {}) };
    },
  );

  app.post<{ Body: { phone: string; code: string; role?: string } }>(
    "/auth/otp/verify",
    { schema: { body: { type: "object", required: ["phone", "code"], properties: { phone: { type: "string" }, code: { type: "string", pattern: "^\\d{6}$" }, role: { type: "string", enum: ["user", "psychologist", "scholar"] } } } } },
    async (req) => {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw new HttpError(400, "invalid_phone");
      const tries = await redis.incr(`otp:tries:${phone}`);
      await redis.expire(`otp:tries:${phone}`, OTP_TTL_S);
      if (tries > 5) throw new HttpError(429, "too_many_tries", "Too many wrong codes. Ask for a new one.");
      const stored = await redis.get(`otp:${phone}`);
      if (!stored || stored !== sha256(req.body.code)) throw new HttpError(401, "wrong_code", "That code is not right or has expired");
      await redis.del(`otp:${phone}`, `otp:tries:${phone}`);

      let { rows } = await db.query("SELECT * FROM users WHERE phone = $1", [phone]);
      let isNew = false;
      if (!rows[0]) {
        const role = req.body.role ?? "user";
        ({ rows } = await db.query("INSERT INTO users (phone, role) VALUES ($1, $2) ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone RETURNING *", [phone, role]));
        isNew = true;
        if (role !== "user") {
          await db.query("INSERT INTO expert_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [rows[0].id]);
          await db.query("INSERT INTO expert_stats (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [rows[0].id]);
        }
      }
      const u = rows[0];
      if (u.status !== "active") throw new HttpError(403, "account_" + u.status, "This account is not active. Contact support.");
      return { token: signToken(u.id, u.role), isNew, user: userView(u) };
    },
  );

  app.post<{ Body: { username: string; password: string } }>(
    "/auth/admin/login",
    { schema: { body: { type: "object", required: ["username", "password"], properties: { username: { type: "string", maxLength: 80 }, password: { type: "string", maxLength: 200 } } } } },
    async (req) => {
      const fails = Number((await redis.get(`admin:fail:${req.body.username}`)) ?? 0);
      if (fails >= 5) throw new HttpError(429, "locked", "Too many failed attempts. Wait 15 minutes.");
      const { rows } = await db.query("SELECT * FROM admin_users WHERE username = $1", [req.body.username]);
      if (!rows[0] || !verifyPassword(req.body.password, rows[0].password_hash)) {
        await redis.multi().incr(`admin:fail:${req.body.username}`).expire(`admin:fail:${req.body.username}`, 900).exec();
        throw new HttpError(401, "wrong_credentials", "Wrong username or password");
      }
      await redis.del(`admin:fail:${req.body.username}`);
      return { token: signToken(rows[0].id, "admin", rows[0].username), admin: { id: rows[0].id, username: rows[0].username } };
    },
  );

  // ---- me
  app.get("/users/me", async (req) => {
    const c = requireCaller(req);
    if (isAdmin(c)) return { user: { id: c.id, role: "admin" } };
    const { rows } = await db.query("SELECT * FROM users WHERE id = $1", [c.id]);
    if (!rows[0]) throw new HttpError(404, "not_found");
    return { user: userView(rows[0]) };
  });

  app.patch<{ Body: { name?: string; religion?: string; language?: string; gender?: string } }>(
    "/users/me",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 2, maxLength: 80 }, religion: { type: "string", enum: [...RELIGIONS] }, language: { type: "string", enum: [...LANGUAGES] }, gender: { type: "string", enum: ["female", "male", "other", "unsaid"] } },
        },
      },
    },
    async (req) => {
      const c = requireCaller(req, ["user", "psychologist", "scholar"]);
      const b = req.body;
      const { rows } = await db.query(
        `UPDATE users SET name = COALESCE($2, name), religion = COALESCE($3, religion), language = COALESCE($4, language), gender = COALESCE($5, gender)
         WHERE id = $1 RETURNING *`,
        [c.id, b.name?.trim() ?? null, b.religion ?? null, b.language ?? null, b.gender ?? null],
      );
      return { user: userView(rows[0]) };
    },
  );

  // ---- experts (self)
  app.get("/experts/me", async (req) => {
    const c = requireCaller(req, ["psychologist", "scholar"]);
    const { rows } = await db.query(`${EXPERT_SELECT} WHERE u.id = $1`, [c.id]);
    const docs = await db.query("SELECT id, kind, file_name, created_at FROM expert_documents WHERE user_id = $1 ORDER BY created_at", [c.id]);
    return { expert: { ...expertView(rows[0]), rejectionReason: rows[0].rejection_reason, submittedAt: rows[0].submitted_at }, documents: docs.rows, verifyCall: await verifySummary(db, c.id) };
  });

  app.put<{ Body: { headline: string; bio: string; yearsExperience: number; languages: string[]; categories: string[]; qualification: string; ratePaise: number; religion?: string } }>(
    "/experts/me",
    {
      schema: {
        body: {
          type: "object",
          required: ["headline", "bio", "yearsExperience", "languages", "categories", "qualification", "ratePaise"],
          additionalProperties: false,
          properties: {
            headline: { type: "string", minLength: 3, maxLength: 120 },
            bio: { type: "string", minLength: 20, maxLength: 2000 },
            yearsExperience: { type: "integer", minimum: 0, maximum: 70 },
            languages: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...LANGUAGES] } },
            categories: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...CATEGORIES] } },
            qualification: { type: "string", minLength: 2, maxLength: 300 },
            ratePaise: { type: "integer", minimum: MIN_RATE_PAISE, maximum: MAX_RATE_PAISE, multipleOf: 100 },
            religion: { type: "string", enum: [...SCHOLAR_RELIGIONS] },
          },
        },
      },
    },
    async (req) => {
      const c = requireCaller(req, ["psychologist", "scholar"]);
      const b = req.body;
      if (c.role === "scholar" && !b.religion) throw new HttpError(400, "religion_required", "Scholars must choose the religion they represent");
      await inTx(db, async (tx) => {
        if (c.role === "scholar") await tx.query("UPDATE users SET religion = $2 WHERE id = $1", [c.id, b.religion]);
        // any edit to an approved profile keeps it approved except the rate, which is free to change;
        // a rejected or draft profile goes (back) to the review queue
        await tx.query(
          `UPDATE expert_profiles SET headline=$2, bio=$3, years_experience=$4, languages=$5, categories=$6, qualification=$7, rate_paise=$8,
             verification = CASE WHEN verification = 'approved' THEN 'approved' ELSE 'pending' END,
             submitted_at = CASE WHEN verification = 'approved' THEN submitted_at ELSE now() END,
             rejection_reason = CASE WHEN verification = 'approved' THEN rejection_reason ELSE NULL END,
             updated_at = now()
           WHERE user_id = $1`,
          [c.id, b.headline.trim(), b.bio.trim(), b.yearsExperience, b.languages, b.categories, b.qualification.trim(), b.ratePaise],
        );
      });
      const { rows } = await db.query(`${EXPERT_SELECT} WHERE u.id = $1`, [c.id]);
      return { expert: expertView(rows[0]) };
    },
  );

  app.post<{ Body: { kind: string; fileName: string; contentType: string } }>(
    "/experts/me/documents",
    {
      schema: {
        body: {
          type: "object",
          required: ["kind", "fileName", "contentType"],
          properties: {
            kind: { type: "string", enum: ["rci_licence", "degree", "certificate", "religious_qualification", "institution_letter", "other"] },
            fileName: { type: "string", minLength: 1, maxLength: 120 },
            contentType: { type: "string", enum: ["application/pdf", "image/jpeg", "image/png"] },
          },
        },
      },
    },
    async (req) => {
      const c = requireCaller(req, ["psychologist", "scholar"]);
      const count = await db.query("SELECT count(*)::int AS n FROM expert_documents WHERE user_id = $1", [c.id]);
      if (count.rows[0].n >= 10) throw new HttpError(409, "too_many_documents");
      const ext = req.body.contentType === "application/pdf" ? "pdf" : req.body.contentType === "image/png" ? "png" : "jpg";
      const key = `expert-docs/${c.id}/${crypto.randomUUID()}.${ext}`;
      const { rows } = await db.query("INSERT INTO expert_documents (user_id, kind, file_name, object_key) VALUES ($1,$2,$3,$4) RETURNING id", [c.id, req.body.kind, req.body.fileName, key]);
      return { id: rows[0].id, uploadUrl: await uploadUrl(UPLOADS, key, req.body.contentType) };
    },
  );

  // ---- experts (browse)
  // focus = the kind of case the family is registering: each expert carries their record in it,
  // and the default order puts the best record in that kind of case first
  app.get<{ Querystring: { role?: string; religion?: string; language?: string; category?: string; sort?: string; focus?: string } }>("/experts", async (req) => {
    requireCaller(req);
    const q = req.query;
    const where = ["p.verification = 'approved'", "u.status = 'active'"];
    const args: unknown[] = [];
    if (q.role && (EXPERT_ROLES as readonly string[]).includes(q.role)) where.push(`u.role = $${args.push(q.role)}`);
    if (q.religion) where.push(`u.religion = $${args.push(q.religion)}`);
    if (q.language) where.push(`p.languages @> ARRAY[$${args.push(q.language)}]::text[]`);
    if (q.category) where.push(`p.categories @> ARRAY[$${args.push(q.category)}]::text[]`);
    const order =
      q.sort === "rate_low"
        ? "p.rate_paise ASC"
        : q.sort === "rate_high"
          ? "p.rate_paise DESC"
          : q.sort === "experience"
            ? "p.years_experience DESC"
            : // success first, then experience; experts with no closed case sort after rated ones
              "(CASE WHEN COALESCE(s.cases_closed,0) > 0 THEN s.resolved::float / s.cases_closed ELSE -1 END) DESC, COALESCE(s.cases_closed,0) DESC, p.years_experience DESC";
    const focus = q.focus && /^[a-z_]{2,40}$/.test(q.focus) ? q.focus : null;
    if (!focus) {
      const { rows } = await db.query(`${EXPERT_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT 60`, args);
      return { experts: rows.map(expertView) };
    }
    const f = `$${args.push(focus)}`;
    const focusOrder = q.sort ? order : `(CASE WHEN COALESCE(fc.closed,0) > 0 THEN fc.resolved::float / fc.closed ELSE -1 END) DESC, COALESCE(fc.closed,0) DESC, ${order}`;
    const { rows } = await db.query(
      `SELECT x.*, COALESCE(fc.taken,0) AS f_taken, COALESCE(fc.closed,0) AS f_closed, COALESCE(fc.resolved,0) AS f_resolved, COALESCE(fc.partly,0) AS f_partly
       FROM (${EXPERT_SELECT} WHERE ${where.join(" AND ")}) x
       LEFT JOIN expert_category_stats fc ON fc.user_id = x.id AND fc.category = ${f}
       ORDER BY ${focusOrder.replace(/\b(p|s|u)\./g, "x.")} LIMIT 60`,
      args,
    );
    return {
      experts: rows.map((r) => ({
        ...expertView(r),
        focus: { category: focus, taken: r.f_taken, closed: r.f_closed, resolved: r.f_resolved, partly: r.f_partly, successRate: successRate({ closed: r.f_closed, resolved: r.f_resolved, partly: r.f_partly, unresolved: 0 }) },
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/experts/:id", { schema: { params: { type: "object", properties: { id: { type: "string", format: "uuid" } } } } }, async (req) => {
    const c = requireCaller(req);
    const { rows } = await db.query(`${EXPERT_SELECT} WHERE u.id = $1`, [req.params.id]);
    const r = rows[0];
    if (!r || (r.verification !== "approved" && c.id !== r.id && !isAdmin(c))) throw new HttpError(404, "not_found");
    const cats = await db.query("SELECT category, taken, closed, resolved, partly, unresolved FROM expert_category_stats WHERE user_id = $1 ORDER BY taken DESC", [r.id]);
    return {
      expert: expertView(r),
      byCategory: cats.rows.map((x) => ({ ...x, successRate: successRate(x) })),
    };
  });

  // ---- admin
  registerVerifyCalls(app, db);
  app.get<{ Querystring: { status?: string } }>("/admin/experts", async (req) => {
    requireAdmin(req);
    const status = req.query.status ?? "pending";
    const { rows } = await db.query(`${EXPERT_SELECT} WHERE p.verification = $1 ORDER BY p.submitted_at ASC NULLS LAST LIMIT 200`, [status]);
    return { experts: rows.map((r) => ({ ...expertView(r), submittedAt: r.submitted_at, rejectionReason: r.rejection_reason })) };
  });

  app.get<{ Params: { id: string } }>("/admin/experts/:id", async (req) => {
    requireAdmin(req);
    const { rows } = await db.query(`${EXPERT_SELECT} WHERE u.id = $1`, [req.params.id]);
    if (!rows[0]) throw new HttpError(404, "not_found");
    const u = await db.query("SELECT phone FROM users WHERE id = $1", [req.params.id]);
    const docs = await db.query("SELECT id, kind, file_name, object_key, created_at FROM expert_documents WHERE user_id = $1 ORDER BY created_at", [req.params.id]);
    const documents = await Promise.all(docs.rows.map(async (d) => ({ id: d.id, kind: d.kind, fileName: d.file_name, createdAt: d.created_at, url: await downloadUrl(UPLOADS, d.object_key) })));
    return { expert: { ...expertView(rows[0]), phone: u.rows[0].phone, submittedAt: rows[0].submitted_at, rejectionReason: rows[0].rejection_reason }, documents, verifyCall: await verifySummary(db, req.params.id) };
  });

  app.post<{ Params: { id: string }; Body: { approve: boolean; reason?: string } }>(
    "/admin/experts/:id/verify",
    { schema: { body: { type: "object", required: ["approve"], properties: { approve: { type: "boolean" }, reason: { type: "string", maxLength: 500 } } } } },
    async (req) => {
      requireAdmin(req);
      if (!req.body.approve && !req.body.reason?.trim()) throw new HttpError(400, "reason_required", "Say why, so the expert can fix it");
      // approval needs a held verification call; denial doesn't
      if (req.body.approve) {
        const held = await db.query("SELECT 1 FROM verify_calls WHERE expert_id = $1 AND status = 'held' LIMIT 1", [req.params.id]);
        if (!held.rows[0]) throw new HttpError(409, "call_needed", "Have the verification call before approving");
      }
      const { rows } = await db.query(
        `UPDATE expert_profiles SET verification = $2, rejection_reason = $3, verified_at = CASE WHEN $2 = 'approved' THEN now() ELSE NULL END
         WHERE user_id = $1 AND verification IN ('pending','approved','rejected') RETURNING user_id`,
        [req.params.id, req.body.approve ? "approved" : "rejected", req.body.approve ? null : req.body.reason!.trim()],
      );
      if (!rows[0]) throw new HttpError(409, "not_submitted");
      const u = await db.query("SELECT phone FROM users WHERE id = $1", [req.params.id]);
      await Promise.all([
        internalCall(notifyUrl, "/internal/notifications", {
          body: {
            userIds: [req.params.id],
            kind: "verification",
            title: req.body.approve ? "Your profile is verified" : "Your profile needs a change",
            body: req.body.approve ? "Families can now find you and invite you to their cases." : req.body.reason,
            link: "/expert/profile",
          },
        }),
        internalCall(notifyUrl, "/internal/sms", {
          body: { phone: u.rows[0].phone, template: "expert_verified", body: req.body.approve ? "Patch Up: your expert profile is verified. Families can now invite you." : "Patch Up: your expert profile needs a change. Open the app to see why." },
        }),
      ]).catch((err) => req.log.warn({ err: err.message }, "verification notice failed"));
      return { ok: true };
    },
  );

  app.get<{ Querystring: { role?: string; q?: string } }>("/admin/users", async (req) => {
    requireAdmin(req);
    const args: unknown[] = [];
    const where: string[] = [];
    if (req.query.role) where.push(`role = $${args.push(req.query.role)}`);
    if (req.query.q) where.push(`(phone LIKE $${args.push("%" + req.query.q.replace(/[%_]/g, "") + "%")} OR name ILIKE $${args.length})`);
    const { rows } = await db.query(`SELECT * FROM users ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT 200`, args);
    return { users: rows.map((u) => ({ ...userView(u), phone: u.phone, status: u.status })) };
  });

  app.post<{ Params: { id: string }; Body: { status: string } }>(
    "/admin/users/:id/status",
    { schema: { body: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["active", "suspended", "banned"] } } } } },
    async (req) => {
      requireAdmin(req);
      const { rowCount } = await db.query("UPDATE users SET status = $2 WHERE id = $1", [req.params.id, req.body.status]);
      if (!rowCount) throw new HttpError(404, "not_found");
      return { ok: true };
    },
  );

  // ---- internal (other services)
  app.post<{ Body: { ids: string[] } }>("/internal/users/batch", async (req) => {
    requireInternal(req);
    const { rows } = await db.query(
      `SELECT u.id, u.name, u.phone, u.role, u.religion, u.language, u.status, p.rate_paise, p.verification, p.languages, COALESCE(s.cases_taken,0) AS cases_taken
       FROM users u LEFT JOIN expert_profiles p ON p.user_id = u.id LEFT JOIN expert_stats s ON s.user_id = u.id WHERE u.id = ANY($1::uuid[])`,
      [req.body.ids],
    );
    return { users: rows };
  });

  // called when an expert accepts a case: logs it once and says whether it is one of their free cases
  app.post<{ Body: { expertId: string; caseId: string; category: string } }>("/internal/experts/case-taken", async (req) => {
    requireInternal(req);
    const { expertId, caseId, category } = req.body;
    return inTx(db, async (tx) => {
      const existing = await tx.query("SELECT is_free FROM expert_case_log WHERE user_id = $1 AND case_id = $2", [expertId, caseId]);
      if (existing.rows[0]) return { free: existing.rows[0].is_free };
      // row lock so two accepts at once can't both get the third free slot
      const s = await tx.query("SELECT cases_taken FROM expert_stats WHERE user_id = $1 FOR UPDATE", [expertId]);
      const free = isFreeCase(s.rows[0]?.cases_taken ?? 0);
      await tx.query("INSERT INTO expert_case_log (user_id, case_id, category, is_free) VALUES ($1,$2,$3,$4)", [expertId, caseId, category, free]);
      await tx.query("UPDATE expert_stats SET cases_taken = cases_taken + 1 WHERE user_id = $1", [expertId]);
      await tx.query(
        "INSERT INTO expert_category_stats (user_id, category, taken) VALUES ($1,$2,1) ON CONFLICT (user_id, category) DO UPDATE SET taken = expert_category_stats.taken + 1",
        [expertId, category],
      );
      return { free };
    });
  });

  app.post<{ Body: { caseId: string; outcome: Outcome; experts: { id: string; noShows: number }[] } }>("/internal/experts/case-closed", async (req) => {
    requireInternal(req);
    const { caseId, outcome, experts } = req.body;
    const col = outcomeColumn(outcome);
    await inTx(db, async (tx) => {
      for (const e of experts) {
        // closed_outcome IS NULL makes a repeated call a no-op
        const logged = await tx.query("UPDATE expert_case_log SET closed_outcome = $3 WHERE user_id = $1 AND case_id = $2 AND closed_outcome IS NULL RETURNING category", [e.id, caseId, outcome]);
        if (!logged.rows[0]) continue;
        const category = logged.rows[0].category;
        await tx.query("UPDATE expert_stats SET no_shows = no_shows + $2 WHERE user_id = $1", [e.id, e.noShows]);
        if (!col) continue;
        await tx.query(`UPDATE expert_stats SET cases_closed = cases_closed + 1, ${col} = ${col} + 1 WHERE user_id = $1`, [e.id]);
        await tx.query(`UPDATE expert_category_stats SET closed = closed + 1, ${col} = ${col} + 1 WHERE user_id = $1 AND category = $2`, [e.id, category]);
      }
    });
    return { ok: true };
  });

  // accounts that must not act any more; the gateway refuses their tokens
  app.get("/internal/users/blocked", async (req) => {
    requireInternal(req);
    const { rows } = await db.query("SELECT id FROM users WHERE status <> 'active'");
    return { ids: rows.map((r) => r.id) };
  });

  app.post<{ Body: { expertId: string; caseId: string; stars: number } }>(
    "/internal/experts/rated",
    { schema: { body: { type: "object", required: ["expertId", "caseId", "stars"], properties: { expertId: { type: "string" }, caseId: { type: "string" }, stars: { type: "integer", minimum: 1, maximum: 5 } } } } },
    async (req) => {
      requireInternal(req);
      const { expertId, caseId, stars } = req.body;
      await inTx(db, async (tx) => {
        const logged = await tx.query("INSERT INTO expert_rating_log (user_id, case_id, stars) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1", [expertId, caseId, stars]);
        if (logged.rows[0]) await tx.query("UPDATE expert_stats SET rating_sum = rating_sum + $2, rating_count = rating_count + 1 WHERE user_id = $1", [expertId, stars]);
      });
      return { ok: true };
    },
  );

  return app;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function userView(u: any) {
  return { id: u.id, name: u.name, role: u.role, religion: u.religion, language: u.language, gender: u.gender, needsOnboarding: !u.name || !u.religion, createdAt: u.created_at };
}
