# Patch Up identity-service

Who people are. Phone OTP sign-in (Redis, rate limited, five tries), JWTs with a role claim, profiles with faith and language, admin login with lockout. Experts (psychologists and religious scholars) fill a profile, set a rate of ₹1 to ₹20 a minute, upload their RCI licence or qualification to object storage, and wait for an admin to verify them; they stay hidden from families until then.

Expert stats count **cases, never minutes**: cases taken, closed, resolved, partly resolved, not resolved, overall and per category ("2 of 5 sibling cases resolved"). The first three cases of every expert are free to families. Stats are written idempotently from case-service through `expert_case_log`.

| Route | Who |
|---|---|
| `POST /auth/otp/send`, `/auth/otp/verify`, `/auth/admin/login` | public |
| `GET/PATCH /users/me` | signed in |
| `GET/PUT /experts/me`, `POST /experts/me/documents` | experts |
| `GET /experts` (filters: role, religion, language, category), `GET /experts/:id` | signed in |
| `/admin/experts`, `/admin/experts/:id/verify`, `/admin/users`, `/admin/users/:id/status` | admin |
| `/internal/users/batch`, `/internal/experts/case-taken`, `/internal/experts/case-closed` | services |

v2: families' star ratings (one per expert per case) are averaged on every expert profile. `GET /internal/users/blocked` feeds the gateway's ban check. A case closed for the family's misconduct (`violation`) isn't counted in the expert's success rate.

## Run

Part of the local stack (see `local-dev`). On its own:

```
npm ci
npm run build && npm test
DATABASE_URL=... DB_SCHEMA=identity npm start
```

Migrations in `migrations/` run on start.
