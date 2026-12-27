# EduYuz on Netlify with Firebase

The website and the backend run together on one Netlify site. The data is stored in Firebase (Cloud Firestore).

```
Browser → your-site.netlify.app          (website)
          your-site.netlify.app/api/v1   (backend, a Netlify function) → Firestore
```

The backend picks its database by itself: with a Firebase key it uses Firestore, and without one it uses
PostgreSQL through `DATABASE_URL`, as before. The existing Vercel and Render setups keep working.

> Never put a key in the code, in GitHub files or in a chat. Keys go only into Netlify (and GitHub Secrets for step 3).

## 1. Create the Firebase database

1. Open https://console.firebase.google.com and create a project.
2. **Firestore Database → Create database → Standard edition**. Keep the database ID `(default)`.
3. Location: `us-east5 (Columbus)` is closest to Netlify's default server region. It cannot be changed later.
4. Choose **Start in production mode**. This blocks all direct access from browsers; only the backend can read the data.
5. **Project settings (gear) → Service accounts → Generate new private key**. A `.json` file is downloaded.
   Whoever has this file can read and change all data, so keep it private.

## 2. Variables

Netlify → your site → **Project configuration → Environment variables → Add a variable**.

Required:

| Name | Value |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | the whole text of the downloaded `.json` file, from `{` to `}` |
| `JWT_SECRET` | a random text of at least 32 characters (`openssl rand -hex 32`) |
| `ENCRYPTION_KEY` | a random text of at least 32 characters. **If you copy old data, it must be the same value as on the old server.** If it is lost, passports, addresses and notes cannot be read again |
| `SUPERADMIN_PHONE` | the phone number you will log in with, such as `+998901234567` |
| `SUPERADMIN_PASSWORD` | the password you will log in with, at least 8 characters |

Optional, only for the services you use:

| Service | Names |
|---|---|
| Telegram bot | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME`, `TELEGRAM_DEFAULT_CENTER_ID` |
| Staff Telegram bot | `STAFF_BOT_TOKEN`, `STAFF_BOT_USERNAME` |
| SMS (Eskiz) | `ESKIZ_EMAIL`, `ESKIZ_PASSWORD`, `ESKIZ_FROM` |
| AI | `GEMINI_API_KEY` |
| Click | `CLICK_SERVICE_ID`, `CLICK_SECRET_KEY`, `NEXT_PUBLIC_CLICK_SERVICE_ID`, `NEXT_PUBLIC_CLICK_MERCHANT_ID` |
| Atmos | `ATMOS_STORE_ID`, `ATMOS_CONSUMER_KEY`, `ATMOS_CONSUMER_SECRET`, `ATMOS_API_KEY` |
| Instagram | `INSTAGRAM_VERIFY_TOKEN`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_ACCESS_TOKEN` |

`NEXT_PUBLIC_…` values are visible to everyone in the browser, so never put a secret in them.
Leave `NEXT_PUBLIC_API_URL` out: the site finds its own backend. If it is already set to an old server, delete it.

## 3. Copy the old data (skip this for a fresh start)

Do this **before** step 4. On an empty database the first start creates a new centre and superadmin, and the copy
then refuses to run so that two databases never get mixed.

1. GitHub → repository → **Settings → Secrets and variables → Actions → New repository secret**. Add:
   - `OLD_DATABASE_URL`: the old PostgreSQL address. For Supabase use the **pooler** address, because GitHub cannot reach the direct one.
   - `FIREBASE_SERVICE_ACCOUNT`: the same text as in Netlify.
2. **Actions → Copy data to Firebase → Run workflow**.
3. The log ends with "sonlar eski baza bilan bir xil" when every table has the same number of records in both databases.
4. Delete both secrets.

The old database is only read. Stop using the old site while copying: what is entered there afterwards is not copied.
Free Firebase allows 20,000 writes a day. If the copy stops at that limit, run it again the next day and it continues.

## 4. Deploy and check

1. Netlify → **Deploys → Trigger deploy → Deploy project**.
2. Open `https://your-site.netlify.app/api/v1/health`. It should show `"status":"ok","db":"up"`.
3. Log in with `SUPERADMIN_PHONE` and `SUPERADMIN_PASSWORD`.

After changing a variable, trigger a new deploy.

## Good to know

- **Free limits per day:** 50,000 reads and 20,000 writes. In a test with 200 students and 3 months of data, opening the
  dashboard for the first time read about 1,800 records, and opening a list again without changes read under 10. Older
  payments are counted too, so this grows with time. When the limit is used up, the site shows an error until the next
  day, unless the Firebase project is on the pay-as-you-go plan (Blaze).
- **Reminders:** lesson and payment reminders are sent by the scheduled function `lesson-reminders` at 09:00, 10:00 and
  12:00 Tashkent time. Turn off the old Supabase cron, otherwise the old server keeps sending too.
- **One bot, one server:** a Telegram bot can be connected to only one server. Once Netlify has the token, the bot moves there.
- **Uploads:** one request can be about 4.5 MB at most.
- **Do not edit data by hand** in the Firebase console: phone numbers and first-lesson dates are also kept in helper
  collections (names starting with `_`), and the site may show the old value for up to 5 minutes.
