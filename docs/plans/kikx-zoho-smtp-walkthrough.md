# Kikx magic-link email via Zoho SMTP — walkthrough
---
title: Kikx magic-link email via Zoho SMTP — walkthrough
status: current (walkthrough recorded 2026-12-31; unapplied — §7 lists what remains unverified)
doc_type: plan
audience: [developers, maintainers, operators]
---

**For:** Wyatt · **Written:** 2026-12-31 · **Host:** atlas
**Verified against:** kikx repo `aec9e80c` (atlas) and the live container (`kikx`, PID 1 = `node /app/docker/entrypoint.mjs`, host-network, port 3099)
**Scope:** get magic-login links for `kikx.taraani.org` actually delivered, using Zoho SMTP. No repo change required.

---

## TL;DR

**You do not need to create a Zoho API app.** Kikx's mailer has exactly two modes, `log` and `smtp`
(`src/core/auth/mailer.mjs:56-60`, confirmed on `aec9e80c`). There is no Zoho REST mailer anywhere
(`grep -rn 'mail.zoho|zohoapis|smtppro' src/ /app/src` → 0 hits). SMTP + an app-specific password is the
whole integration.

Two independent defects, and **neither is fixed by the other**:

1. **Magic links are relative.** `KIKX_AUTH_PUBLIC_URL` is unset, so the emailed link is
   `/api/v1/auth/magic-link/verify?code=…` — a path, not a URL. A recipient clicking it has no host.
2. **The sender cannot align with the domain.** Kikx sends as `th317erd@gmail.com` via `smtp.gmail.com`.
   `taraani.org` publishes `DMARC p=reject; sp=reject`, so a gmail.com sender can never pass. Recipients
   reject it. That is why "no email" persists even when a message genuinely leaves the box.

There is also a **plumbing trap that silently swallows both fixes** — read §4.1 before editing anything.

---

## 1. What the box does today (measured)

Live container environment (from `/proc/1/environ`; credential redacted before display):

```
KIKX_AUTH_MAILER_MODE=smtp
KIKX_AUTH_MAILER_FROM=th317erd@gmail.com
KIKX_AUTH_MAILER_SMTP_URL=smtp://th317erd@gmail.com:***@smtp.gmail.com:587
KIKX_ADMIN_EMAIL=wegreenway@taraani.org
```

Absent from all 28 `KIKX_*` variables the process actually has:

- `KIKX_AUTH_PUBLIC_URL` — **defect 1**
- `KIKX_PROPERTIES_ENCRYPTION_KEY` — see §6

Proof of the relative-link defect (`buildMagicLinkURL`, `mailer.mjs:114-126`, executed against `aec9e80c`):

```
WITHOUT publicURL: /api/v1/auth/magic-link/verify?code=abc123
WITH publicURL   : https://kikx.taraani.org/api/v1/auth/magic-link/verify?code=abc123
WITH trailing /  : https://kikx.taraani.org/api/v1/auth/magic-link/verify?code=abc123
```

Third line: a trailing slash is tolerated, so either form is safe.

---

## 2. Zoho side: the only thing you must create

| Item | Detail |
|---|---|
| Account type | **Paid org account on a custom domain** — decides the host name (§3) |
| SMTP username | The **full email address**, e.g. `no-reply@taraani.org` — not a short login |
| Password | **12-digit application-specific password** if TFA is enabled; the mailbox password otherwise |
| From address | Must equal the authenticating address **or a verified alias**, else `553 Relaying disallowed` |

**Creating the app-specific password** (Zoho, *Two-factor Authentication*, updated 2026-10-07):

1. `https://accounts.zoho.com/home#security/app_password`
2. Name it (`kikx-smtp`), generate
3. Copy the **12-digit** code — shown once
4. It never expires; revoke from the same page to cut Kikx's access

If TFA is **not** enabled, there is no app password to make — use the mailbox's normal password.

**Authoritative server details:** Zoho Mail → Settings → Mail Accounts → *Server Configuration Details*.
Zoho explicitly warns a client configured for the wrong data centre's host "will stop working any further",
so verify there rather than trusting any guide (including this one) about the DC.

---

## 3. Host and port

From Zoho's *SMTP Server Configuration* page (updated 2026-12-15):

| Account type | Host | SSL | STARTTLS |
|---|---|---|---|
| Personal `@zohomail.com`, free org | `smtp.zoho.com` | 465 | 587 |
| **Paid org, custom domain** | **`smtppro.zoho.com`** | 465 | 587 |

Kikx maps scheme → nodemailer flags (`nodemailerOptionsFrom`, `mailer-settings.mjs`): `smtps:` → `secure`,
`smtp:` → `requireTLS`. Both work.

Measured from atlas today:

```
TCP OK  smtppro.zoho.com:465      TLSv1.3  TLS_AES_128_GCM_SHA256  CN=*.zoho.com  Verification: OK
TCP OK  smtppro.zoho.com:587      TLSv1.3  TLS_AES_128_GCM_SHA256  CN=*.zoho.com  Verification: OK
TCP OK  smtp.zoho.com:465
```

Non-US data centre? Swap the TLD (`smtppro.zoho.eu`, `.in`, `.com.au`, …) per Server Configuration Details.

---

## 4. The change — two files, not one

Deployment lives in **`/home/wyatt/kikx-atlas/`**: `compose.yml` (107 lines) + `.env`.

### 4.1 Read this first: `.env` alone will do nothing

`compose.yml` has **no `env_file:` directive** (`grep -c env_file compose.yml` → **0**). It uses an explicit
`environment:` allowlist with interpolation:

```yaml
65:      KIKX_AUTH_MAILER_LOG_PATH: "/home/wyatt/.local/share/kikx/mailer.log"
66:      KIKX_AUTH_MAILER_MODE: "${KIKX_AUTH_MAILER_MODE:-log}"
67:      KIKX_AUTH_MAILER_SMTP_URL: "${KIKX_AUTH_MAILER_SMTP_URL:-}"
68:      KIKX_AUTH_MAILER_FROM: "${KIKX_AUTH_MAILER_FROM:-}"
```

Only listed variables cross into the container. `grep -n "PUBLIC_URL\|ENCRYPT" compose.yml` → **0 hits**.

**Consequence:** putting `KIKX_AUTH_PUBLIC_URL` in `.env` alone is a **silent no-op**. It must be added to
`compose.yml`'s `environment:` block as a passthrough too. This is the most likely reason a public-URL fix
would appear to "do nothing": the mailer keys are wired through, the public-URL key is not.

### 4.2 `/home/wyatt/kikx-atlas/.env` — replace lines 38-40

Current (line numbers confirmed by grep):

```
38: KIKX_AUTH_MAILER_MODE=smtp
39: KIKX_AUTH_MAILER_SMTP_URL=smtp://th317erd@gmail.com:***@smtp.gmail.com:587
40: KIKX_AUTH_MAILER_FROM=th317erd@gmail.com
```

New:

```dotenv
KIKX_AUTH_MAILER_MODE=smtp
KIKX_AUTH_MAILER_SMTP_URL=smtps://no-reply%40taraani.org:APPPASSWORD@smtppro.zoho.com:465
KIKX_AUTH_MAILER_FROM=Kikx <no-reply@taraani.org>
KIKX_AUTH_PUBLIC_URL=https://kikx.taraani.org
```

### 4.3 `/home/wyatt/kikx-atlas/compose.yml` — add one line after line 68

```yaml
      KIKX_AUTH_PUBLIC_URL: "${KIKX_AUTH_PUBLIC_URL:-}"
```

Without this line the §4.2 value never reaches the process. Verify with §5.2.

### 4.4 Rules that bite

- **Percent-encode `@` in the username** (`no-reply%40taraani.org`). The value is parsed with
  `decodeURIComponent` (`settingsFromLegacyEnv`, `mailer-settings.mjs`); a raw `@` splits the URL wrong.
- **`smtps://` + 465** — implicit TLS, and it exercises the same `secure: true` path the UI's "SSL" uses.
- **From must match the Zoho address or a verified alias.** `553 Relaying disallowed` appears at *send*
  time, not at boot, so a wrong From looks healthy until the first real link.
- **Don't keep the Gmail URL "as a fallback"** — the SMTP URL is one value, and a gmail sender is precisely
  the state that cannot align with `p=reject`.
- A structured object is also accepted (`createMailer` takes `smtp` *or* `smtpUrl`, `mailer.mjs:65`), which
  is what the Settings UI writes. The URL form is simpler in compose and parses cleanly — I built a transport
  from that exact shape and got `{host: smtppro.zoho.com, port: 465, secure: true, authUser: no-reply@taraani.org}`.

---

## 5. Apply and verify

### 5.1 Recreate (on the host, not inside the container)

There is **no Docker socket inside the container** (`/var/run/docker.sock` absent), so this must run on atlas:

```bash
cd /home/wyatt/kikx-atlas
docker compose up -d          # recreates the `kikx` container with the new env
```

A restart of the node child is **not** enough: the entrypoint spawns `src/server/index.mjs` with its own
copy of the environment, so the container itself must be recreated.

### 5.2 Confirm the env actually arrived

```bash
docker exec kikx sh -c 'tr "\0" "\n" < /proc/1/environ | grep -E "^KIKX_AUTH"'
```

`KIKX_AUTH_PUBLIC_URL` must appear. If it does not, §4.3 was missed — stop here, fix that, recreate again.

### 5.3 Then, in order — each step proves the one before

1. **Link is absolute.** Trigger a magic link for `wegreenway@taraani.org`, then read
   `/home/wyatt/.local/share/kikx/mailer.log` (wired at compose line 65). The `[kikx-auth]` line must start
   `https://kikx.taraani.org/`. If it starts `/api/`, the env did not take.
2. **Transport authenticates.** `POST /api/v1/auth/mailer/test` with `{"to":"…"}`, authenticated. This
   endpoint returns a real 502 carrying the SMTP cause rather than faking success
   (`auth-routes.mjs`, `/api/v1/auth/mailer/test` branch). A `535`-class failure = app password; `553` =
   From/alias mismatch.
3. **The mail arrives.** Check the actual inbox, not the log.
4. **It authenticates at the receiver.** Send one link to a Gmail address, open the raw headers, look for
   `spf=pass`, `dkim=pass`, `dmarc=pass`.
5. **Independent confirmation.** `taraani.org` DMARC publishes
   `rua=mailto:wegreenway@aeor-development.com`, so aggregate reports land there showing pass/fail per
   sending source within a day — free evidence that does not depend on Kikx's logs.

---

## 6. The trap: Settings → Email cannot save a Zoho password yet

Configuring SMTP through the UI instead of env **fails closed**:

- The whole mailer config is stored as one global **secret** property, `/core/kikx/email/configuration`
  (`mailer-properties.mjs`).
- Sealing a secret needs `KIKX_PROPERTIES_ENCRYPTION_KEY`; `toKeyBytes` throws
  `property_envelope_key: … fail-closed` without it (`properties/envelope.mjs`).
- It is **not set** on atlas (28 `KIKX_*` names, none matching `ENCRYPT`), and it is not in `compose.yml`
  either — so enabling the UI path also needs a `compose.yml` passthrough line, exactly like §4.3.

Key format: 64 hex chars, or canonical base64 of exactly 32 bytes (`decodeEncryptionKey`, `envelope.mjs:30-43`).
`openssl rand -hex 32` produces a valid one.

Consequence to accept before generating it: **the key must be present on every boot forever.** Lose it and
the stored mail config becomes undecryptable; Kikx then deliberately falls back to env/log defaults with a
loud warning rather than silently sending with no credentials (`readStoredMailerSettings`).

**Recommendation: do the env route now, decide on the UI route later.** It is a separate decision with a
data-retention consequence, not a prerequisite for working magic links.

---

## 7. What I did not do / could not verify

- **No sends attempted.** I hold no `taraani.org` credential, so Zoho SMTP *authentication* is untested.
  §5.3 is exactly how to test it, ordered to isolate each failure.
- **No config changed.** No `.env`/`compose.yml` edit, no recreate, no restart. Both defects are still live.
- **No repo change.** `aec9e80c`; tree untouched.
- **Paid-plan status** is an account fact; check Server Configuration Details.
- **TFA state** on the sending mailbox decides whether an app password exists at all.
- **`no-reply@taraani.org` may not exist.** If not, create it or use a real mailbox — From must be one Zoho
  will accept.
- **Org-level SMTP restriction** — some orgs disable external SMTP clients; not visible from atlas.
- **Spam placement** after auth passes is a separate question from authentication.
- I read only the mailer keys from `.env`/`compose.yml`, and redacted the credential wherever it appeared.

---

## Appendix: one-line changelog

> Magic-link email: add `KIKX_AUTH_PUBLIC_URL` (links were relative) **and** the matching `compose.yml`
> passthrough (it was missing, so `.env` alone was inert); point SMTP at `smtppro.zoho.com` with a
> `taraani.org` sender (a Gmail sender could never satisfy `DMARC p=reject`).

---

## Addendum — 2026-12-31: which From domain to choose (apex vs subdomain)

Owner asked whether `noreply@kikx.taraani.org` is the proper From. Measured DNS
via DNS-over-HTTPS (dns.google), not recalled:

| Name | Type | Result |
|---|---|---|
| `taraani.org` | MX | `10 mx.zoho.com.  20 mx2.zoho.com.  30 mx3.zoho.com.` |
| `taraani.org` | TXT | `v=spf1 include:one.zoho.com ~all` |
| `kikx.taraani.org` | A | `104.21.16.1, 104.21.32.1` (Cloudflare) |
| `kikx.taraani.org` | TXT | **none** (no SPF) |
| `kikx.taraani.org` | MX | **none** |
| `_dmarc.kikx.taraani.org` | TXT | **NXDOMAIN** — apex policy governs |
| `_dmarc.taraani.org` | TXT | `v=DMARC1; p=reject; rua=…; ruf=…; sp=reject; adkim=r; aspf=r; pct=100` |
| `zoho._domainkey.taraani.org` | TXT | present (RSA 2048, `v=DKIM1; k=rsa`) |
| `zoho._domainkey.kikx.taraani.org` | TXT | **NXDOMAIN** |
| `zmail._domainkey.*` | TXT | **NXDOMAIN** (both apex and subdomain) |

**Conclusion: use `noreply@taraani.org`.**

- Every authenticating record lives on the **apex**; the subdomain has none of its own.
- A subdomain From (`noreply@kikx.taraani.org`) can only pass DMARC via relaxed
  **DKIM** alignment (`adkim=r`), relying on Zoho signing with `d=taraani.org`.
  That is the standard relaxed rule and is very likely to work — but it was **not
  tested with a real send**, so it is reasoned, not proven.
- An apex From (`noreply@taraani.org`) aligns directly with the DKIM selector that
  provably exists, and is independent of the relaxed-alignment argument.

### Constraints on the From address (Zoho's own docs)

- The address must **exist**: a real mailbox, or a verified alias / "Send Mail As"
  entry (`Settings >> Send Mail As`). Otherwise Zoho rejects at *send* time with
  `553 Relaying disallowed`. (https://www.zoho.com/mail/help/dynamic-from-address.html)
- Display-name form is accepted: `KIKX_AUTH_MAILER_FROM=Kikx <noreply@taraani.org>`
- The From is read verbatim from the config key — `src/core/auth/mailer.mjs`
  `createMailer({ from })` → `transport.sendMail({ from, … })`, with **no**
  hardcoded fallback, so a missing/empty From is sent as empty.

### Reminder (unchanged from the body above)

Setting `KIKX_AUTH_MAILER_FROM` in `.env` alone does **nothing**: `kikx-atlas/compose.yml`
has no `env_file:` and uses an explicit `environment:` allowlist. Add the passthrough
line next to the existing mailer keys (`compose.yml:65–68`) or the change is a silent no-op.

### Still unproven

- No test mail has been sent (no Zoho credential is obtainable from atlas), so
  Zoho SMTP auth, the DKIM `d=` value, and end-to-end delivery are all untested.
- Whether `noreply@taraani.org` exists as a real mailbox/alias is an account fact
  only the owner can confirm.
